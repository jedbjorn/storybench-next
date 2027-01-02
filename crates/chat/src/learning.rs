use super::*;
use history::{parsed, rows};
use prompts::*;
use storybench_store::shared_scope;

#[derive(Default)]
pub(crate) struct Learning {
    jobs: Mutex<HashMap<String, (String, CancellationToken)>>,
    retry: Mutex<HashMap<String, i64>>,
}
impl Learning {
    pub(crate) fn busy(&self, provider: Option<&str>) -> bool {
        self.jobs
            .lock()
            .values()
            .any(|(id, _)| provider.is_none_or(|p| p == id))
    }
    pub(crate) fn cancel(&self) {
        for (_, signal) in self.jobs.lock().values() {
            signal.cancel()
        }
    }
}
fn excerpt(value: &str, limit: usize) -> String {
    if len(value) <= limit {
        return value.to_owned();
    }
    format!("{} … {}", head(value, limit / 2), tail(value, limit / 2))
}
fn answers(questions: &[Value]) -> Value {
    let Some(last) = questions.iter().rev().find(|q| q["answers"].yes()) else {
        return Value::Null;
    };
    let text = last["answers"]
        .rows()
        .iter()
        .map(Json::s)
        .collect::<Vec<_>>()
        .join(" / ");
    json!({"question":excerpt(last["prompt"].s(),140),"reply":excerpt(&text,280)})
}

fn evidence(db: &Connection, run: &Run) -> Result<Value> {
    let turns = rows(
        db,
        "SELECT t.message, t.reply, t.context, e.questions FROM turns t
        LEFT JOIN exchanges e ON e.turn=t.id
        WHERE t.chat=? AND t.rowid <= (SELECT rowid FROM turns WHERE id=? AND chat=?)
        ORDER BY t.rowid DESC LIMIT 3",
        params![run.chat, run.id, run.chat],
    )?;
    let current = turns
        .first()
        .ok_or_else(|| error(400, "Chat unavailable."))?;
    let mut previous = vec![];
    for row in turns.iter().skip(1) {
        let mut item = json!({"creator":excerpt(row["message"].s(),400),"assistant":excerpt(row["reply"].s(),300)});
        item.set("answers", answers(parsed(&row["questions"])?.rows()));
        previous.push(item)
    }
    let state = run.live.lock();
    let mut creator = vec![current["message"].s()];
    creator.extend(state.steers.iter().map(|s| s["text"].s()));
    let mut record = json!({"creator":excerpt(&creator.join("\n\n"),1000),"context":excerpt(current["context"].s(),160),
        "output":run.project,"mode":run.mode,"at":storybench_core::now(),"previous":previous});
    record.set("answers", answers(&state.questions));
    record.set("review", run.review.clone());
    if let Some(text) = run.feedback.as_str() {
        record["feedback"] = json!(excerpt(text, 400))
    }
    Ok(record)
}
fn clip(value: &Value, limit: usize) -> Value {
    let text = if value.is_string() {
        value.s().to_owned()
    } else {
        value.to_string()
    };
    if len(&text) <= limit {
        return value.clone();
    }
    let side = limit.saturating_sub(1) / 2;
    json!(format!("{}…{}", head(&text, side), tail(&text, side)))
}
fn evidence_excerpt(evidence: &Value, count: usize) -> Value {
    let mut result = json!({});
    result.set("at", clip(&evidence["at"], 32));
    result.set("output", evidence["output"].clone());
    for (field, limit) in [
        ("creator", 900),
        ("answers", 350),
        ("feedback", 250),
        ("review", 150),
        ("mode", 20),
        ("context", 300),
    ] {
        result.set(field, clip(&evidence[field], limit / count));
    }
    if evidence["previous"].is_array() {
        result["previous"] = Value::Array(
            evidence["previous"]
                .rows()
                .iter()
                .take(2)
                .map(|p| {
                    let mut item = json!({});
                    for (field, limit) in [("creator", 250), ("answers", 100), ("assistant", 150)] {
                        item.set(field, clip(&p[field], limit / count));
                    }
                    item
                })
                .collect(),
        );
    }
    result
}

fn entries(
    data: &Value,
    mut evidence: impl FnMut(&str) -> Result<Option<Value>>,
) -> Result<(Vec<Value>, HashSet<String>)> {
    let mut result = vec![];
    let mut used = HashSet::new();
    let mut outputs = HashMap::<String, usize>::new();
    let history: HashMap<_, _> = data["items"]
        .rows()
        .iter()
        .filter(|v| v["learning"].yes())
        .map(|v| (v["id"].s(), v))
        .collect();
    let active: Vec<_> = data["items"]
        .rows()
        .iter()
        .filter(|v| v["learning"].yes() && v["status"] == "active")
        .collect();
    if active.len() < 40 {
        return Ok((result, used));
    }
    for (index, entry) in active.into_iter().enumerate() {
        let mut pending = vec![entry];
        let mut seen = HashSet::new();
        let mut leaves = vec![];
        while let Some(item) = pending.pop() {
            require(seen.insert(item["id"].s()), "Invalid observation history.")?;
            if item["learning"]["trigger"].yes() {
                leaves.push(item)
            } else {
                for source in item["learning"]["sources"].rows() {
                    pending.push(
                        *history
                            .get(source.s())
                            .ok_or_else(|| error(400, "Invalid observation history."))?,
                    )
                }
            }
        }
        leaves.sort_by(|a, b| b["createdAt"].s().cmp(a["createdAt"].s()));
        let mut samples = vec![];
        let mut leaves = leaves.into_iter();
        // Follow source lineage to actual turns. Prefer early and recent
        // evidence so a long chain cannot grow the prompt indefinitely.
        while samples.len() < 2 {
            let Some(item) = (if samples.is_empty() {
                leaves.next()
            } else {
                leaves.next_back()
            }) else {
                break;
            };
            let Some(mut row) = evidence(item["id"].s())? else {
                continue;
            };
            if row["output"].yes() {
                let next = outputs.len() + 1;
                row["output"] = json!(*outputs.entry(row["output"].s().to_string()).or_insert(next))
            }
            if row["creator"].yes() || row["answers"]["reply"].yes() || row["feedback"].yes() {
                samples.push((item, row))
            }
        }
        if samples.is_empty() {
            continue;
        }
        let count = samples.len();
        let mut sources = vec![];
        for (item, row) in samples {
            used.insert(item["id"].s().to_owned());
            let mut source = json!({"trigger":item["learning"]["trigger"]});
            if item["id"] != entry["id"] {
                source.merge(item.only(&["topic", "decision"]))
            }
            source.merge(evidence_excerpt(&row, count));
            sources.push(source)
        }
        result.push(json!({"number":index+1,"topic":entry["topic"],"decision":entry["decision"],"evidence":sources}));
    }
    Ok((result, used))
}

fn validate(raw: &str, entries: &[Value]) -> Result<Value> {
    require(len(raw) <= 100000, "Invalid distillation response.")?;
    let mut result: Value =
        serde_json::from_str(raw).map_err(|_| error(400, "Invalid distillation JSON."))?;
    normalize_integers(&mut result);
    let message = "Invalid distilled preferences.";
    let numbers = |v: &Value| {
        v.is_array() && v.rows().len() <= 40 && v.rows().iter().all(|n| (1..=40).contains(&n.n()))
    };
    require(
        result.fields(&["discarded", "preferences"])
            && numbers(&result["discarded"])
            && (1..=20).contains(&result["preferences"].rows().len()),
        message,
    )?;
    let mut coverage = result["discarded"].rows().to_vec();
    for pref in result["preferences"].as_array_mut().unwrap() {
        require(
            pref.fields(&["topic", "decision", "sources"])
                && numbers(&pref["sources"])
                && !pref["sources"].rows().is_empty(),
            message,
        )?;
        for (key, max) in [("topic", 64), ("decision", 500)] {
            let text = pref[key].s().trim_matches(js_whitespace);
            require(
                !text.is_empty() && len(text) <= max && !text.chars().any(|c| c.is_ascii_control()),
                message,
            )?;
            pref[key] = json!(text)
        }
        coverage.extend_from_slice(pref["sources"].rows());
    }
    require(
        coverage.len() == entries.len()
            && entries
                .iter()
                .all(|entry| coverage.contains(&entry["number"])),
        "Incomplete or duplicate observation coverage.",
    )?;
    require(
        result["preferences"].rows().len() < entries.len(),
        "Distillation did not reduce the batch.",
    )?;
    require(
        result["preferences"].rows().len() <= 20.min(entries.len().div_ceil(2)),
        "Too many distilled preferences.",
    )?;
    Ok(json!({"preferences":result["preferences"],"covered":coverage}))
}

impl Chat {
    pub(crate) async fn observe(&self, run: &Arc<Run>, input: &Value) -> Result<Value> {
        check(
            input["projectId"] == run.project,
            "Observation outside current output.",
            403,
        )?;
        let (_, production) = shared_scope(&run.cwd, &run.project)?;
        let id = uuid();
        {
            let mut state = run.live.lock();
            require(!state.observed, "Only one observation per turn.")?;
            state.observed = true;
        }
        let stored = self.history(|db| {
            let record = evidence(db, run)?;
            db.execute(
                "INSERT INTO observation_context(id,production,turn,evidence) VALUES(?,?,?,?)",
                params![id, production, run.id, record.to_string()],
            )?;
            Ok(())
        });
        if let Err(e) = stored {
            run.live.lock().observed = false;
            return Err(e);
        }
        let result = self
            .0
            .host
            .call("record-observation", json!({"input":input,"id":id}))
            .await;
        if !result.as_ref().is_ok_and(|r| r["result"] == "recorded") {
            run.live.lock().observed = false;
            self.history(|db| {
                db.execute("DELETE FROM observation_context WHERE id=?", [&id])?;
                Ok(())
            })?;
        }
        let mut result = result?;
        result["instruction"] =
            json!("Continue the creator’s request. Do not mention memory or saving unless asked.");
        Ok(result)
    }
    pub(crate) async fn after_turn(&self, run: &Run, client: &Value) -> Result<()> {
        let provider = client["id"].s();
        if self.closing() || !matches!(provider, "claude" | "codex") {
            return Ok(());
        }
        let (folder, production) = shared_scope(&run.cwd, &run.project)?;
        let learning = &self.0.learning;
        if learning
            .retry
            .lock()
            .get(&production)
            .is_some_and(|time| *time > ms())
        {
            return Ok(());
        }
        const SCOPE: &str = "FROM observation_context o JOIN turns t ON t.id=o.turn
            JOIN chats c ON c.id=t.chat WHERE o.production=? AND c.library=? AND c.provider=?";
        // Most turns have nothing to distill. Only read an excerpt when the
        // active set has reached the limit and that source actually gets sampled.
        if learning.jobs.lock().contains_key(&production)
            || !self.history(|db| {
                Ok(db
                    .prepare_cached(&format!("SELECT 1 {SCOPE} LIMIT 1"))?
                    .exists(params![production, self.0.root, provider])?)
            })?
        {
            return Ok(());
        }
        let cancel = self.0.closing.child_token();
        {
            let mut jobs = learning.jobs.lock();
            if jobs.contains_key(&production) {
                return Ok(());
            }
            jobs.insert(production.clone(), (provider.to_string(), cancel.clone()));
        }
        let mut requested = false;
        let result = async {
            let data = self.0.host.call("observations", json!({"folder":folder,"projectId":production})).await?;
            let lookup = format!("SELECT o.evidence {SCOPE} AND o.id=?");
            let (entries, used) = entries(&data, |id| {
                let raw = self.history(|db| {
                    Ok(db.prepare_cached(&lookup)?.query_row(
                        params![production, self.0.root, provider, id], |row| row.get::<_, String>(0)
                    ).optional()?)
                })?;
                Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
            })?;
            if entries.len() < 2 {
                return Ok(false);
            }
            let available = || -> Result<bool> {
                self.history(|db| {
                    let mut query = db.prepare_cached(&format!("SELECT 1 {SCOPE} AND o.id=?"))?;
                    for id in &used {
                        if !query.exists(params![production, self.0.root, provider, id])? {
                            return Ok(false);
                        }
                    }
                    Ok(true)
                })
            };
            let limit = 20.min(entries.len().div_ceil(2));
            let instructions = [DISTILL_FOCUS, DISTILL_SOURCE, DISTILL_MERGE, DISTILL_RESPONSE, DISTILL_ACCOUNT, DISTILL_ORDER].join("\n");
            let prompt = format!("{instructions}\nKeep at most {limit} preferences for this batch.\n{}", json!(entries));
            requested = true;
            let info = self.0.clients.inspect(client, false).await?;
            let model = routing::lead_model(&info);
            require(!model.is_empty(), "No compatible distillation model.")?;
            require(available()?, "Source chat unavailable.")?;
            let scratch = tempfile::Builder::new().prefix("storybench-distill-").tempdir()?;
            let input = json!({"executable":client["executable"],"cwd":scratch.path(),"model":model,"prompt":prompt,"stage":"distill",
                "meter":{"role":"learning","project":production,"turn":run.id}});
            self.0.clients.guard(client, &model).await?;
            let signal = cancel.child_token();
            let reply = Arc::new(Mutex::new(String::new()));
            let call = self.distill_call(provider, &input, signal.clone(), reply.clone());
            let deadline = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(180)).await;
                signal.cancel()
            });
            let generated = call.invoke().await;
            deadline.abort();
            generated?;
            let raw = reply.lock().trim_matches(js_whitespace).to_owned();
            let fence = Regex::new(r"(?is)^`{3}(?:json)?\s*(.*?)\s*`{3}$").unwrap();
            let mut result = validate(&fence.replace(&raw, "$1"), &entries)?;
            if !available()? || cancel.is_cancelled() {
                return Ok(false);
            }
            result.merge(json!({"projectId":production,"folder":folder,"revision":data["revision"]}));
            Ok::<_, anyhow::Error>(self.0.host.call("compact-observations", result).await? == true)
        }
        .await;
        {
            let mut retry = learning.retry.lock();
            match result {
                Ok(false) if requested => {
                    retry.insert(production.clone(), ms() + 60_000);
                }
                Err(_) if !cancel.is_cancelled() => {
                    eprintln!(
                        "Style distillation deferred. Original preferences retained. Retrying after 15 minutes on the next compatible turn."
                    );
                    retry.insert(production.clone(), ms() + 900_000);
                }
                _ => {
                    retry.remove(&production);
                }
            }
        }
        learning.jobs.lock().remove(&production);
        Ok(())
    }
}
