use super::*;
use rusqlite::{Params, TransactionBehavior, types::ValueRef};
use service::Live;

pub(crate) fn rows(db: &Connection, sql: &str, values: impl Params) -> Result<Vec<Value>> {
    let mut statement = db.prepare_cached(sql)?;
    let names: Vec<String> = statement
        .column_names()
        .into_iter()
        .map(str::to_string)
        .collect();
    let mut query = statement.query(values)?;
    let mut output = vec![];
    while let Some(row) = query.next()? {
        let mut out = json!({});
        for (index, name) in names.iter().enumerate() {
            out[name] = match row.get_ref(index)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => json!(n),
                ValueRef::Text(s) | ValueRef::Blob(s) => json!(std::str::from_utf8(s)?),
            }
        }
        output.push(out);
    }
    Ok(output)
}
pub(super) fn one(db: &Connection, sql: &str, values: impl Params) -> Result<Value> {
    Ok(rows(db, sql, values)?
        .into_iter()
        .next()
        .unwrap_or_default())
}
pub(super) fn parsed(value: &Value) -> Result<Value> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    Ok(serde_json::from_str(value.s())?)
}
pub(super) fn first(db: &Connection, id: &str) -> Result<Value> {
    one(
        db,
        "SELECT * FROM followups WHERE chat=? ORDER BY rowid LIMIT 1",
        [id],
    )
}
pub(super) fn last_id(db: &Connection, id: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT id FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()?)
}
pub(super) fn saved_route(db: &Connection, id: &str) -> Result<Value> {
    let row = one(
        db,
        "SELECT selection,choice FROM chat_routes LEFT JOIN chat_overrides USING(chat) WHERE chat=?",
        [id],
    )?;
    if row.is_null() {
        return Ok(Value::Null);
    }
    let mut route = json!({"expected":row["selection"]});
    route.set("override", parsed(&row["choice"])?);
    Ok(route)
}
pub(super) fn enqueue(
    db: &Connection,
    chat: &str,
    text: &str,
    context: &str,
    surface: &Value,
) -> Result<()> {
    db.execute(
        "INSERT INTO followups(id,chat,text,context,surface) VALUES(?,?,?,?,?)",
        params![uuid(), chat, text, context, surface.to_string()],
    )?;
    Ok(())
}
pub(super) fn save_steers(db: &Connection, run: &Run, state: &Live) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO turn_steers(turn,steers) VALUES(?,?)",
        params![run.id, state.visible_steers().to_string()],
    )?;
    Ok(())
}
fn reports(row: &mut Value) -> Result<()> {
    if !row["arcRound"].yes() {
        row.drop_key("arcRound")
    }
    for k in ["questions", "workers", "usage", "compaction", "steers"] {
        if row[k].yes() {
            row[k] = parsed(&row[k])?
        } else {
            row.drop_key(k)
        }
    }
    Ok(())
}
fn worker_usage(jobs: &Value) -> Vec<Value> {
    jobs.rows()
        .iter()
        .filter(|w| w["usage"].yes() || w["started"].as_bool().unwrap_or(w["status"] != "Denied"))
        .map(|w| w["usage"].clone())
        .collect()
}
fn turn_totals(row: &mut Value, external: bool) {
    row["usageTotals"] = usage::summarize(
        if external {
            &[]
        } else {
            std::slice::from_ref(&row["usage"])
        },
        &worker_usage(&row["workers"]),
    )
}
pub(super) fn chat_totals(
    db: &Connection,
    chat: &str,
    active: Option<&Value>,
    external: bool,
) -> Result<Value> {
    let mut lead = vec![];
    let mut workers = vec![];
    for row in rows(
        db,
        "SELECT usage,workers FROM turns LEFT JOIN turn_usage ON turn_usage.turn=id LEFT JOIN work_reports ON work_reports.turn=id WHERE chat=? AND id IS NOT ?",
        params![chat, active.map(|a| a["id"].s())],
    )? {
        if !external {
            lead.push(parsed(&row["usage"])?)
        }
        workers.extend(worker_usage(&parsed(&row["workers"])?))
    }
    if let Some(active) = active {
        if !external {
            lead.push(active["usage"].clone())
        }
        workers.extend(worker_usage(&active["workers"]));
    }
    Ok(usage::summarize(&lead, &workers))
}

const TURN_ROWS: &str = "FROM turns
    LEFT JOIN turn_arcs ON turn_arcs.turn=id LEFT JOIN work_reports ON work_reports.turn=id
    LEFT JOIN turn_steers ON turn_steers.turn=id LEFT JOIN exchanges ON exchanges.turn=id
    LEFT JOIN turn_usage ON turn_usage.turn=id LEFT JOIN turn_compactions ON turn_compactions.turn=id
    WHERE chat=?";
pub(super) fn messages(
    db: &Connection,
    chat: &str,
    before: Option<&str>,
    external: bool,
) -> Result<Value> {
    let sql = format!(
        "SELECT id,message,context,model,effort,reply,error,workers,questions,usage,arcRound,compaction,steers {TURN_ROWS}
        AND (? IS NULL OR turns.rowid < (SELECT rowid FROM turns WHERE id=? AND chat=?))
        ORDER BY turns.rowid DESC LIMIT 41"
    );
    let mut turns = rows(db, &sql, params![chat, before, before, chat])?;
    let older = turns.len() > 40;
    turns.truncate(40);
    turns.reverse();
    for row in &mut turns {
        reports(row)?;
        turn_totals(row, external)
    }
    Ok(json!({"turns":turns,"older":older}))
}

impl Chat {
    pub(crate) fn history<T>(&self, op: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut history = self.0.db.lock();
        if history.is_none() {
            let folder = self.0.home.join(".local/state/storybench-next");
            private_dir(&folder)?;
            require(
                folder.symlink_metadata()?.is_dir(),
                "Invalid chat directory",
            )?;
            let file = folder.join("chats.sqlite");
            match file.symlink_metadata() {
                Ok(meta) => require(
                    meta.is_file() && storybench_core::link_count(&file)? == 1,
                    "Invalid chat history",
                )?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
            let mut db = Connection::open(file)?;
            db.execute_batch(include_str!("history.sql"))?;
            self.open_costs(&mut db)?;
            *history = Some(db)
        }
        op(history.as_mut().unwrap())
    }
    pub fn purge_projects(&self, ids: &[String]) -> Result<()> {
        self.history(|db| {
            db.execute("DELETE FROM chats WHERE library=? AND project <> 'library' AND project IN (SELECT value FROM json_each(?))", params![self.0.root, json!(ids).to_string()])?;
            Ok(())
        })
    }
    pub(super) fn permissions(&self, db: &Connection) -> Result<String> {
        Ok(db
            .query_row(
                "SELECT tool_permissions FROM chat_preferences WHERE library=?",
                [&self.0.root],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or_else(|| "allow".to_owned()))
    }
    pub(super) fn find(&self, db: &Connection, project: &str, id: &str) -> Result<Value> {
        let row = one(
            db,
            "SELECT * FROM chats WHERE library=? AND project=? AND id=?",
            params![self.0.root, project, id],
        )?;
        check(!row.is_null(), "Chat not found for this production.", 404)?;
        Ok(row)
    }
    fn publishing_queue(&self, db: &Connection, project: &str) -> Result<Vec<Value>> {
        let mut ids = vec![];
        for row in rows(
            db,
            "SELECT f.surface FROM followups f JOIN chats c ON c.id=f.chat WHERE c.library=? AND c.project=? ORDER BY f.rowid",
            params![self.0.root, project],
        )? {
            let view = parsed(&row["surface"])?;
            if view["publishing"].yes() {
                for id in view["files"].rows() {
                    unique(&mut ids, id.clone())
                }
            }
        }
        Ok(ids)
    }
    pub(super) fn check_publishing(
        &self,
        db: &Connection,
        project: &str,
        view: &Value,
        running: Option<&Run>,
    ) -> Result<()> {
        if !view["publishing"].yes() {
            return Ok(());
        }
        let pending = self.publishing_queue(db, project)?;
        let overlap = view["files"].rows().iter().any(|id| {
            pending.contains(id) || running.is_some_and(|r| r.publishing.rows().contains(id))
        });
        check(
            !overlap,
            "Publish info is already in progress or queued for this release. Open the chat in History to resume or remove a queued request.",
            409,
        )
    }

    pub(super) fn production_usage(&self, project: &str) -> Result<Value> {
        self.history(|db| {
            let active = self.active(project);
            let mut turns = rows(
                db,
                "SELECT t.id,t.chat,c.provider,t.model,t.effort,t.error IS NOT NULL AS failed,
                u.revision,u.started,u.usage,w.workers,p.preset,a.totals AS accepted
                FROM turns t JOIN chats c ON c.id=t.chat
                LEFT JOIN turn_usage u ON u.turn=t.id LEFT JOIN work_reports w ON w.turn=t.id
                LEFT JOIN turn_presets p ON p.turn=t.id LEFT JOIN accepted_cuts a ON a.turn=t.id
                WHERE c.library=? AND c.project=? AND t.id IS NOT ? ORDER BY t.rowid",
                params![self.0.root, project, active.as_ref().map(|r| &r.id)],
            )?;
            let mut lead = vec![];
            let mut workers = vec![];
            for row in &mut turns {
                let jobs = parsed(&row["workers"])?;
                let counts = parsed(&row["usage"])?;
                if row["provider"] != "external" {
                    lead.push(counts.clone())
                }
                workers.extend(worker_usage(&jobs));
                let accepted = parsed(&row["accepted"])?;
                row.drop_key("accepted");
                row.set("acceptedCutTotals", accepted);
                row["usage"] = counts;
                row["workers"] = Value::Array(
                    jobs.rows()
                        .iter()
                        .map(|job| {
                            let mut data = job.only(&[
                                "iterationId",
                                "briefReused",
                                "scope",
                                "reuse",
                                "reviewFrames",
                                "workerId",
                                "role",
                                "provider",
                                "model",
                                "effort",
                                "status",
                            ]);
                            data["usage"] = job["usage"].clone();
                            data
                        })
                        .collect(),
                )
            }
            Ok(json!({"project":project,"totals":usage::summarize(&lead,&workers),"turns":turns}))
        })
    }

    pub(super) fn prior_direction(&self, project: &str, manifest: &Value) -> Result<Value> {
        self.history(|db| {
            let find = |token: &str, predicate: &dyn Fn(&Value) -> bool| -> Result<Value> {
                for row in rows(db, "SELECT w.workers FROM work_reports w JOIN turns t ON t.id=w.turn JOIN chats c ON c.id=t.chat WHERE c.library=? AND c.project=? AND instr(w.workers,?)>0 ORDER BY t.rowid DESC", params![self.0.root, project, token])? {
                    if let Some(job) = parsed(&row["workers"])?.rows().iter().find(|job| predicate(job)) {
                        return Ok(job.clone());
                    }
                }
                Ok(Value::Null)
            };
            let parent = find(manifest["sha256"].s(), &|job| job["role"] == "bulk" && job["status"] == "Completed" && job["render"] == manifest["settings"]["name"] && job["outputHash"] == manifest["sha256"])?;
            if !parent["designId"].yes() {
                return Ok(Value::Null);
            }
            let design = find(parent["designId"].s(), &|job| job["role"] == "design" && job["iterationId"] == parent["designId"] && job["status"] == "Completed")?;
            Ok(if design["report"].yes() { json!({"id":parent["designId"],"direction":design["report"]}) } else { Value::Null })
        })
    }
    pub(super) fn read(
        &self,
        project: &str,
        id: Option<&str>,
        since: Option<&str>,
    ) -> Result<Value> {
        self.history(|db| {
            let active = self.active(project);
            let threads = rows(db, "SELECT id,provider,model,effort,title,updated FROM chats WHERE library=? AND project=? ORDER BY updated DESC", params![self.0.root, project])?;
            let mut current = id.or_else(|| active.as_ref().map(|r| r.chat.as_str()));
            if current.is_none()
                && let Some(first) = threads.first()
            {
                let recent = first["id"].s();
                if first["provider"] == "external" || saved_route(db, recent)?.yes() {
                    current = Some(recent)
                }
            }
            if let Some(selected) = current.filter(|s| !s.is_empty()) {
                self.find(db, project, selected)?;
            }
            let mut queue = vec![];
            if let Some(selected) = current.filter(|s| !s.is_empty()) {
                queue = rows(db, "SELECT id,text,context,issue,surface FROM followups WHERE chat=? ORDER BY rowid", [selected])?;
                for item in &mut queue {
                    let view = parsed(&item["surface"])?;
                    item.drop_key("surface");
                    if view["publishing"].yes() {
                        item["publishing"] = view["files"].clone()
                    }
                }
            }
            let mut result = json!({"threads":threads,"queue":queue,"publishingQueue":self.publishing_queue(db,project)?,"toolPermissions":self.permissions(db)?});
            if let Some(front) = queue.first() {
                result["queueIssue"] = front["issue"].clone()
            }
            result.set("current", json!(current));
            let state = active.as_ref().map(|r| r.live.lock());
            if let (Some(run), Some(state)) = (&active, state.as_ref()) {
                result["live"] = run.view(state);
            }
            let Some(current) = current.filter(|s| !s.is_empty()) else { return Ok(result) };
            if active.is_none() && !queue.is_empty() {
                let last = one(db, "SELECT reply,error FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1", [current])?;
                result["question"] = json!(!last["error"].yes() && questions::is_question(last["reply"].s()))
            }
            result.set("override", saved_route(db, current)?["override"].clone());
            let last = last_id(db, current)?.unwrap_or_default();
            let cut = one(db, "SELECT turn,totals FROM accepted_cuts WHERE chat=?", [current])?;
            result.set("acceptedCut", parsed(&cut["totals"])?);
            let base = format!("{current}/{last}/{}/", cut["turn"].s());
            let key = format!("{base}{}/{}", result["live"]["id"].s(), state.as_ref().map(|s| s.version.to_string()).unwrap_or_default());
            result["key"] = json!(key);
            if since == Some(key.as_str()) {
                return Ok(result);
            }
            let delta = since.is_some_and(|s| s.starts_with(&base));
            let external = threads.iter().any(|t| t["id"] == current && t["provider"] == "external");
            let mut turns = if delta {
                let sql = format!("SELECT id,reply,error,workers,questions,usage,arcRound,compaction,steers {TURN_ROWS} AND id=?");
                rows(db, &sql, params![current, last])?
            } else {
                let mut page = messages(db, current, None, external)?;
                result["older"] = page["older"].clone();
                page["turns"].as_array_mut().map(std::mem::take).unwrap_or_default()
            };
            let mut live_turn = false;
            if let Some(row) = turns.last_mut() {
                if let (Some(run), Some(state)) = (&active, state.as_ref())
                    && run.chat == current
                    && row["id"] == run.id
                {
                    live_turn = true;
                    row.set("arcRound", state.revised_arcs.clone());
                    row["questions"] = json!(state.questions);
                    row["workers"] = state.reports();
                    row["reply"] = json!(state.reply);
                    row["error"] = Value::Null;
                    for k in ["usage", "steers", "compaction"] {
                        row.drop_key(k)
                    }
                    row.set("usage", state.usage.clone());
                    if !state.steers.is_empty() {
                        row["steers"] = state.visible_steers()
                    }
                    row.set("compaction", state.compaction.clone());
                } else if delta {
                    reports(row)?
                }
                if delta || live_turn {
                    turn_totals(row, external)
                }
            }
            result["usageTotals"] = chat_totals(db, current, if live_turn { turns.last() } else { None }, external)?;
            if delta {
                result.set("delta", turns.pop().unwrap_or_default())
            } else {
                result["turns"] = Value::Array(turns)
            }
            Ok(result)
        })
    }

    /// Commit the turn and any undelivered steers atomically. The transition
    /// keeps the production occupied while the next selection is refreshed.
    pub(super) fn complete(
        &self,
        run: &Arc<Run>,
        failure: Option<&str>,
        follow: bool,
    ) -> Result<Option<(Arc<Run>, Value)>> {
        let result = self.history(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut state = run.live.lock();
            if state.has_inbox() {
                for entry in state.steers.iter().filter(|v| !v.has("at")) {
                    enqueue(
                        &tx,
                        &run.chat,
                        entry["text"].s(),
                        entry["context"].s(),
                        &entry["surface"],
                    )?;
                }
                state.steers.retain(|v| v.has("at"));
                save_steers(&tx, run, &state)?;
            }
            if !state.questions.is_empty() {
                tx.execute(
                    "INSERT INTO exchanges(turn,questions) VALUES(?,?)",
                    params![run.id, json!(state.questions).to_string()],
                )?;
            }
            if state.revised_arcs.yes() {
                tx.execute(
                    "INSERT INTO turn_arcs(turn,arcRound) VALUES(?,?)",
                    params![run.id, state.revised_arcs.s()],
                )?;
            }
            if !state.workers.is_empty() {
                tx.execute(
                    "INSERT INTO work_reports(turn,workers) VALUES(?,?)",
                    params![run.id, state.reports().to_string()],
                )?;
            }
            if !run.preset.is_empty() {
                tx.execute(
                    "INSERT INTO turn_presets(turn,preset) VALUES(?,?)",
                    params![run.id, run.preset],
                )?;
            }
            tx.execute(
                "INSERT INTO turn_usage(turn,usage,revision,started) VALUES(?,?,?,?)",
                params![
                    run.id,
                    state.usage.yes().then(|| state.usage.to_string()),
                    run.revision.as_i64(),
                    run.started
                ],
            )?;
            tx.execute(
                "UPDATE turns SET reply=?,error=? WHERE id=?",
                params![state.reply, failure, run.id],
            )?;
            if state.compaction.yes() {
                tx.execute(
                    "INSERT INTO turn_compactions(turn,compaction) VALUES(?,?)",
                    params![run.id, state.compaction.to_string()],
                )?;
            }
            let compacted = state.compaction["status"] == "done";
            if (state.invoked || compacted) && matches!(run.provider.as_str(), "codex" | "claude") {
                let known = one(
                    &tx,
                    "SELECT tokens FROM chat_context WHERE chat=?",
                    [&run.chat],
                )?;
                let tokens = state.context.or_else(|| {
                    if compacted {
                        state.compaction["after"].as_u64()
                    } else {
                        known["tokens"].as_u64()
                    }
                });
                tx.execute(
                    "INSERT OR REPLACE INTO chat_context(chat,tokens,idle) VALUES(?,?,?)",
                    params![run.chat, tokens.map(|n| n as i64), ms()],
                )?;
            }
            tx.commit()?;
            if follow && !self.closing() {
                let queued = first(db, &run.chat)?;
                if queued.yes() {
                    return Ok(Some((Arc::new(run.transition(&state)), queued)));
                }
            }
            Ok(None)
        });
        let mut active = self.0.active.lock();
        if let Some(index) = active.iter().position(|v| Arc::ptr_eq(v, run)) {
            if let Ok(Some((transition, _))) = &result {
                active[index] = transition.clone()
            } else {
                active.remove(index);
            }
        }
        drop(active);
        self.close_if_idle();
        result
    }
}
