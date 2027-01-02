//! Storybench's on-disk library. The project manifests and visible files are
//! authoritative. The search database is a disposable view of the library.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

use chrono::{DateTime, SecondsFormat, Utc};
use indexmap::{IndexMap, IndexSet};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use storybench_core::{
    Result, checked_path, directory, error, file_name, folder_name, locked, now, read_json,
    relative_path, sha256, uuid, write_json, write_text,
};
use unicode_normalization::UnicodeNormalization;

macro_rules! check {
    ($condition:expr, $message:expr $(,)?) => {
        check!($condition, $message, 400)
    };
    ($condition:expr, $message:expr, $status:expr $(,)?) => {
        if !$condition {
            return Err(error($status, $message));
        }
    };
}

macro_rules! pattern {
    ($re:literal) => {{
        static RE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new($re).unwrap());
        &*RE
    }};
}

mod changes;
mod cleanup;
mod data;
mod deliverables;
mod files;
mod imports;
mod library;
mod manifest;
mod pipeline;
mod projects;
mod releases;
mod retirement;
mod storage;
mod style;
mod summary;

pub use cleanup::{Purge, cleanup_candidates};
pub use data::{effective_style, fields, normalize_edit_url, templates};
pub use deliverables::{check_successor, draft_format, release_info};
pub use files::{HTML_GUIDANCE, html_folder, html_info, is_html_asset};
pub use projects::{MISSING_PROJECT_STYLE, project_guidance, project_style_warning, shared_scope};
pub use retirement::retired_ids;
pub use style::{StyleUpload, detached_uploads};
pub use summary::{
    RETIRED_SHORTS_GUIDANCE, feedback_prompt, feedback_summary, release_deliverables,
    summarize_library_project,
};

use data::{check_mode, object, patch_project, string};
use files::{
    check_destination, classify, create_folder, file_record, publish_upload, register_copy,
};
use manifest::{
    available, commit, current_project, primary_for, project_for, public_file, public_project,
    read_projects, reconcile, selected_project,
};
use style::{REFERENCE_FOLDER, config, public_config};

const MANIFEST: &str = ".storybench.json";
const GRACE_PERIOD: i64 = 72 * 3_600_000;
const MAX_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone)]
pub struct Store {
    pub root: PathBuf,
    state: Arc<Mutex<State>>,
}

#[derive(Default)]
struct State {
    media: IndexMap<String, files::MediaMap>,
    reviews: storage::Reviews,
    index: library::LibraryIndex,
    journal: changes::Journal,
}

impl Store {
    pub fn new(root: impl AsRef<Path>) -> Result<Self> {
        let path = root.as_ref();
        check!(path.is_absolute(), "Choose an absolute workspace directory");
        fs::create_dir_all(path)?;
        let root = fs::canonicalize(path)?;
        directory(&root, ".storybench")?;
        Ok(Self {
            root,
            state: Default::default(),
        })
    }

    pub fn close(&self) {
        *self.state.lock() = State::default();
    }

    /// The lock is also taken by other UI and stdio MCP processes. Keep bulk
    /// media I/O outside this transaction and check revisions again on publish.
    fn run<T>(&self, operation: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
        check!(
            self.root.symlink_metadata()?.is_dir(),
            "Workspace directory unavailable"
        );
        let metadata = directory(&self.root, ".storybench")?;
        locked(&metadata.join("lock.db"), || operation(&self.root))
    }
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn yes(v: &Value) -> bool {
    v.as_bool() == Some(true)
}
// Some legacy files carry a string-valued missing marker.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => false,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}
fn js_whitespace(ch: char) -> bool {
    (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}'
}
fn js_trim(text: &str) -> &str {
    text.trim_matches(js_whitespace)
}
fn n(v: &Value) -> u64 {
    v.as_u64().unwrap_or(0)
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn rows_mut(v: &mut Value) -> &mut Vec<Value> {
    v.as_array_mut().expect("validated array")
}
fn remove(v: &mut Value, key: &str) -> Option<Value> {
    v.as_object_mut()?.shift_remove(key)
}
fn has(v: &Value, key: &str) -> bool {
    v.get(key).is_some()
}
fn valid_id(id: &Value) -> bool {
    let id = s(id);
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}
fn whole(v: &Value) -> bool {
    v.as_u64().is_some_and(|x| x <= MAX_INTEGER)
}
fn positive(v: &Value) -> bool {
    whole(v) && n(v) > 0
}
fn merge(v: &mut Value, fields: &Value) {
    if let Some(fields) = fields.as_object() {
        for (key, value) in fields {
            v[key] = value.clone();
        }
    }
}
fn pick(v: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|&key| v.get(key).map(|val| (key.to_owned(), val.clone())))
            .collect(),
    )
}
fn without(v: &Value, keys: &[&str]) -> Value {
    let mut copy = v.clone();
    for key in keys {
        remove(&mut copy, key);
    }
    copy
}
fn find_id<'a>(list: &'a Value, id: &Value) -> Option<&'a Value> {
    rows(list).iter().find(|r| r["id"] == *id)
}
fn lookup_file<'a>(project: &'a Value, id: &str) -> Result<&'a Value> {
    rows(&project["files"])
        .iter()
        .find(|f| f["id"] == id)
        .ok_or_else(|| error(404, "File not found"))
}
fn file_index(project: &Value, id: &str) -> Result<usize> {
    rows(&project["files"])
        .iter()
        .position(|f| f["id"] == id)
        .ok_or_else(|| error(404, "File not found"))
}
fn beats(p: &Value) -> impl Iterator<Item = &Value> {
    rows(&p["beats"]).iter().chain(rows(&p["shortBeats"]))
}
fn to_millis(v: &Value) -> Option<i64> {
    DateTime::parse_from_rfc3339(s(v))
        .ok()
        .map(|d| d.timestamp_millis())
}
fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|d| d.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_default()
}
fn timestamp(v: &Value) -> bool {
    to_millis(v).is_some_and(|ms| iso(ms) == s(v))
}
fn key(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}
fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or_default()
}
fn dirname(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |x| x.0)
}
fn ext(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}
fn movie(name: &str) -> bool {
    matches!(ext(name).as_str(), "mp4" | "mov" | "webm" | "mkv" | "m4v")
}
fn entries(dir: &Path) -> Result<Vec<String>> {
    let mut names: Vec<_> = fs::read_dir(dir)?
        .map(|r| r.map(|e| e.file_name().to_string_lossy().into_owned()))
        .collect::<io::Result<_>>()?;
    names.sort();
    Ok(names)
}
#[cfg(unix)]
use storybench_core::fingerprint;
#[cfg(unix)]
type Info = Metadata;
#[cfg(windows)]
struct Info {
    metadata: Metadata,
    identity: storybench_core::windows_file::FileIdentity,
}
#[cfg(windows)]
impl std::ops::Deref for Info {
    type Target = Metadata;
    fn deref(&self) -> &Metadata {
        &self.metadata
    }
}
fn stat(path: &Path) -> io::Result<Info> {
    let metadata = fs::symlink_metadata(path)?;
    #[cfg(unix)]
    return Ok(metadata);
    #[cfg(windows)]
    Ok(Info {
        metadata,
        identity: storybench_core::windows_file::file_identity(path)?,
    })
}
fn fstat(file: &File) -> io::Result<Info> {
    let metadata = file.metadata()?;
    #[cfg(unix)]
    return Ok(metadata);
    #[cfg(windows)]
    Ok(Info {
        metadata,
        identity: storybench_core::windows_file::handle_identity(file)?,
    })
}
fn lstat(path: &Path) -> Result<Option<Info>> {
    match stat(path) {
        Ok(info) => Ok(Some(info)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}
#[cfg(unix)]
fn identity(info: &Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (info.dev(), info.ino())
}
#[cfg(unix)]
fn links(info: &Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    info.nlink()
}
#[cfg(unix)]
fn mtime(info: &Metadata) -> i128 {
    use std::os::unix::fs::MetadataExt;
    i128::from(info.mtime()) * 1_000_000_000 + i128::from(info.mtime_nsec())
}
#[cfg(windows)]
fn identity(info: &Info) -> (u64, u64) {
    (info.identity.dev, info.identity.ino)
}
#[cfg(windows)]
fn links(info: &Info) -> u64 {
    info.identity.links
}
#[cfg(windows)]
fn mtime(info: &Info) -> i128 {
    info.identity.mtime_ns
}
#[cfg(windows)]
fn fingerprint(info: &Info) -> String {
    let id = &info.identity;
    format!(
        "{}/{}/{}/{}/{}/{}",
        id.dev,
        id.ino,
        info.len(),
        id.mtime_ns,
        id.ctime_ns,
        id.links
    )
}

fn read_nofollow(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    Ok(options.read(true).open(path)?)
}
fn writable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        // SAFETY: CString guarantees a terminated buffer for the duration of access.
        CString::new(path.as_os_str().as_bytes())
            .is_ok_and(|p| unsafe { libc::access(p.as_ptr(), libc::W_OK) == 0 })
    }
    #[cfg(not(unix))]
    {
        // Windows uses the read-only attribute on directories for Explorer
        // customization. The actual unlink still reports any access failure.
        path.metadata()
            .is_ok_and(|info| info.is_dir() || !info.permissions().readonly())
    }
}
