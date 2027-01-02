//! Native desktop chat, provider adapters and worker coordination.
//!
//! The on-disk conversation stores visible messages and native session IDs. Clients
//! retain their own reasoning and tool history. Routing and costs live on the desktop.
use anyhow::{Result, anyhow};
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU16, Ordering},
    },
    time::{Duration, Instant},
};
use storybench_core::{checked_path, error, sha256, status, uuid};
use storybench_store::Store;
use tokio::{
    sync::{Notify, mpsc, oneshot},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

mod clients;
mod context;
mod costs;
mod device;
mod history;
pub(crate) mod key_proxy;
mod learning;
mod prompts;
mod providers;
mod questions;
mod quota;
mod rates;
mod routing;
mod service;
mod usage;
pub mod vault;
mod workers;
use clients::Clients;
pub use clients::{agent_env, discover, mcp_config};
pub use context::validate_frame;
pub use providers::codex::codex_canva;
pub use routing::valid_agent;
use service::Run;
use workers::Job;

/// Hooks for functions owned by the desktop and bound to this library.
#[async_trait::async_trait]
pub trait Host: Send + Sync {
    async fn call(&self, op: &str, data: Value) -> Result<Value>;
}

#[derive(Clone)]
pub struct Chat(Arc<Inner>);

struct Inner {
    store: Store,
    // SQLite library key. Filesystem operations and MCP use store.root.
    root: String,
    home: PathBuf,
    host: Arc<dyn Host>,
    clients: Clients,
    db: Mutex<Option<Connection>>,
    active: Mutex<Vec<Arc<Run>>>,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    slots: device::Slots,
    learning: learning::Learning,
    prices: rates::RateBook,
    settings: Mutex<()>,
    plugin_change: AtomicBool,
    closing: CancellationToken,
    port: AtomicU16,
}

// Match the absolute paths stored by realpathSync.native in 3.19.0.
// POSIX absolute paths start with '/', so neither prefix can match there.
fn history_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(network) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{network}");
    }
    if let Some(disk) = path.strip_prefix(r"\\?\")
        && let [drive, b':', b'\\', ..] = disk.as_bytes()
        && drive.is_ascii_alphabetic()
    {
        return disk.to_owned();
    }
    path.into_owned()
}

impl Chat {
    pub fn new(store: Store, home: PathBuf, host: Arc<dyn Host>) -> Self {
        Self::with_env(store, home, host, agent_env())
    }
    pub fn with_env(store: Store, home: PathBuf, host: Arc<dyn Host>, env: Env) -> Self {
        Self(Arc::new(Inner {
            root: history_path(&store.root),
            store,
            clients: Clients::new(home.clone(), env),
            db: Default::default(),
            active: Default::default(),
            jobs: Default::default(),
            slots: Default::default(),
            learning: Default::default(),
            settings: Default::default(),
            prices: rates::RateBook::new(&home),
            home,
            host,
            plugin_change: false.into(),
            closing: CancellationToken::new(),
            port: 0.into(),
        }))
    }
    fn available(&self) -> Vec<Value> {
        discover(&self.0.clients.env)
    }
    fn active(&self, project: &str) -> Option<Arc<Run>> {
        self.0
            .active
            .lock()
            .iter()
            .find(|r| r.project == project)
            .cloned()
    }
    fn port(&self) -> u16 {
        self.0.port.load(Ordering::Acquire)
    }
    pub fn connect(&self, port: u16) {
        self.0.port.store(port, Ordering::Release)
    }
    fn closing(&self) -> bool {
        self.0.closing.is_cancelled()
    }
    fn changing(&self) -> bool {
        self.0.plugin_change.load(Ordering::Acquire)
    }
    pub fn busy(&self) -> bool {
        !self.0.active.lock().is_empty() || self.changing() || self.0.clients.busy(None)
    }
    pub fn can_purge(&self) -> bool {
        self.0.active.lock().is_empty() && !self.0.learning.busy(None)
    }
}

type Env = HashMap<String, String>;
trait Json {
    fn s(&self) -> &str;
    fn n(&self) -> i64;
    fn yes(&self) -> bool;
    fn rows(&self) -> &[Value];
    fn has(&self, k: &str) -> bool;
    fn fields(&self, keys: &[&str]) -> bool;
    fn only(&self, keys: &[&str]) -> Value;
    fn drop_key(&mut self, k: &str);
    fn merge(&mut self, v: Value);
    fn set(&mut self, k: &str, v: Value);
}
impl Json for Value {
    fn s(&self) -> &str {
        self.as_str().unwrap_or("")
    }
    fn n(&self) -> i64 {
        integer(self).unwrap_or(0)
    }
    fn yes(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64() != Some(0.),
            _ => true,
        }
    }
    fn rows(&self) -> &[Value] {
        self.as_array().map(Vec::as_slice).unwrap_or_default()
    }
    fn has(&self, k: &str) -> bool {
        self.get(k).is_some()
    }
    fn fields(&self, keys: &[&str]) -> bool {
        self.as_object()
            .is_some_and(|o| o.keys().all(|k| keys.contains(&k.as_str())))
    }
    fn only(&self, keys: &[&str]) -> Value {
        Value::Object(
            keys.iter()
                .filter_map(|&k| self.get(k).map(|v| (k.to_owned(), v.clone())))
                .collect(),
        )
    }
    fn drop_key(&mut self, k: &str) {
        if let Some(obj) = self.as_object_mut() {
            obj.shift_remove(k);
        }
    }
    fn merge(&mut self, v: Value) {
        if let Value::Object(map) = v {
            for (k, v) in map {
                self[k] = v;
            }
        }
    }
    fn set(&mut self, k: &str, v: Value) {
        if !v.is_null() {
            self[k] = v;
        }
    }
}

fn ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn check(ok: bool, message: impl Into<String>, code: u16) -> Result<()> {
    if !ok {
        return Err(error(code, message));
    }
    Ok(())
}
fn require(ok: bool, message: impl Into<String>) -> Result<()> {
    check(ok, message, 400)
}
fn js_whitespace(ch: char) -> bool {
    (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}'
}

// JSON numbers in creator requests and client replies have JavaScript's
// number semantics. Honor whole decimal and exponent spellings of integers.
fn integer(value: &Value) -> Option<i64> {
    let n = value.as_f64()?;
    (n.fract() == 0. && n.abs() <= 9_007_199_254_740_991.).then_some(n as i64)
}
fn normalize_integers(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(normalize_integers),
        Value::Object(object) => object.values_mut().for_each(normalize_integers),
        Value::Number(n) if n.is_f64() => {
            if let Some(number) = integer(value) {
                *value = json!(number)
            }
        }
        _ => {}
    }
}

fn len(text: &str) -> usize {
    text.encode_utf16().count()
}
fn head(text: &str, max: usize) -> String {
    let mut left = max;
    text.chars()
        .take_while(|c| {
            if left < c.len_utf16() {
                false
            } else {
                left -= c.len_utf16();
                true
            }
        })
        .collect()
}
fn tail(text: &str, max: usize) -> String {
    let mut left = max;
    for (i, c) in text.char_indices().rev() {
        if left < c.len_utf16() {
            return text[i + c.len_utf8()..].to_string();
        }
        left -= c.len_utf16();
    }
    text.to_string()
}
fn unique<T: PartialEq>(array: &mut Vec<T>, v: T) {
    if !array.contains(&v) {
        array.push(v)
    }
}
fn uuid_ok(s: &str) -> bool {
    s.len() == 36 && uuid::Uuid::try_parse(s).is_ok()
}
fn digest_ok(v: &Value) -> bool {
    v.s().len() == 64
        && v.s()
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn private_dir(dir: &Path) -> Result<()> {
    let mut opts = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        opts.mode(0o700);
    }
    opts.recursive(true).create(dir)?;
    Ok(())
}
#[cfg(test)]
mod library_key_tests;
#[cfg(all(test, unix))]
mod service_tests;
