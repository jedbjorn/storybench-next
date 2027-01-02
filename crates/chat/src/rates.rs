//! Published API rates, with an offline snapshot and a cache of public indexes.
use super::*;
use chrono::{DateTime, Datelike, Timelike, Utc};
use serde_json::Map;
use std::{future::Future, pin::Pin, sync::LazyLock};
use tokio::sync::watch;

pub(super) const KINDS: [&str; 5] = ["input", "cached", "write", "write1h", "output"];
const LITELLM: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const MODELS_DEV: &str = "https://models.dev/api.json";
const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const MAX_BYTES: usize = 64 * 1024 * 1024;
static BUNDLED: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("rates.json")).expect("bundled rates"));

// Resellers price the same model differently. Match the exact catalog key.
pub(super) fn rate_key(provider: &str, model: &str) -> Option<String> {
    if model.is_empty() {
        return None;
    }
    match provider {
        "codex" => Some(format!("openai/{model}")),
        "claude" => {
            let name = match model.get(model.len().saturating_sub(4)..) {
                Some(suffix) if suffix.eq_ignore_ascii_case("[1m]") => &model[..model.len() - 4],
                _ => model,
            };
            Some(format!("anthropic/{name}"))
        }
        "opencode"
            if model.split_once('/').is_some_and(|(host, id)| {
                !host.is_empty()
                    && id.starts_with(|c| !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
            }) =>
        {
            Some(model.to_owned())
        }
        _ => None,
    }
}

fn tier<'a>(values: impl IntoIterator<Item = &'a Value>, scale: f64) -> Option<Value> {
    let mut rates = Map::new();
    for (kind, value) in KINDS.into_iter().zip(values) {
        if value.is_null() {
            continue;
        }
        // Round the noise from converting per-token prices to per-million.
        let scaled = value.as_f64()? * scale;
        let rate: f64 = format!("{scaled:.11e}").parse().ok()?;
        if !(0.0..=1000.0).contains(&rate) {
            return None;
        }
        rates.insert(kind.to_owned(), json!(rate));
    }
    let rates = Value::Object(rates);
    (rates["input"].as_f64()? > 0.0 && rates["output"].as_f64()? > 0.0).then_some(rates)
}

fn indexed(entry: &Value) -> Option<Value> {
    let read = |suffix: &str| {
        tier(
            [
                "input_cost_per_token",
                "cache_read_input_token_cost",
                "cache_creation_input_token_cost",
                "cache_creation_input_token_cost_above_1hr",
                "output_cost_per_token",
            ]
            .map(|field| &entry[format!("{field}{suffix}")]),
            1e6,
        )
    };
    let mut rate = read("")?;
    let above = entry.as_object()?.keys().find_map(|key| {
        let count = key
            .strip_prefix("input_cost_per_token_above_")?
            .strip_suffix("k_tokens")?;
        (!count.is_empty() && count.bytes().all(|byte| byte.is_ascii_digit())).then_some(count)
    });
    if let Some(above) = above
        && let Some(mut long) = read(&format!("_above_{above}k_tokens"))
    {
        long["above"] = json!(above.parse::<f64>().ok()? * 1000.0);
        rate["long"] = long;
    }
    if let Some(priority) = read("_priority") {
        rate["priority"] = priority;
    }
    Some(rate)
}

fn from_litellm(data: &Value) -> Map<String, Value> {
    data.as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, entry)| {
            let provider = entry["litellm_provider"].s();
            if !matches!(provider, "openai" | "anthropic")
                || !matches!(entry["mode"].s(), "chat" | "responses")
            {
                return None;
            }
            Some((format!("{provider}/{id}"), indexed(entry)?))
        })
        .collect()
}

fn from_models_dev(data: &Value, wanted: &[String]) -> Map<String, Value> {
    fn read(value: &Value) -> Option<Value> {
        tier(
            [
                &value["input"],
                &value["cache_read"],
                &value["cache_write"],
                &Value::Null,
                &value["output"],
            ],
            1.0,
        )
    }
    wanted
        .iter()
        .filter_map(|key| {
            let (provider, id) = key.split_once('/')?;
            let cost = &data[provider]["models"][id]["cost"];
            let mut rate = read(cost)?;
            if let Some(extended) = cost["tiers"].rows().iter().find(|value| {
                value["tier"]["type"] == "context" && number(&value["tier"]["size"]) > 0.0
            }) && let Some(mut long) = read(extended)
            {
                long["above"] = extended["tier"]["size"].clone();
                rate["long"] = long;
            }
            Some((key.clone(), rate))
        })
        .collect()
}

async fn download(url: &'static str) -> Result<Value> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut response = client.get(url).send().await?;
    if !response.status().is_success() {
        return Err(anyhow!(
            "Rates unavailable ({})",
            response.status().as_u16()
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Err(anyhow!("Rates file too large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_str(&String::from_utf8_lossy(&bytes))?)
}

// JavaScript converts strings when comparing legacy tier thresholds and when
// subtracting fields from a saved usage total.
pub(super) fn number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(value) => u8::from(*value).into(),
        Value::String(value) if value.trim().is_empty() => 0.0,
        Value::String(value) => value.trim().parse().unwrap_or(f64::NAN),
        _ => value.as_f64().unwrap_or(f64::NAN),
    }
}

pub(super) fn string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(value)) => value.clone(),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(Value::Array(values)) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    string(Some(value))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(value) => value.to_string(),
    }
}

fn cached(value: &Value) -> Map<String, Value> {
    let read = |entry: &Value| tier(KINDS.map(|kind| &entry[kind]), 1.0);
    value["models"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, entry)| {
            let mut rate = read(entry)?;
            if number(&entry["long"]["above"]) > 0.0
                && let Some(mut long) = read(&entry["long"])
            {
                long["above"] = entry["long"]["above"].clone();
                rate["long"] = long;
            }
            if let Some(priority) = read(&entry["priority"]) {
                rate["priority"] = priority;
            }
            rate["asOf"] = json!(head(&string(entry.get("asOf")), 10));
            rate["source"] = json!(string(entry.get("source")));
            Some((key.clone(), rate))
        })
        .collect()
}

fn utc_date(at: i64) -> Option<String> {
    Some(
        DateTime::<Utc>::from_timestamp_millis(at)?
            .format("%Y-%m-%d")
            .to_string(),
    )
}

#[derive(Default)]
struct State {
    models: Map<String, Value>,
    checked: i64,
    attempted: i64,
    pending: Option<watch::Receiver<bool>>,
}

type Read =
    dyn Fn(&'static str) -> Pin<Box<dyn Future<Output = Result<Value>> + Send>> + Send + Sync;

struct Cache {
    folder: PathBuf,
    state: Mutex<Option<State>>,
    read: Box<Read>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
}

impl Cache {
    fn load(&self) -> State {
        let mut state = State::default();
        if let Ok(bytes) = fs::read(self.folder.join("rates.json"))
            && let Ok(saved) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes))
        {
            state.models = cached(&saved);
            let now = (self.now)();
            // A clock set back must not postpone the next check indefinitely.
            let time = |key| {
                saved[key]
                    .as_f64()
                    .filter(|at| *at <= now as f64)
                    .unwrap_or(0.0) as i64
            };
            state.checked = time("checked");
            state.attempted = time("attempted");
        }
        state
    }

    async fn update(&self, wanted: Vec<String>, started: i64) {
        let as_of = utc_date(started).unwrap_or_else(|| BUNDLED["asOf"].s().to_owned());
        let mut found = Map::new();
        if let Ok(value) = (self.read)(LITELLM).await {
            collect_rates(&mut found, from_litellm(&value), &as_of, "LiteLLM");
        }
        let missing: Vec<_> = {
            let state = self.state.lock();
            let saved = &state.as_ref().unwrap().models;
            wanted
                .into_iter()
                .filter(|key| {
                    !found.contains_key(key)
                        && BUNDLED["models"][key]["pinned"] != true
                        && !saved
                            .get(key)
                            .is_some_and(|rate| rate["source"] == "LiteLLM")
                })
                .collect()
        };
        if !missing.is_empty()
            && let Ok(value) = (self.read)(MODELS_DEV).await
        {
            collect_rates(
                &mut found,
                from_models_dev(&value, &missing),
                &as_of,
                "models.dev",
            );
        }
        let data = {
            let mut state = self.state.lock();
            let state = state.as_mut().unwrap();
            if !found.is_empty() {
                state.models.extend(found);
                state.checked = (self.now)();
            }
            json!({"models": state.models, "checked": state.checked, "attempted": state.attempted})
        };
        let saved = private_dir(&self.folder).and_then(|()| {
            storybench_core::write_text_mode(
                &self.folder.join("rates.json"),
                &(data.to_string() + "\n"),
                0o600,
            )
        });
        if let Err(error) = saved {
            eprintln!("Could not save token rates: {error}");
        }
    }
}

fn collect_rates(
    found: &mut Map<String, Value>,
    models: Map<String, Value>,
    as_of: &str,
    source: &str,
) {
    for (key, mut rate) in models {
        rate["asOf"] = json!(as_of);
        rate["source"] = json!(source);
        found.entry(key).or_insert(rate);
    }
}

// Also clears the pending check if the runtime drops the refresh task.
struct Pending {
    cache: Arc<Cache>,
    done: watch::Sender<bool>,
}

impl Drop for Pending {
    fn drop(&mut self) {
        let mut state = self.cache.state.lock();
        state.as_mut().unwrap().pending = None;
        let _ = self.done.send(true);
    }
}

pub(crate) struct RateBook {
    cache: Arc<Cache>,
    pub(super) ledger: costs::Ledger,
}

impl RateBook {
    pub(crate) fn new(home: &Path) -> Self {
        Self::with_reader(home, Box::new(|url| Box::pin(download(url))), Box::new(ms))
    }

    pub(super) fn with_reader(
        home: &Path,
        read: Box<Read>,
        now: Box<dyn Fn() -> i64 + Send + Sync>,
    ) -> Self {
        Self {
            cache: Arc::new(Cache {
                folder: home.join(".local/state/storybench-next"),
                state: Mutex::new(None),
                read,
                now,
            }),
            ledger: costs::Ledger::default(),
        }
    }

    pub(super) fn lookup(&self, key: &str) -> Option<Value> {
        let bundled = &BUNDLED["models"][key];
        let base = || {
            if bundled.is_null() {
                return None;
            }
            let mut rate = bundled.clone();
            rate["asOf"] = BUNDLED["asOf"].clone();
            rate["source"] = json!("bundled");
            Some(rate)
        };
        if bundled["pinned"] == true {
            return base();
        }
        let mut state = self.cache.state.lock();
        let state = state.get_or_insert_with(|| self.cache.load());
        state.models.get(key).cloned().or_else(base)
    }

    pub(super) fn refresh(
        &self,
        wanted: Vec<String>,
        urgent: bool,
        reprice: impl FnOnce() + Send + 'static,
    ) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let guard = {
            let mut state = self.cache.state.lock();
            let state = state.get_or_insert_with(|| self.cache.load());
            let now = (self.cache.now)();
            if state.pending.is_some()
                || now.saturating_sub(state.attempted) < if urgent { HOUR } else { DAY }
            {
                return;
            }
            let (done, pending) = watch::channel(false);
            state.attempted = now;
            state.pending = Some(pending);
            (
                now,
                Pending {
                    cache: Arc::clone(&self.cache),
                    done,
                },
            )
        };
        let (started, pending) = guard;
        runtime.spawn(async move {
            pending.cache.update(wanted, started).await;
            reprice();
            drop(pending);
        });
    }

    pub(super) async fn settled(&self) {
        let pending = self
            .cache
            .state
            .lock()
            .as_ref()
            .and_then(|state| state.pending.clone());
        if let Some(mut pending) = pending {
            let _ = pending.wait_for(|done| *done).await;
        }
    }

    pub(super) fn info(&self) -> Value {
        let mut state = self.cache.state.lock();
        let state = state.get_or_insert_with(|| self.cache.load());
        let mut sources = Vec::new();
        for rate in state.models.values() {
            unique(&mut sources, rate["source"].s());
        }
        let as_of = if !sources.is_empty() && state.checked != 0 {
            utc_date(state.checked)
        } else {
            None
        };
        sources.push("the list included with Storybench");
        json!({"asOf": as_of.as_deref().unwrap_or(BUNDLED["asOf"].s()),
            "source": sources.join(", then "), "refreshing": state.pending.is_some()})
    }
}

pub(super) struct Terms {
    pub rates: Value,
    pub known: bool,
    pub long: bool,
    pub peak: bool,
}

// Long context reprices the whole request. Peak hours follow UTC, independent
// of the local calendar used by the report.
pub(super) fn applied(rate: &Value, provider: &str, size: u64, at: i64, speed: &Value) -> Terms {
    let long = rate["long"].yes() && size as f64 > number(&rate["long"]["above"]);
    let priority = speed == "priority" && rate["priority"].yes() && !long;
    let base = if long {
        &rate["long"]
    } else if priority {
        &rate["priority"]
    } else {
        rate
    };
    let peak = &rate["peak"];
    let factor = DateTime::<Utc>::from_timestamp_millis(at)
        .filter(|time| {
            peak["days"]
                .rows()
                .iter()
                .any(|day| day.as_u64() == Some(time.weekday().num_days_from_sunday() as u64))
                && f64::from(time.hour()) >= number(&peak["from"])
                && f64::from(time.hour()) < number(&peak["to"])
        })
        .and_then(|_| peak["factor"].as_f64())
        .unwrap_or(1.0);
    let input = number(&base["input"]);
    let write = base["write"].as_f64().unwrap_or(input);
    Terms {
        rates: json!({
            "input": input * factor,
            "cached": base["cached"].as_f64().unwrap_or(input) * factor,
            "write": write * factor,
            "write1h": base["write1h"].as_f64().unwrap_or(if provider == "claude" { input * 2.0 } else { write }) * factor,
            "output": number(&base["output"]) * factor
        }),
        known: !speed.yes() || priority,
        long,
        peak: factor != 1.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize};
    use tokio::sync::Notify;

    const SOL: &str = "openai/gpt-6.2-sol";
    const OLLAMA: &str = "ollama-cloud/deepseek-v4.1-flash:1214";
    const JANUARY_FIRST: i64 = 1_798_761_600_000;

    fn cost(input: f64) -> Value {
        json!({"litellm_provider":"openai","mode":"chat","input_cost_per_token":input/1e6,
            "cache_read_input_token_cost":1e-7,"output_cost_per_token":10.0/1e6})
    }

    #[test]
    fn public_indexes_keep_exact_provider_keys_and_reject_invalid_prices() {
        let mut good = cost(2.0);
        good["input_cost_per_token_above_272k_tokens"] = json!(4e-6);
        good["output_cost_per_token_above_272k_tokens"] = json!(15e-6);
        good["input_cost_per_token_priority"] = json!(4e-6);
        good["output_cost_per_token_priority"] = json!(20e-6);
        let mut text = good.clone();
        text["output_cost_per_token"] = json!("0.00001");
        let mut huge = good.clone();
        huge["output_cost_per_token"] = json!(1.0);
        let mut image = good.clone();
        image["mode"] = json!("image_generation");
        let mut reseller = good.clone();
        reseller["litellm_provider"] = json!("azure");
        let models = from_litellm(
            &json!({"good":good,"free":cost(0.0),"text":text,"huge":huge,"image":image,"reseller":reseller}),
        );
        assert_eq!(models.len(), 1);
        assert_eq!(models["openai/good"]["cached"].as_f64(), Some(0.1));
        assert_eq!(
            models["openai/good"]["long"]["above"].as_f64(),
            Some(272000.0)
        );
        assert_eq!(
            models["openai/good"]["priority"]["output"].as_f64(),
            Some(20.0)
        );
        let listed = json!({"host":{"models":{"a/b":{"cost":{"input":1,"output":2,"cache_read":0.1,
            "tiers":[{"tier":{"type":"context","size":272000},"input":2,"output":3}]}}}}});
        let rates = from_models_dev(
            &listed,
            &["host/a/b".into(), "host/a".into(), "other/a/b".into()],
        );
        assert_eq!(rates.len(), 1);
        assert_eq!(rates["host/a/b"]["long"]["output"].as_f64(), Some(3.0));
        assert_eq!(
            rate_key("claude", "claude-opus-5-6[1M]").as_deref(),
            Some("anthropic/claude-opus-5-6")
        );
        assert_eq!(
            rate_key("opencode", "host/a/b").as_deref(),
            Some("host/a/b")
        );
        assert!(rate_key("opencode", "host/").is_none());
        assert!(rate_key("opencode", "gpt-6.2-sol").is_none());
    }

    #[tokio::test]
    async fn refresh_coalesces_and_retains_litellm_during_outage_and_after_restart() -> Result<()> {
        let home = tempfile::tempdir()?;
        let clock = Arc::new(AtomicI64::new(JANUARY_FIRST));
        let reads = Arc::new(Mutex::new(Vec::new()));
        let offline = Arc::new(AtomicBool::new(false));
        let gate = Arc::new(Notify::new());
        let book = RateBook::with_reader(
            home.path(),
            Box::new({
                let (reads, offline, gate) = (reads.clone(), offline.clone(), gate.clone());
                move |url| {
                    let (reads, offline, gate) = (reads.clone(), offline.clone(), gate.clone());
                    Box::pin(async move {
                        reads.lock().push(url);
                        if url == LITELLM {
                            if offline.load(Ordering::Acquire) {
                                return Err(anyhow!("offline"));
                            }
                            gate.notified().await;
                            return Ok(json!({"gpt-6.2-sol":cost(3.0)}));
                        }
                        Ok(
                            json!({"lab":{"models":{"new":{"cost":{"input":1,"output":2}}}},
                        "openai":{"models":{"gpt-6.2-sol":{"cost":{"input":99,"output":2}}}}}),
                        )
                    })
                }
            }),
            Box::new({
                let clock = clock.clone();
                move || clock.load(Ordering::Acquire)
            }),
        );
        let wanted = || vec![SOL.into(), "lab/new".into(), OLLAMA.into()];
        let updates = Arc::new(AtomicUsize::new(0));
        let mark = || {
            let updates = updates.clone();
            move || {
                updates.fetch_add(1, Ordering::AcqRel);
            }
        };
        assert_eq!(book.lookup(SOL).unwrap()["input"].as_f64(), Some(2.0));
        book.refresh(wanted(), false, mark());
        book.refresh(wanted(), true, || panic!("checks should coalesce"));
        assert_eq!(book.info()["refreshing"], true);
        gate.notify_one();
        book.settled().await;
        assert_eq!(updates.load(Ordering::Acquire), 1);
        assert_eq!(&*reads.lock(), &[LITELLM, MODELS_DEV]);
        assert_eq!(book.lookup(SOL).unwrap()["input"].as_f64(), Some(3.0));
        assert_eq!(book.lookup("lab/new").unwrap()["source"], "models.dev");
        assert_eq!(book.lookup(OLLAMA).unwrap()["input"].as_f64(), Some(0.15));
        assert_eq!(book.info()["asOf"], "2027-01-01");
        assert_eq!(
            book.info()["source"],
            "LiteLLM, then models.dev, then the list included with Storybench"
        );
        book.refresh(wanted(), true, || panic!("hourly limit"));
        clock.fetch_add(HOUR, Ordering::AcqRel);
        offline.store(true, Ordering::Release);
        book.refresh(wanted(), false, || panic!("daily limit"));
        book.refresh(vec![SOL.into()], true, mark());
        book.settled().await;
        assert_eq!(updates.load(Ordering::Acquire), 2);
        assert_eq!(&*reads.lock(), &[LITELLM, MODELS_DEV, LITELLM]);
        // Retry stamps are persisted even during a full outage. Verified rates
        // and their date survive it and a restart.
        let file = home.path().join(".local/state/storybench-next/rates.json");
        let saved: Value = serde_json::from_slice(&fs::read(&file)?)?;
        assert_eq!(saved["checked"], JANUARY_FIRST);
        assert_eq!(saved["attempted"], JANUARY_FIRST + HOUR);
        assert_eq!(
            RateBook::new(home.path()).lookup(SOL).unwrap()["input"].as_f64(),
            Some(3.0)
        );
        fs::write(file, "{")?;
        assert_eq!(
            RateBook::new(home.path()).lookup(SOL).unwrap()["input"].as_f64(),
            Some(2.0)
        );
        Ok(())
    }

    #[tokio::test]
    async fn moving_clock_back_keeps_models_and_allows_refresh() -> Result<()> {
        let home = tempfile::tempdir()?;
        let folder = home.path().join(".local/state/storybench-next");
        fs::create_dir_all(&folder)?;
        storybench_core::write_json(
            &folder.join("rates.json"),
            &json!({"checked":JANUARY_FIRST + DAY,
            "attempted":JANUARY_FIRST + DAY,"models": {SOL:{"input":3,"output":10,"source":"LiteLLM","asOf":"2026-12-22"}}}),
        )?;
        let book = RateBook::with_reader(
            home.path(),
            Box::new(|_| Box::pin(async { Err(anyhow!("offline")) })),
            Box::new(|| JANUARY_FIRST),
        );
        assert_eq!(book.lookup(SOL).unwrap()["input"].as_f64(), Some(3.0));
        assert_eq!(book.info()["asOf"], BUNDLED["asOf"]);
        book.refresh(vec![SOL.into()], false, || {});
        book.settled().await;
        let saved: Value = serde_json::from_slice(&fs::read(folder.join("rates.json"))?)?;
        assert_eq!(saved["attempted"], JANUARY_FIRST);
        Ok(())
    }
}
