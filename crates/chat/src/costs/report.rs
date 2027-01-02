use super::*;
use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use serde::Serialize;
use serde_json::Map;
use std::collections::BTreeMap;

const WINDOW_DAYS: usize = 30;
const MAX_DAYS: usize = 20_000;

fn date(at: i64) -> Option<NaiveDate> {
    let time = DateTime::<Utc>::from_timestamp_millis(at)?.with_timezone(&Local);
    Some(time.naive_utc().checked_add_offset(*time.offset())?.date())
}

fn monday(day: NaiveDate) -> NaiveDate {
    day.checked_sub_days(chrono::Days::new(
        day.weekday().num_days_from_monday().into(),
    ))
    .unwrap_or(day)
}

fn parse_time(text: &str, local_date: bool) -> Option<i64> {
    let text = text.trim();
    if text.len() == 10 {
        let date = NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()?;
        return if local_date {
            Some(
                Local
                    .from_local_datetime(&date.and_hms_opt(12, 0, 0)?)
                    .earliest()?
                    .timestamp_millis(),
            )
        } else {
            Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis())
        };
    }
    if let Ok(stamp) =
        DateTime::parse_from_rfc3339(text).or_else(|_| DateTime::parse_from_rfc2822(text))
    {
        return Some(stamp.timestamp_millis());
    }
    // Legacy timestamps without a zone use local time. If the clock jumps
    // forward, preserve the offset within the skipped hour, like Date.parse.
    let stamp = [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S%.f",
    ]
    .into_iter()
    .find_map(|format| NaiveDateTime::parse_from_str(text, format).ok())?;
    if let Some(local) = Local.from_local_datetime(&stamp).earliest() {
        return Some(local.timestamp_millis());
    }
    let before = stamp.checked_sub_signed(chrono::TimeDelta::hours(24))?;
    let offset = Local
        .from_local_datetime(&before)
        .earliest()?
        .offset()
        .local_minus_utc();
    Some(stamp.and_utc().timestamp_millis() - i64::from(offset) * 1000)
}

pub(super) fn sync_outputs(db: &mut Connection, root: &str, projects: &[Value]) -> Result<usize> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut waiting = 0;
    {
        let mut put = tx.prepare_cached(
            "INSERT INTO cost_outputs(library,project,file,type,staged,consumed) VALUES(?,?,?,?,?,?)
             ON CONFLICT(library,project,file) DO UPDATE SET type=excluded.type,staged=excluded.staged,
             consumed=excluded.consumed",
        )?;
        for project in projects {
            let retired = project["retired"].yes() || project["production"]["retired"].yes();
            for (file, kind) in storybench_store::release_deliverables(project) {
                let Some(staged) = parse_time(file["createdAt"].s(), false) else {
                    continue;
                };
                let consumed = if file["consumed"].yes() {
                    let value = if file["consumedAt"].yes() {
                        &file["consumedAt"]
                    } else {
                        &file["createdAt"]
                    };
                    let Some(consumed) = parse_time(value.s(), true) else {
                        continue;
                    };
                    Some(consumed)
                } else {
                    None
                };
                put.execute(params![
                    root,
                    project["id"].as_str(),
                    file["id"].as_str(),
                    kind,
                    staged,
                    consumed
                ])?;
                if !retired
                    && consumed.is_none()
                    && !file["retired"].yes()
                    && !file["missing"].yes()
                {
                    waiting += 1;
                }
            }
        }
    }
    tx.commit()?;
    Ok(waiting)
}

#[derive(Default)]
struct Day {
    usd: f64,
    staged: usize,
    gaps: usize,
    types: Map<String, Value>,
    version: Option<String>,
}

#[derive(Default, Serialize)]
struct Week {
    start: String,
    usd: f64,
    consumed: u64,
    staged: usize,
    gaps: usize,
}

#[derive(Serialize)]
struct Role {
    role: String,
    model: String,
    runs: usize,
    priced: usize,
    gaps: usize,
    usd: f64,
    first: i64,
    last: i64,
}

#[derive(Default, Serialize)]
struct Coverage {
    runs: usize,
    uncounted: usize,
    unpriced: usize,
    external: usize,
    approximate: usize,
    models: Vec<String>,
}

fn add_type(types: &mut Map<String, Value>, kind: &str, count: u64) {
    let entry = types.entry(kind.to_owned()).or_insert(json!(0));
    *entry = json!(entry.as_u64().unwrap_or_default() + count);
}

pub(super) fn report(
    db: &Connection,
    root: &str,
    rates: &RateBook,
    range: i64,
    now: i64,
) -> Result<Value> {
    let today = date(now).ok_or_else(|| anyhow!("Invalid cost report date"))?;
    let since = (range != 0).then(|| today - chrono::Days::new((range - 1) as u64));
    let runs = history::rows(
        db,
        "SELECT id,role,provider,model,version,started,status,approximate,unpriced,usd,
                CASE WHEN unpriced>0 THEN lines END lines
         FROM cost_runs WHERE library=? ORDER BY started",
        [root],
    )?;
    let mut days = BTreeMap::<NaiveDate, Day>::new();
    let mut first = None;
    let mut roles = Vec::<Role>::new();
    let mut kinds = HashMap::new();
    let mut coverage = Coverage::default();
    let mut unknown = HashSet::new();
    // The caller holds the history lock. Snapshot membership so all rows in
    // this report use the same understanding of which calls are still live.
    let active: HashSet<_> = rates.ledger.calls.lock().active.keys().cloned().collect();
    for run in runs {
        let usd = run["usd"].as_f64();
        let unpriced = run["unpriced"].yes();
        let live = active.contains(run["id"].s());
        if usd.is_none() && !unpriced && live {
            continue;
        }
        let started = run["started"].n();
        let Some(key) = date(started) else { continue };
        if (usd.is_some() || unpriced) && first.is_none() {
            first = Some(key);
        }
        let day = days.entry(key).or_default();
        day.usd += usd.unwrap_or_default();
        if run["version"].yes() {
            day.version = Some(run["version"].s().to_owned());
        }
        let gap = unpriced || usd.is_none();
        day.gaps += usize::from(gap);
        if since.is_some_and(|since| key < since) {
            continue;
        }
        if run["provider"] == "external" {
            coverage.external += 1;
            continue;
        }
        coverage.runs += 1;
        if unpriced {
            coverage.unpriced += 1;
            for line in saved_lines(&run["lines"])? {
                if line["usd"].is_null() && line["model"].yes() {
                    unknown.insert(line["model"].s().to_owned());
                }
            }
        } else if usd.is_none() {
            coverage.uncounted += 1;
        } else if run["approximate"].yes() || (run["status"] == "running" && !live) {
            coverage.approximate += 1;
        }
        let role = run["role"].s().to_owned();
        let model = run["model"].s().to_owned();
        let index = kinds
            .entry((role.clone(), model.clone()))
            .or_insert(roles.len());
        if *index == roles.len() {
            roles.push(Role {
                role,
                model,
                runs: 0,
                priced: 0,
                gaps: 0,
                usd: 0.0,
                first: started,
                last: started,
            });
        }
        let row = &mut roles[*index];
        row.runs += 1;
        row.gaps += usize::from(gap);
        row.last = started;
        if let Some(usd) = usd {
            row.priced += 1;
            row.usd += usd;
        }
    }
    for output in history::rows(
        db,
        "SELECT type,staged,consumed FROM cost_outputs WHERE library=?",
        [root],
    )? {
        if let Some(key) = output["staged"].as_i64().and_then(date) {
            days.entry(key).or_default().staged += 1;
        }
        if let Some(key) = output["consumed"].as_i64().and_then(date) {
            add_type(
                &mut days.entry(key).or_default().types,
                output["type"].s(),
                1,
            );
        }
    }
    let (headline, series, weeks) = timeline(&mut days, first, today, since);
    coverage.models = unknown.into_iter().collect();
    coverage
        .models
        .sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    roles.sort_by(|a, b| b.usd.total_cmp(&a.usd).then_with(|| b.runs.cmp(&a.runs)));
    let routing: Vec<_> = history::rows(
        db,
        "SELECT at,action,preset FROM cost_routing ORDER BY at",
        [],
    )?
    .into_iter()
    .filter_map(|mut row| {
        let key = date(row["at"].n())?;
        if since.is_some_and(|since| key < since) {
            return None;
        }
        row.drop_key("at");
        row["day"] = json!(key.to_string());
        Some(row)
    })
    .collect();
    Ok(
        json!({"windowDays": WINDOW_DAYS, "headline": headline, "since": first.map(|day| day.to_string()),
        "series": series, "weeks": weeks, "staged": rates.ledger.waiting.load(Ordering::Acquire),
        "roles": roles, "routing": routing, "coverage": coverage, "rates": rates.info()}),
    )
}

fn timeline(
    days: &mut BTreeMap<NaiveDate, Day>,
    first: Option<NaiveDate>,
    today: NaiveDate,
    since: Option<NaiveDate>,
) -> (Value, Vec<Value>, Vec<Week>) {
    let mut series = Vec::new();
    let mut headline = Value::Null;
    let mut weeks = BTreeMap::new();
    let mut version = None;
    let mut window = VecDeque::<Day>::new();
    let dates = first
        .into_iter()
        .flat_map(|first| first.iter_days())
        .take_while(|day| *day <= today)
        .take(MAX_DAYS);
    for key in dates {
        let day = days.remove(&key).unwrap_or_default();
        let start = monday(key);
        let week = weeks.entry(start).or_insert_with(|| Week {
            start: start.to_string(),
            ..Week::default()
        });
        week.usd += day.usd;
        week.gaps += day.gaps;
        week.consumed += day.types.values().filter_map(Value::as_u64).sum::<u64>();
        week.staged += day.staged;
        if day.version.is_some() {
            version = day.version.clone();
        }
        window.push_back(day);
        if window.len() > WINDOW_DAYS {
            window.pop_front();
        }
        let mut usd = 0.0;
        let mut gaps = 0;
        let mut consumed = 0;
        let mut types = Map::new();
        for entry in &window {
            usd += entry.usd;
            gaps += entry.gaps;
            for (kind, count) in &entry.types {
                let count = count.as_u64().unwrap_or_default();
                consumed += count;
                add_type(&mut types, kind, count);
            }
        }
        let per_deliverable =
            (consumed != 0 && (usd != 0.0 || gaps == 0)).then(|| usd / consumed as f64);
        let mut point = json!({"day": key.to_string(), "usd": usd, "consumed": consumed, "types": types,
            "perDeliverable": per_deliverable, "days": window.len(), "gaps": gaps});
        if let Some(version) = &version {
            point["version"] = json!(version);
        }
        if since.is_none_or(|since| key >= since) {
            series.push(point.clone());
        }
        headline = point;
    }
    let earliest_week = since.map(monday);
    let weeks = weeks
        .into_iter()
        .filter_map(|(start, week)| {
            earliest_week
                .is_none_or(|date| start >= date)
                .then_some(week)
        })
        .collect();
    (headline, series, weeks)
}
