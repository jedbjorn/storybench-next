//! Durable estimates for model calls and releases. Rows are independent of
//! chat and project history and contain no messages, assignments or reports.
use super::*;
use crate::rates::{KINDS, RateBook, applied, number, rate_key, string};
use rusqlite::TransactionBehavior;
use std::sync::{Weak, atomic::AtomicUsize};

mod pricing;
mod report;
use pricing::{Price, price_of, price_run};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const SAVE_EVERY: i64 = 5000;

pub(crate) const COST_TABLES: &str = "
  CREATE TABLE IF NOT EXISTS cost_runs (
    id TEXT PRIMARY KEY, library TEXT NOT NULL, project TEXT NOT NULL, turn TEXT, worker TEXT,
    role TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
    preset TEXT, version TEXT, started INTEGER NOT NULL, ended INTEGER, status TEXT NOT NULL,
    approximate INTEGER NOT NULL, unpriced INTEGER NOT NULL, usd REAL, lines TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS cost_runs_library ON cost_runs(library,started);
  CREATE INDEX IF NOT EXISTS cost_runs_turn ON cost_runs(turn);
  CREATE TABLE IF NOT EXISTS cost_outputs (
    library TEXT NOT NULL, project TEXT NOT NULL, file TEXT NOT NULL, type TEXT NOT NULL,
    staged INTEGER NOT NULL, consumed INTEGER, PRIMARY KEY(library,project,file)
  );
  CREATE TABLE IF NOT EXISTS cost_routing (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, preset TEXT NOT NULL, roles TEXT
  );
  CREATE TABLE IF NOT EXISTS cost_imports (name TEXT PRIMARY KEY, at INTEGER NOT NULL);";

#[derive(Default)]
pub(super) struct Ledger {
    calls: Mutex<Calls>,
    output_sync: Mutex<()>,
    waiting: AtomicUsize,
}

#[derive(Default)]
struct Calls {
    active: HashMap<String, Meter>,
    stopping: bool,
}

#[derive(Clone)]
pub(crate) struct Meter {
    chat: Weak<Inner>,
    id: String,
    provider: String,
    started: i64,
    measurement: Arc<Mutex<Measurement>>,
}

struct Measurement {
    // Providers can revise a request after its first count. Keep the original
    // insertion position so equal-cost lines keep their attribution order.
    positions: HashMap<Option<String>, usize>,
    requests: Vec<Value>,
    usage: Value,
    held: HashMap<String, Value>,
    saved: i64,
    ended: bool,
}

impl Meter {
    pub(crate) fn usage(&self, value: &Value) {
        self.record(|measurement| measurement.usage = value.clone());
    }

    pub(crate) fn request(&self, value: &Value) {
        self.record(|measurement| {
            let key = value.get("key").map(Value::to_string);
            let position = measurement
                .positions
                .entry(key)
                .or_insert(measurement.requests.len());
            if *position == measurement.requests.len() {
                measurement.requests.push(value.clone());
            } else {
                measurement.requests[*position] = value.clone();
            }
        });
    }

    fn record(&self, add: impl FnOnce(&mut Measurement)) {
        let mut measurement = self.measurement.lock();
        if measurement.ended {
            return;
        }
        add(&mut measurement);
        let now = ms();
        if now - measurement.saved >= SAVE_EVERY
            && let Some(chat) = self.chat.upgrade()
        {
            guard(self.save(&Chat(chat), &mut measurement, "running", now));
        }
    }

    pub(crate) fn finish(&self, status: &str) {
        self.end(status, true);
    }

    fn end(&self, status: &str, refresh: bool) {
        let Some(chat) = self.chat.upgrade().map(Chat) else {
            return;
        };
        let mut measurement = self.measurement.lock();
        if measurement.ended {
            return;
        }
        measurement.ended = true;
        let saved = self.save(&chat, &mut measurement, status, ms());
        if saved.is_err() {
            chat.0.prices.ledger.calls.lock().active.remove(&self.id);
        }
        drop(measurement);
        if guard(saved).is_some_and(|price| price.unpriced != 0) && refresh && !chat.closing() {
            guard(chat.refresh_costs(true));
        }
    }

    fn save(
        &self,
        chat: &Chat,
        measurement: &mut Measurement,
        status: &str,
        now: i64,
    ) -> Result<Price> {
        measurement.saved = now;
        chat.history(|db| {
            let price = price_run(
                &self.provider,
                &measurement.requests,
                &measurement.usage,
                self.started,
                false,
                |key| {
                    if let Some(rate) = measurement.held.get(key) {
                        return Some(rate.clone());
                    }
                    let rate = chat.0.prices.lookup(key)?;
                    measurement.held.insert(key.to_owned(), rate.clone());
                    Some(rate)
                },
            );
            let model = price.dominant_model();
            db.execute(
                "UPDATE cost_runs SET ended=?,status=?,approximate=?,unpriced=?,usd=?,lines=?,
                 model=CASE WHEN ?='' THEN model ELSE ? END WHERE id=?",
                params![
                    (status != "running").then_some(now),
                    status,
                    price.approximate,
                    price.unpriced,
                    price.usd,
                    price.lines_json()?,
                    model,
                    model,
                    self.id
                ],
            )?;
            if status != "running" {
                chat.0.prices.ledger.calls.lock().active.remove(&self.id);
            }
            Ok(price)
        })
    }
}

fn guard<T>(result: Result<T>) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(error) => {
            if error.to_string() != "database is not open" {
                eprintln!("Cost record skipped: {error}");
            }
            None
        }
    }
}

fn insert(db: &Connection, root: &str, row: &Value, price: &Price) -> Result<()> {
    db.execute(
        "INSERT OR IGNORE INTO cost_runs(id,library,project,turn,worker,role,provider,model,effort,preset,
         version,started,ended,status,approximate,unpriced,usd,lines) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params![row["id"].s(), row["library"].as_str().unwrap_or(root), row["project"].s(),
            row["turn"].as_str(), row["worker"].as_str(), row["role"].as_str().unwrap_or("other"),
            row["provider"].s(), row["model"].s(), row["effort"].s(), row["preset"].as_str(),
            row["version"].as_str(), row["started"].n(), row["ended"].as_i64(), row["status"].s(),
            price.approximate, price.unpriced, price.usd, price.lines_json()?],
    )?;
    Ok(())
}

fn import_history(db: &mut Connection, root: &str, rates: &RateBook) -> Result<()> {
    if db
        .query_row("SELECT 1 FROM cost_imports WHERE name='turns'", [], |_| {
            Ok(())
        })
        .optional()?
        .is_some()
    {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let rows = history::rows(
        &tx,
        "SELECT t.id,t.model,t.effort,t.error,c.library,c.project,c.provider,c.updated,
                u.usage,u.started,w.workers,p.preset
         FROM turns t JOIN chats c ON c.id=t.chat LEFT JOIN turn_usage u ON u.turn=t.id
         LEFT JOIN work_reports w ON w.turn=t.id LEFT JOIN turn_presets p ON p.turn=t.id
         WHERE NOT EXISTS (SELECT 1 FROM cost_runs r WHERE r.turn=t.id)",
        [],
    )?;
    for row in rows {
        let started = row["started"].as_i64().unwrap_or(row["updated"].n());
        let add = |mut run: Value, usage: &Value| {
            for field in ["library", "project", "preset"] {
                run[field] = row[field].clone();
            }
            run["turn"] = row["id"].clone();
            run["started"] = json!(started);
            if usage["model"].yes() {
                run["model"] = usage["model"].clone();
            }
            let price = price_run(run["provider"].s(), &[], usage, started, true, |key| {
                rates.lookup(key)
            });
            insert(&tx, root, &run, &price)
        };
        // Missing or damaged legacy counts are visible gaps.
        add(
            json!({"id": format!("turn:{}", row["id"].s()), "role": "lead",
            "provider": row["provider"], "model": row["model"], "effort": row["effort"],
            "status": if row["error"].yes() { "failed" } else { "completed" }}),
            &parse_legacy(&row["usage"]),
        )?;
        for job in parse_legacy(&row["workers"]).rows() {
            if !job["workerId"].yes() || !job["provider"].yes() {
                continue;
            }
            let started = job
                .get("started")
                .filter(|value| !value.is_null())
                .map(Json::yes)
                .unwrap_or(job["status"] != "Denied");
            if !job["usage"].yes() && !started {
                continue;
            }
            add(
                json!({"id": format!("worker:{}", job["workerId"].s()), "worker": job["workerId"],
                "provider": job["provider"], "role": job["role"], "model": job["model"],
                "effort": job["effort"], "status": string(job.get("status")).to_lowercase()}),
                &job["usage"],
            )?;
        }
    }
    tx.execute(
        "INSERT OR IGNORE INTO cost_imports(name,at) VALUES('turns',?)",
        [ms()],
    )?;
    tx.commit()?;
    Ok(())
}

fn parse_legacy(value: &Value) -> Value {
    serde_json::from_str(value.s()).unwrap_or_default()
}

fn saved_lines(value: &Value) -> Result<Vec<Value>> {
    Ok(serde_json::from_str(value.s())?)
}

fn reprice(db: &Connection, root: &str, rates: &RateBook) -> Result<()> {
    let rows = history::rows(
        db,
        "SELECT id,provider,approximate,lines FROM cost_runs WHERE library=? AND unpriced>0",
        [root],
    )?;
    for row in rows {
        let id = row["id"].s();
        if rates.ledger.calls.lock().active.contains_key(id) {
            continue;
        }
        let mut lines = saved_lines(&row["lines"])?;
        let mut changed = false;
        for line in &mut lines {
            if !line["usd"].is_null() {
                continue;
            }
            let provider = row["provider"].s();
            let Some(mut rate) =
                rate_key(provider, line["model"].s()).and_then(|key| rates.lookup(&key))
            else {
                continue;
            };
            // Old lines have lost individual request sizes and times. Priority
            // remains usable because processing speed is stored on the line.
            let has_tiers = rate["long"].yes() || rate["peak"].yes();
            rate.drop_key("long");
            rate.drop_key("peak");
            let terms = applied(&rate, provider, 0, 0, &line["speed"]);
            line["usd"] = json!(price_of(line, &terms.rates));
            line["rates"] = terms.rates;
            line["asOf"] = rate["asOf"].clone();
            line["source"] = rate["source"].clone();
            if has_tiers || !terms.known {
                line["approximate"] = json!(true);
            }
            changed = true;
        }
        if changed {
            let price = Price::settle(lines, row["approximate"].yes());
            db.execute(
                "UPDATE cost_runs SET approximate=?,unpriced=?,usd=?,lines=? WHERE id=?",
                params![
                    price.approximate,
                    price.unpriced,
                    price.usd,
                    price.lines_json()?,
                    id
                ],
            )?;
        }
    }
    Ok(())
}

fn wanted_rates(db: &Connection, root: &str) -> Result<Vec<String>> {
    let mut keys = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |provider: &Value, model: &Value| {
        if let Some(key) = rate_key(provider.s(), model.s())
            && seen.insert(key.clone())
        {
            keys.push(key);
        }
    };
    for row in history::rows(
        db,
        "SELECT DISTINCT provider,model FROM cost_runs WHERE library=? AND usd IS NOT NULL",
        [root],
    )? {
        add(&row["provider"], &row["model"]);
    }
    for row in history::rows(
        db,
        "SELECT provider,lines FROM cost_runs WHERE library=? AND unpriced>0",
        [root],
    )? {
        for line in saved_lines(&row["lines"])? {
            if line["usd"].is_null() {
                add(&row["provider"], &line["model"]);
            }
        }
    }
    Ok(keys)
}

impl Chat {
    pub(crate) fn open_costs(&self, db: &mut Connection) -> Result<()> {
        db.execute_batch(COST_TABLES)?;
        guard(import_history(db, &self.0.root, &self.0.prices));
        Ok(())
    }

    pub(crate) fn meter(&self, provider: &str, model: &str, effort: &str, meter: &Value) -> Meter {
        let started = ms();
        let meter_handle = Meter {
            chat: Arc::downgrade(&self.0),
            id: uuid(),
            provider: provider.to_owned(),
            started,
            measurement: Arc::new(Mutex::new(Measurement {
                positions: HashMap::new(),
                requests: Vec::new(),
                usage: Value::Null,
                held: HashMap::new(),
                saved: started,
                ended: false,
            })),
        };
        let mut measurement = meter_handle.measurement.lock();
        {
            let mut calls = self.0.prices.ledger.calls.lock();
            if calls.stopping {
                measurement.ended = true;
                drop(measurement);
                return meter_handle;
            }
            calls
                .active
                .insert(meter_handle.id.clone(), meter_handle.clone());
        }
        let row = json!({"id": meter_handle.id, "role": meter["role"], "project": meter["project"],
            "library": meter["library"], "turn": meter["turn"], "worker": meter["worker"],
            "preset": meter["preset"], "provider": provider, "model": model, "effort": effort,
            "started": started, "version": VERSION, "status": "running"});
        guard(self.history(|db| insert(db, &self.0.root, &row, &Price::default())));
        drop(measurement);
        meter_handle
    }

    pub(crate) fn stop_costs(&self) {
        let meters: Vec<_> = {
            let mut calls = self.0.prices.ledger.calls.lock();
            calls.stopping = true;
            calls.active.values().cloned().collect()
        };
        for meter in meters {
            meter.end("stopped", false);
        }
    }

    pub(crate) fn cost_routing(&self, event: &Value) {
        guard(self.history(|db| {
            db.execute(
                "INSERT INTO cost_routing(id,at,action,preset,roles) VALUES(?,?,?,?,?)",
                params![
                    uuid(),
                    ms(),
                    event["action"].as_str(),
                    event["preset"].as_str(),
                    event["roles"].yes().then(|| event["roles"].to_string())
                ],
            )?;
            Ok(())
        }));
    }

    pub(crate) fn cost_external(
        &self,
        project: &str,
        turn: &str,
        started: i64,
        preset: &str,
        status: &str,
    ) {
        let row = json!({"id": format!("external:{turn}"), "project": project, "turn": turn,
            "role": "lead", "provider": "external", "preset": preset, "version": VERSION,
            "started": started, "ended": ms(), "status": status});
        guard(self.history(|db| insert(db, &self.0.root, &row, &Price::default())));
    }

    fn refresh_costs(&self, urgent: bool) -> Result<()> {
        let wanted = self.history(|db| wanted_rates(db, &self.0.root))?;
        let chat = Arc::downgrade(&self.0);
        self.0.prices.refresh(wanted, urgent, move || {
            if let Some(chat) = chat.upgrade()
                && !chat.closing.is_cancelled()
            {
                // A background index fetch must not reopen history at shutdown.
                let history = chat.db.lock();
                if let Some(db) = history.as_ref() {
                    guard(reprice(db, &chat.root, &chat.prices));
                }
            }
        });
        Ok(())
    }

    fn sync_library_outputs(&self, include_staged: bool) -> Result<()> {
        // Keep reading the library and updating the ledger in the same order
        // when a report and a background save overlap.
        let ledger = &self.0.prices.ledger;
        let _sync = ledger.output_sync.lock();
        let library = self.0.store.output_catalog()?;
        let projects = library["projects"].rows();
        if !include_staged
            && !projects.iter().any(|project| {
                project["files"]
                    .rows()
                    .iter()
                    .any(|file| file["consumed"].yes())
            })
        {
            return Ok(());
        }
        self.history(|db| {
            let waiting = report::sync_outputs(db, &self.0.root, projects)?;
            ledger.waiting.store(waiting, Ordering::Release);
            Ok(())
        })
    }

    pub async fn remember_outputs(&self, changed: bool) {
        if let Err(error) = self.sync_library_outputs(changed) {
            eprintln!("Finished work was not recorded for costs: {error}");
        }
    }

    pub async fn costs(&self, data: Value) -> Result<Value> {
        let range = data.get("range").map_or(Some(0.0), Value::as_f64);
        require(
            matches!(range, Some(0.0 | 90.0 | 365.0)),
            "Choose a listed range.",
        )?;
        let wait = data["wait"] == true;
        if wait {
            self.0.prices.settled().await;
        }
        self.sync_library_outputs(true)?;
        if !wait {
            self.refresh_costs(false)?;
        }
        self.history(|db| {
            report::report(
                db,
                &self.0.root,
                &self.0.prices,
                range.unwrap_or_default() as i64,
                ms(),
            )
        })
    }
}

#[cfg(test)]
mod tests;
