use super::*;
use history::{chat_totals, enqueue, first, last_id, messages, one, save_steers, saved_route};
use providers::Steer;
use questions::{Pending, is_question};
use rusqlite::TransactionBehavior;

pub(crate) struct Run {
    pub id: String,
    pub chat: String,
    pub project: String,
    pub cwd: PathBuf,
    pub provider: String,
    pub model: String,
    pub external: String,
    pub token: String,
    pub preset: String,
    pub allow_tools: bool,
    pub allow_over_quota: bool,
    pub review: Value,
    pub feedback: Value,
    pub mode: String,
    pub surface: Value,
    pub revision: Value,
    pub publishing: Value,
    pub canva: Value,
    pub started: i64,
    pub cancel: CancellationToken,
    pub wake: Notify,
    pub live: Mutex<Live>,
}

#[derive(Default)]
pub(crate) struct Live {
    pub version: u64,
    pub status: String,
    pub reply: String,
    pub questions: Vec<Value>,
    pub pending: VecDeque<Pending>,
    pub steers: Vec<Value>,
    pub channel: Option<mpsc::UnboundedSender<Steer>>,
    pub workers: Vec<Arc<Job>>,
    pub waiting: Option<Vec<Arc<Job>>>,
    pub revised_arcs: Value,
    pub invoked: bool,
    pub tool_reads: Option<CancellationToken>,
    pub observed: bool,
    pub usage: Value,
    pub snapshots: Vec<Value>,
    pub session: String,
    pub context: Option<u64>,
    pub compaction: Value,
    pub ending: bool,
    pub settled: bool,
}

impl Live {
    pub fn reports(&self) -> Value {
        Value::Array(self.workers.iter().map(|j| j.info()).collect())
    }
    pub fn visible_steers(&self) -> Value {
        Value::Array(
            self.steers
                .iter()
                .map(|s| s.only(&["id", "text", "context", "at"]))
                .collect(),
        )
    }
    pub fn has_inbox(&self) -> bool {
        self.steers.iter().any(|entry| !entry.has("at"))
    }
    pub fn status(&mut self, text: &str) {
        self.status = head(text, 200);
        self.version += 1
    }
    pub fn arrived(&mut self, id: &str) -> bool {
        if let Some(entry) = self
            .steers
            .iter_mut()
            .find(|e| e["id"] == id && !e.has("at"))
        {
            entry["at"] = json!(len(&self.reply));
            self.version += 1;
            true
        } else {
            false
        }
    }
    pub fn end_pass(&mut self) {
        // Reject late requests from this pass while its workers finish.
        if let Some(token) = &self.tool_reads {
            token.cancel()
        }
        self.channel = None;
    }
}

impl Run {
    pub fn new(id: String, chat: String, project: &str, cwd: PathBuf, provider: &str) -> Self {
        Self {
            id,
            chat,
            project: project.into(),
            cwd,
            provider: provider.into(),
            model: String::new(),
            external: String::new(),
            token: String::new(),
            preset: String::new(),
            allow_tools: false,
            allow_over_quota: false,
            review: Value::Null,
            feedback: Value::Null,
            mode: String::new(),
            surface: Value::Null,
            revision: Value::Null,
            publishing: Value::Null,
            canva: Value::Null,
            started: ms(),
            cancel: CancellationToken::new(),
            wake: Notify::new(),
            live: Mutex::new(Live {
                status: "Thinking".into(),
                ..Default::default()
            }),
        }
    }
    pub fn transition(&self, state: &Live) -> Self {
        let mut next = Run::new(
            self.id.clone(),
            self.chat.clone(),
            &self.project,
            self.cwd.clone(),
            &self.provider,
        );
        next.started = self.started;
        next.surface = self.surface.clone();
        let data = next.live.get_mut();
        data.status = "Preparing follow-up".into();
        data.version = state.version + 1;
        data.ending = true;
        data.settled = true;
        data.reply = state.reply.clone();
        data.workers = state.workers.clone();
        data.questions = state.questions.clone();
        data.usage = state.usage.clone();
        data.compaction = state.compaction.clone();
        data.steers = state.steers.clone();
        next
    }
    pub fn steerable(&self, state: &Live) -> bool {
        self.external.is_empty() && !state.ending && !state.settled && !self.cancel.is_cancelled()
    }
    pub fn view(&self, state: &Live) -> Value {
        let mut live = json!({"chat":self.chat,"id":self.id,"status":state.status,"started":self.started,"version":state.version});
        live.set("arcRound", state.revised_arcs.clone());
        live.set("publishing", self.publishing.clone());
        if self.steerable(state) {
            live["steerable"] = json!(true)
        }
        if state.compaction["status"] == "running" {
            live["compacting"] = json!(true)
        }
        if let Some(first) = state.pending.front() {
            live[if first.is_question() {
                "question"
            } else {
                "approval"
            }] = first.item.clone()
        }
        live
    }
    pub fn stop(&self) {
        self.cancel.cancel();
        let mut state = self.live.lock();
        while let Some(pending) = state.pending.pop_front() {
            pending.resolve(&mut state, Value::Null)
        }
        self.wake.notify_waiters();
    }
}

impl Chat {
    pub fn close(&self) {
        if self.closing() {
            return;
        }
        self.0.closing.cancel();
        self.0.learning.cancel();
        let runs = self.0.active.lock().clone();
        for run in runs {
            run.stop()
        }
        self.close_if_idle();
    }
    pub(super) fn close_if_idle(&self) {
        if self.closing() && self.0.active.lock().is_empty() {
            self.stop_costs();
            self.0.db.lock().take();
        }
    }
    pub fn activity(&self) -> Value {
        let active = self.0.active.lock().clone();
        let (mut running, mut questions, mut approvals) = (vec![], vec![], vec![]);
        for run in &active {
            running.push(&run.project);
            if let Some(first) = run.live.lock().pending.front() {
                approvals.push(&run.project);
                if first.is_question() {
                    questions.push(&run.project)
                }
            }
        }
        json!({"running":running,"questions":questions,"approvals":approvals})
    }
    pub fn using_arc(&self, project: &str, format: &str) -> bool {
        self.active(project).is_some_and(|run| {
            run.live
                .lock()
                .workers
                .iter()
                .any(|job| job.using_arc(if format.is_empty() { "long" } else { format }))
        })
    }
    pub async fn refresh_plugins(&self) -> Value {
        self.setup("refresh-plugins", json!({}))
            .await
            .unwrap_or_else(|e| json!([e.to_string()]))
    }
    pub fn invalidate_opencode_models(&self) {
        self.0.clients.invalidate_opencode_models();
    }

    pub async fn opencode_keys(&self, data: Value) -> Result<Value> {
        let chat = self.clone();
        tokio::task::spawn_blocking(move || {
            let changed = data.get("provider").is_some();
            let result = crate::vault::action(&chat.0.home, data)?;
            // Invalidate even if the initiating browser tab closed during save.
            if changed {
                chat.invalidate_opencode_models();
            }
            Ok(result)
        })
        .await?
    }

    pub async fn setup(&self, op: &str, data: Value) -> Result<Value> {
        if op == "quota" {
            let refresh = data["refresh"] == true;
            let tasks = self
                .available()
                .into_iter()
                .filter(|c| matches!(c["id"].s(), "codex" | "claude"))
                .map(|c| async move {
                    let windows = self.0.clients.quota(&c, refresh).await;
                    json!({"name":c["name"],"installed":c["executable"].yes(),"windows":windows})
                });
            return Ok(
                json!({"threshold":90,"providers":futures_util::future::join_all(tasks).await}),
            );
        }
        if op == "delegation" {
            return self.delegation(&data).await;
        }
        let changes = data["action"] != "status";
        let failure = "Finish active work before changing plugins.";
        check(
            !self.changing() && (!changes || (!self.busy() && !self.0.learning.busy(None))),
            failure,
            409,
        )?;
        struct Guard<'a>(&'a AtomicBool);
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release)
            }
        }
        let _hold = if changes {
            check(
                !self.0.plugin_change.swap(true, Ordering::AcqRel),
                failure,
                409,
            )?;
            Some(Guard(&self.0.plugin_change))
        } else {
            None
        };
        let key = if op == "refresh-plugins" {
            op
        } else {
            "plugin-setup"
        };
        self.0
            .host
            .call(key, json!({"clients":self.available(),"data":data}))
            .await
    }
}

struct Start {
    run: Arc<Run>,
    input: Value,
}
struct View {
    production: Value,
    cwd: PathBuf,
    admin: bool,
    handoff: context::Handoff,
    instructions: String,
}

fn valid_message(data: &Value) -> bool {
    let text = data["text"].s().trim_matches(js_whitespace);
    !text.is_empty() && len(text) <= 24000
}
fn validate_send(data: &Value) -> Result<()> {
    require(
        data["action"] == "send"
            && data.fields(&[
                "action",
                "id",
                "last",
                "override",
                "allowOverQuota",
                "expected",
                "text",
                "surface",
            ])
            && ["id", "last"]
                .iter()
                .all(|k| !data.has(k) || uuid_ok(data[*k].s()))
            && (!data.has("allowOverQuota") || data["allowOverQuota"] == true)
            && (!data.has("expected") || digest_ok(&data["expected"]))
            && valid_message(data),
        "Check the agent and message. Use Chat settings or Edit presets for models and effort.",
    )?;
    require(
        !data.has("override") || data.has("expected"),
        "Preview the Main chat selection before sending.",
    )
}
fn resume_request(id: &str, queued: &Value, settings: &Value) -> Result<Value> {
    let mut request = json!({"action":"send","id":id,"text":queued["text"],"surface":history::parsed(&queued["surface"])?});
    request.merge(settings.only(&["last", "expected", "override", "allowOverQuota"]));
    Ok(request)
}
impl Chat {
    fn client(&self, provider: &str) -> Result<Value> {
        self.available()
            .into_iter()
            .find(|c| c["id"] == provider && c["executable"].yes())
            .ok_or_else(|| {
                error(
                    400,
                    "CLI not found. Check the installation and reopen chat.",
                )
            })
    }
    async fn catalog(&self, data: &Value) -> Result<Value> {
        let refresh = data["refresh"] == true;
        if data["discoverLead"] != true {
            require(
                !data.has("override"),
                "Preview the Main chat selection before sending.",
            )?;
            let client = self.client(data["provider"].s())?;
            return self.0.clients.inspect(&client, refresh).await;
        }
        let selection = self.selected_lead(refresh, data.get("override")).await?;
        let mut result =
            selection["info"].only(&["id", "executable", "version", "stamp", "update", "models"]);
        result["name"] = selection["client"]["name"].clone();
        result.merge(selection.only(&["choice", "state", "selection", "overQuota"]));
        result.merge(selection["preview"].clone());
        Ok(result)
    }
    async fn update_client(&self, data: &Value) -> Result<Value> {
        let provider = data["provider"].s();
        let client = self.client(provider)?;
        let worker_active = self
            .0
            .jobs
            .lock()
            .values()
            .any(|j| !j.finished() && j.info()["provider"] == provider);
        check(
            data["confirm"] == true
                && !self.changing()
                && !self.0.learning.busy(Some(provider))
                && !worker_active
                && !self.0.active.lock().iter().any(|r| r.provider == provider),
            "Finish active chats for this client before updating.",
            409,
        )?;
        self.0.clients.update(&client, &data["stamp"]).await
    }
    async fn view(&self, project: &str, surface: &Value) -> Result<View> {
        let library = project == "library";
        let production = if library {
            json!({"id":project,"name":"Library"})
        } else {
            self.0.store.get(project)?
        };
        require(!self.closing(), "Storybench is shutting down.")?;
        check(
            !production["retired"].yes(),
            "Restore the project before starting a chat.",
            409,
        )?;
        let admin = library || production["projectOnly"].yes();
        let cwd = if library {
            self.0.store.root.clone()
        } else {
            checked_path(&self.0.store.root, production["folder"].s())?
        };
        let handoff = self.handoff(&production, &cwd, surface, admin).await?;
        let mut instructions = handoff.brief.clone();
        if !admin {
            instructions.push_str(&context::routing_prompt(
                &self.summary()?,
                surface["mode"].s(),
            ))
        }
        Ok(View {
            production,
            cwd,
            admin,
            handoff,
            instructions,
        })
    }
    pub async fn action(&self, project: &str, mut data: Value) -> Result<Value> {
        normalize_integers(&mut data);
        require(!project.is_empty(), "Choose a production.")?;
        let op = data["action"].s();
        let id = data["id"].s();
        match op {
            "catalog" => return self.catalog(&data).await,
            "update-client" => return self.update_client(&data).await,
            "usage-report" => return self.production_usage(project),
            "read" => {
                // New chat sends an explicit null. Only an omitted ID resumes a thread.
                let selected = data.get("id").map(Json::s);
                let mut out = self.read(project, selected, data["since"].as_str())?;
                if data.get("id").is_some_and(Value::is_null) {
                    out["current"] = Value::Null;
                }
                out["providers"] = json!(self.available());
                out["presetState"] = self.preset_state();
                return Ok(out);
            }
            "set-permissions" => {
                let permissions = data["toolPermissions"].s();
                require(
                    data.fields(&["action", "toolPermissions"])
                        && matches!(permissions, "allow" | "ask"),
                    "Choose Allow or Ask for tool permissions.",
                )?;
                if project != "library" {
                    self.0.store.get(project)?;
                }
                require(!self.closing(), "Storybench is shutting down.")?;
                return self.history(|db| {
                    db.execute("INSERT INTO chat_preferences(library,tool_permissions) VALUES(?,?) ON CONFLICT(library) DO UPDATE SET tool_permissions=excluded.tool_permissions", params![self.0.root, permissions])?;
                    Ok(json!({"toolPermissions":permissions}))
                });
            }
            "mark-cut" | "clear-cut" => {
                return self.history(|db| {
                    let chat = self.find(db, project, id)?;
                    let last = last_id(db, id)?;
                    check(
                        self.active(project).is_none()
                            && last.is_some()
                            && last.as_deref() == data["last"].as_str(),
                        "Wait for the latest turn and refresh chat usage.",
                        409,
                    )?;
                    if op == "clear-cut" {
                        db.execute("DELETE FROM accepted_cuts WHERE chat=?", [id])?;
                    } else {
                        let totals = chat_totals(db, id, None, chat["provider"] == "external")?;
                        db.execute(
                            "INSERT OR REPLACE INTO accepted_cuts(chat,turn,totals) VALUES(?,?,?)",
                            params![id, last, totals.to_string()],
                        )?;
                    }
                    Ok(json!({"ok":true}))
                });
            }
            "older" => {
                return self.history(|db| {
                    let chat = self.find(db, project, id)?;
                    messages(
                        db,
                        id,
                        data["before"].as_str(),
                        chat["provider"] == "external",
                    )
                });
            }
            "delete" | "dequeue" => {
                self.history(|db| {
                    self.find(db, project, id)?;
                    if op == "delete" {
                        check(
                            !self.active(project).is_some_and(|r| r.chat == id),
                            "Stop the agent before deleting this chat.",
                            409,
                        )?;
                        db.execute("DELETE FROM chats WHERE id=?", [id])?;
                    } else {
                        check(
                            data["queueId"].is_string()
                                && db.execute(
                                    "DELETE FROM followups WHERE chat=? AND id=?",
                                    params![id, data["queueId"].s()],
                                )? > 0,
                            "This follow-up already started or was removed.",
                            409,
                        )?;
                    }
                    Ok(())
                })?;
                return self.read(project, (op == "dequeue").then_some(id), None);
            }
            "stop" | "approve" | "answer" | "cancel-worker" | "keep-waiting" => {
                let run = self
                    .active(project)
                    .filter(|r| data["turn"] == r.id)
                    .ok_or_else(|| {
                        error(
                            409,
                            if op == "answer" {
                                "This question has expired."
                            } else {
                                "This turn has ended."
                            },
                        )
                    })?;
                match op {
                    "stop" => {
                        run.live.lock().status("Stopping…");
                        run.stop()
                    }
                    "cancel-worker" | "keep-waiting" => {
                        let job = self.worker_for_turn(&run, data["workerId"].s())?;
                        if op == "cancel-worker" {
                            job.stop()
                        } else if job.info()["quiet"].yes() {
                            job.activity()
                        }
                    }
                    _ => run.answer(&data)?,
                }
                return Ok(json!({"ok":true}));
            }
            _ => {}
        }
        let queued = if op == "resume-queue" {
            let queued = self.history(|db| {
                self.find(db, project, id)?;
                first(db, id)
            })?;
            require(queued.yes(), "There are no queued messages.")?;
            require(
                data.fields(&[
                    "action",
                    "id",
                    "last",
                    "expected",
                    "override",
                    "allowOverQuota",
                ]),
                "Use Chat settings or Edit presets to choose models.",
            )?;
            Some(queued)
        } else {
            None
        };
        let input = if let Some(row) = &queued {
            resume_request(id, row, &data)?
        } else {
            data
        };
        let view = self.view(project, &input["surface"]).await?;
        if queued.is_none() && matches!(input["action"].s(), "send" | "queue") {
            self.history(|db| {
                self.check_publishing(
                    db,
                    project,
                    &input["surface"],
                    self.active(project).as_deref(),
                )
            })?;
        }
        match input["action"].s() {
            "brief" => Ok(json!({"brief":view.instructions})),
            "queue" => self.queue(project, &input, &view),
            "steer" => self.steer(project, &input, &view),
            _ => {
                let start = self
                    .begin(project, input, view, queued.as_ref(), None)
                    .await?;
                let initial = self.read(project, Some(&start.run.chat), None);
                let service = self.clone();
                tokio::spawn(async move { service.execute(start).await });
                initial
            }
        }
    }

    fn queue(&self, project: &str, data: &Value, view: &View) -> Result<Value> {
        require(
            data.fields(&["action", "id", "text", "surface"]),
            "Queued messages use the active chat selection. Choose models in Chat settings or Edit presets.",
        )?;
        let id = data["id"].s();
        self.history(|db| {
            let chat = self.find(db, project, id)?;
            require(
                chat["provider"] != "external" && chat["folder"] == history_path(&view.cwd),
                "Choose a sidebar chat to queue a message.",
            )?;
            let run = self.active(project);
            require(
                run.as_ref().is_none_or(|r| r.chat == id),
                "Another chat is active.",
            )?;
            require(valid_message(data), "Enter up to 24,000 characters.")?;
            require(
                db.query_row("SELECT COUNT(*) FROM followups WHERE chat=?", [id], |r| {
                    r.get::<_, i64>(0)
                })? < 12,
                "Queue full. Remove a message or wait for a turn to finish.",
            )?;
            self.check_publishing(db, project, &data["surface"], run.as_deref())?;
            enqueue(
                db,
                id,
                data["text"].s().trim_matches(js_whitespace),
                &view.handoff.label,
                &data["surface"],
            )
        })?;
        self.read(project, Some(id), None)
    }

    fn steer(&self, project: &str, data: &Value, view: &View) -> Result<Value> {
        let id = data["id"].s();
        let surface = &data["surface"];
        let text = data["text"].s().trim_matches(js_whitespace);
        require(
            data.fields(&["action", "id", "turn", "text", "surface"])
                && uuid_ok(id)
                && uuid_ok(data["turn"].s())
                && valid_message(data),
            "Enter up to 24,000 characters.",
        )?;
        self.history(|db| {
            let run = self.active(project).filter(|r| data["turn"] == r.id && r.chat == id && r.external.is_empty() && !r.cancel.is_cancelled()).ok_or_else(|| error(409, "The agent just finished. Send again to start the next turn."))?;
            let mut state = run.live.lock();
            check(state.steers.len() < 40, "This turn has many new messages. Queue this one instead.", 409)?;
            if !run.steerable(&state) || surface["publishing"] == true || !context::same_scope(surface, &run.surface) {
                self.check_publishing(db, project, surface, Some(&run))?;
                return enqueue(db, id, text, &view.handoff.label, surface);
            }
            let mut prompt = String::from("The creator sent this message while you are working. Follow it now. It takes priority over the earlier request where they conflict. Keep finished work that still applies and continue the rest.\n");
            if surface != &run.surface {
                prompt.push_str("\nThe creator is now looking at a different view:\n");
                prompt.push_str(&view.handoff.brief);
                if view.handoff.review.yes() && view.handoff.review != run.review {
                    prompt.push_str("\nsurface_frame still shows the selection from the start of this turn. Use another tool for this one.")
                }
                prompt.push('\n')
            }
            prompt.push_str("\nCreator request:\n");
            prompt.push_str(text);
            let entry = json!({"id":uuid(),"text":text,"context":view.handoff.label,"surface":surface,"prompt":prompt});
            state.steers.push(entry.clone());
            state.version += 1;
            save_steers(db, &run, &state)?;
            if let Some(send) = &state.channel {
                let _ = send.send(Steer::from_entry(&entry));
            }
            run.wake.notify_waiters();
            Ok(())
        })?;
        self.read(project, Some(id), None)
    }
}

impl Chat {
    async fn begin(
        &self,
        project: &str,
        data: Value,
        view: View,
        queued: Option<&Value>,
        transition: Option<&Arc<Run>>,
    ) -> Result<Start> {
        validate_send(&data)?;
        let text = data["text"].s().trim_matches(js_whitespace);
        let selection = self
            .selected_lead(data.has("override"), data.get("override"))
            .await?;
        if project != "library" {
            check(
                !self.0.store.get(project)?["retired"].yes(),
                "Restore the project before starting a chat.",
                409,
            )?
        }
        let lead = &selection["lead"];
        let client = &selection["client"];
        let provider = lead["provider"].s();
        let effort = lead["effort"].s();
        let model = if provider == "opencode" {
            selection["preview"]["model"].s()
        } else {
            lead["model"].s()
        };
        check(
            !data.has("expected") || data["expected"] == selection["selection"],
            "The preset or client changed. Check the new selection and send again.",
            409,
        )?;
        let over_quota = selection["overQuota"] == true;
        let allow_over_quota = over_quota && data["allowOverQuota"] == true && data.has("expected");
        let label = [client["name"].s(), selection["preview"]["model"].s()]
            .into_iter()
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        check(
            !over_quota || allow_over_quota,
            format!(
                "Every eligible choice has reached the 90% usage cutoff. Continue with {label}?"
            ),
            429,
        )?;
        let surface = &data["surface"];
        let chat_id = data["id"].as_str().map(str::to_string).unwrap_or_else(uuid);
        let turn = uuid();
        let port = self.port();
        let canva = if port != 0 && !view.admin && !context::proposing(surface) {
            self.0
                .host
                .call("canva-for-turn", json!({"projectId":project,"turn":turn}))
                .await
                .unwrap_or_default()
        } else {
            Value::Null
        };
        let View {
            production,
            cwd,
            admin,
            handoff,
            instructions,
        } = view;
        let mut next = Run::new(turn, chat_id, project, cwd, provider);
        next.allow_over_quota = allow_over_quota;
        next.preset = lead["preset"].s().into();
        next.token = uuid();
        next.review = handoff.review;
        next.canva = canva;
        if next.review.yes()
            && surface.has("noteId")
            && let Some(note) = production["notes"]
                .rows()
                .iter()
                .find(|n| n["id"] == surface["noteId"] && n["fileId"] == next.review["fileId"])
        {
            next.feedback = note["text"].clone()
        }
        next.mode = surface["mode"].s().into();
        next.surface = surface.clone();
        if surface["publishing"] == true {
            next.publishing = surface["files"].clone()
        }
        next.model = model.into();
        next.revision = production["revision"].clone();
        let mut mcp = mcp_config(&self.0.store.root, project, &next.review);
        if port != 0 || admin {
            let env = &mut mcp["env"];
            if port != 0 {
                env["STORYBENCH_PORT"] = json!(port.to_string())
            }
            env["STORYBENCH_TURN"] = json!(next.token);
            if next.canva.yes() {
                env["STORYBENCH_CANVA"] = json!("1")
            }
            env["STORYBENCH_CHAT_MODE"] = json!(next.mode);
            if surface["storyFormat"] == "short" {
                env["STORYBENCH_STORY_FORMAT"] = json!("short")
            }
            env["STORYBENCH_CHAT_PAGE"] = if context::proposing(surface) {
                json!("arcs")
            } else {
                surface["page"].clone()
            };
            if next.mode == "video" {
                env["STORYBENCH_ITERATION"] = json!("1")
            }
        }
        let mut prompt = format!(
            "{}\n{}\n{}",
            instructions,
            prompts::SIDEBAR,
            context::thumbnail_instructions(next.canva.yes(), next.publishing.yes())
        );
        if port != 0 && !admin {
            prompt.push('\n');
            prompt.push_str(prompts::OBSERVATIONS)
        }
        if next.review.yes() {
            prompt.push_str("\nCall surface_frame for a PNG of this exact selection if useful.")
        }
        prompt.push_str("\n\nCreator request:\n");
        prompt.push_str(text);
        let input = json!({"executable":client["executable"],"cwd":next.cwd,"model":model,"effort":effort,"automatic":lead["automatic"],"prompt":prompt,"mcp":mcp});
        let connection = next.canva.clone();
        let turn_id = next.id.clone();
        let created = self.history(|db| {
            let mut active = self.0.active.lock();
            let index = active.iter().position(|v| v.project == project);
            let current = index.map(|i| &active[i]);
            check(!self.changing(), "Finish plugin setup first.", 409)?;
            check(!self.0.clients.busy(Some(provider)), "The CLI is updating. Wait until it finishes.", 409)?;
            let available = match (current, transition) {
                (None, None) => true,
                (Some(a), Some(b)) => Arc::ptr_eq(a, b) && !b.cancel.is_cancelled(),
                _ => false,
            };
            check(!self.closing() && available, "An agent is already running here.", 409)?;
            let now = ms();
            let folder = history_path(&next.cwd);
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !data.has("id") {
                let title = head(&text.split_whitespace().collect::<Vec<_>>().join(" "), 80);
                tx.execute("INSERT INTO chats(id,library,project,folder,provider,model,title,updated) VALUES(?,?,?,?,?,?,?,?)", params![next.chat, self.0.root, project, folder, provider, model, title, now])?;
            }
            let chat = self.find(&tx, project, &next.chat)?;
            check(chat["folder"] == folder && chat["provider"] == provider, "This selection uses a different client or folder. Start a new chat.", 409)?;
            let last = last_id(&tx, &next.chat)?;
            if let Some(queued) = queued {
                check(first(&tx, &next.chat)?["id"] == queued["id"], "The next queued message changed.", 409)?;
                tx.execute("DELETE FROM followups WHERE chat=? AND id=?", params![next.chat, queued["id"].s()])?;
            }
            self.check_publishing(&tx, project, surface, current.map(AsRef::as_ref))?;
            check(last.as_deref() == data["last"].as_str(), "Chat changed. Reopen it before sending.", 409)?;
            tx.execute("INSERT INTO turns(id,chat,message,context,model,effort,error) VALUES(?,?,?,?,?,?,?)", params![next.id, next.chat, text, handoff.label, model, effort, "Interrupted. Check your CLI before retrying."])?;
            tx.execute("UPDATE chats SET updated=?,model=?,effort=? WHERE id=?", params![now, model, effort, next.chat])?;
            tx.execute("INSERT OR REPLACE INTO chat_routes(chat,selection) VALUES(?,?)", params![next.chat, selection["selection"].s()])?;
            if data["override"].yes() {
                tx.execute("INSERT OR REPLACE INTO chat_overrides(chat,choice) VALUES(?,?)", params![next.chat, selection["choice"].to_string()])?;
            } else {
                tx.execute("DELETE FROM chat_overrides WHERE chat=?", [&next.chat])?;
            }
            next.allow_tools = self.permissions(&tx)? == "allow";
            next.live.get_mut().session = chat["session"].s().into();
            tx.commit()?;
            let next = Arc::new(next);
            if let Some(i) = index {
                active[i] = next.clone()
            } else {
                active.push(next.clone())
            }
            Ok(next)
        });
        if created.is_err() {
            self.end_canva(&turn_id, &connection).await
        }
        Ok(Start {
            run: created?,
            input,
        })
    }

    async fn end_canva(&self, turn: &str, connection: &Value) {
        if connection.yes() {
            let _ = self
                .0
                .host
                .call(
                    "canva-end-turn",
                    json!({"turn":turn,"connection":connection}),
                )
                .await;
        }
    }

    async fn compact_due(&self, run: &Arc<Run>, input: &Value) -> Result<()> {
        if run.live.lock().session.is_empty() {
            return Ok(());
        }
        let state = self.history(|db| {
            one(
                db,
                "SELECT tokens,idle FROM chat_context WHERE chat=?",
                [&run.chat],
            )
        })?;
        let Some(mut due) = usage::idle_compaction(&run.provider, &state, ms()) else {
            return Ok(());
        };
        {
            let mut state = run.live.lock();
            state.compaction = due.clone();
            state.compaction["status"] = json!("running");
            state.status("Compacting conversation")
        }
        let call = self.lead_call(
            run,
            &input.only(&["executable", "cwd"]),
            String::new(),
            true,
        );
        let signal = call.cancel.clone();
        let deadline = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(240)).await;
            signal.cancel();
        });
        let result = call.invoke().await;
        deadline.abort();
        let mut state = run.live.lock();
        if run.cancel.is_cancelled() {
            state.compaction = Value::Null;
            state.version += 1;
            return Err(anyhow!("Stopped"));
        }
        if let Ok(result) = result {
            due["status"] = json!("done");
            due.set("after", json!(usage::count(&result["after"])));
        } else {
            due["status"] = json!("failed")
        }
        state.compaction = due;
        state.status("Thinking");
        Ok(())
    }

    async fn passes(&self, run: &Arc<Run>, input: &Value) -> Result<()> {
        self.compact_due(run, input).await?;
        let mut prompt = input["prompt"].s().to_string();
        loop {
            let before = {
                let mut state = run.live.lock();
                state.snapshots.push(Value::Null);
                if state.snapshots.len() > 1 {
                    state.usage = usage::combine(&state.snapshots)
                }
                state.tool_reads = Some(run.cancel.child_token());
                state.invoked = true;
                state.reply.len()
            };
            let call = self.lead_call(run, input, prompt, false);
            let result = call.invoke().await;
            let (has_text, needs_reports) = {
                let mut state = run.live.lock();
                state.end_pass();
                result?;
                let reply = state
                    .reply
                    .get(before..)
                    .unwrap_or("")
                    .trim_matches(js_whitespace);
                let has_text = !reply.is_empty();
                let question = is_question(reply);
                let steered =
                    !state.session.is_empty() && state.has_inbox() && !run.cancel.is_cancelled();
                let needs_reports =
                    (!question || steered) && !run.cancel.is_cancelled() && state.needs_reports();
                if !steered && !needs_reports {
                    state.settled = true;
                    require(
                        has_text,
                        "The agent returned no text. Check its login and model in Terminal.",
                    )?;
                    break;
                }
                (has_text, needs_reports)
            };
            let mut parts = vec![];
            if needs_reports {
                parts.push(self.resume_workers(run).await?)
            }
            self.history(|db| {
                let mut state = run.live.lock();
                if has_text {
                    state.reply.push_str("\n\n")
                }
                let messages: Vec<_> = state
                    .steers
                    .iter()
                    .filter(|m| !m.has("at"))
                    .map(Steer::from_entry)
                    .collect();
                if !messages.is_empty() {
                    for message in messages {
                        state.arrived(&message.id);
                        parts.push(message.prompt)
                    }
                    state.status = "Thinking".into();
                    save_steers(db, run, &state)?;
                }
                Ok(())
            })?;
            prompt = parts.join("\n\n");
        }
        if run.canva.yes()
            && run.publishing.yes()
            && !run.cancel.is_cancelled()
            && !is_question(&run.live.lock().reply)
        {
            self.check_release(run)?
        }
        Ok(())
    }
    fn check_release(&self, run: &Run) -> Result<()> {
        let project = self.0.store.get(&run.project)?;
        let mut pending = vec![];
        for id in run.publishing.rows() {
            let release = project["files"]
                .rows()
                .iter()
                .find(|file| file["id"] == *id)
                .unwrap_or(&Value::Null);
            let mut missing = vec![];
            if !release["canvaUrl"].yes() {
                missing.push("editable Canva link")
            }
            if release["thumbnailIds"].rows().len() != 3 {
                missing.push("thumbnail previews")
            }
            if release["titles"].rows().len() != 3 {
                missing.push("title options")
            }
            if release["description"]
                .s()
                .trim_matches(js_whitespace)
                .is_empty()
            {
                missing.push("description")
            }
            if !missing.is_empty() {
                pending.push(format!(
                    "{} — missing {}",
                    release["name"].as_str().unwrap_or(id.s()),
                    missing.join(", ")
                ))
            }
        }
        if !pending.is_empty() {
            run.live.lock().reply.push_str(&format!(
                "\n\nStorybench checked the release. Still incomplete\n{}",
                pending.join("\n")
            ))
        }
        Ok(())
    }
    async fn execute(&self, mut start: Start) {
        loop {
            let Start { run, input } = start;
            let mut failure = self
                .passes(&run, &input)
                .await
                .err()
                .map(|e| head(&e.to_string(), 1500));
            let workers = {
                let mut state = run.live.lock();
                state.end_pass();
                state.settled = true;
                !state.workers.is_empty()
            };
            if workers {
                self.finish_workers(&run, failure.is_some() || run.cancel.is_cancelled())
                    .await
            }
            let follow = {
                let state = run.live.lock();
                if run.cancel.is_cancelled() {
                    failure = Some(
                        if len(&state.reply) > 512000 {
                            "Reply too long. Ask for a shorter answer."
                        } else {
                            "Stopped"
                        }
                        .into(),
                    )
                }
                failure.is_none()
                    && !is_question(&state.reply)
                    && !state.revised_arcs.yes()
                    && !state
                        .workers
                        .iter()
                        .any(|job| job.info()["scope"] == "arcs")
            };
            run.stop();
            self.end_canva(&run.id, &run.canva).await;
            let next = match self.complete(&run, failure.as_deref(), follow) {
                Ok(result) => result,
                Err(e) => {
                    eprintln!("Could not save chat: {e}");
                    return;
                }
            };
            if !self.closing()
                && failure.is_none()
                && !matches!(run.mode.as_str(), "library" | "project")
            {
                let chat = self.clone();
                let previous = run.clone();
                let client = json!({"id":run.provider,"executable":input["executable"]});
                tokio::spawn(async move {
                    let _ = chat.after_turn(&previous, &client).await;
                });
            }
            let Some((transition, queued)) = next else {
                return;
            };
            let resume = async {
                let mut route = self.history(|db| saved_route(db, &run.chat))?;
                check(
                    route.yes(),
                    "Check the selection before resuming the queue.",
                    409,
                )?;
                route["last"] = json!(run.id);
                let request = resume_request(&run.chat, &queued, &route)?;
                let view = self.view(&run.project, &request["surface"]).await?;
                self.begin(
                    &run.project,
                    request,
                    view,
                    Some(&queued),
                    Some(&transition),
                )
                .await
            };
            match resume.await {
                Ok(next) => start = next,
                Err(e) => {
                    if !self.closing() && !transition.cancel.is_cancelled() {
                        let _ = self.history(|db| {
                            db.execute(
                                "UPDATE followups SET issue=? WHERE chat=? AND id=?",
                                params![head(&e.to_string(), 512), run.chat, queued["id"].s()],
                            )?;
                            Ok(())
                        });
                    }
                    self.0
                        .active
                        .lock()
                        .retain(|r| !Arc::ptr_eq(r, &transition));
                    self.close_if_idle();
                    return;
                }
            }
        }
    }

    pub(super) fn start_external(
        &self,
        project: &str,
        cwd: &Path,
        session: &str,
        task: &str,
        revision: &Value,
    ) -> Result<Arc<Run>> {
        let mut run = Run::new(uuid(), uuid(), project, cwd.into(), "external");
        run.preset = self.preset_state()["preset"].s().into();
        run.external = session.into();
        run.revision = revision.clone();
        let run = Arc::new(run);
        self.history(|db| {
            let mut active = self.0.active.lock();
            if let Some(owner) = active.iter().find(|r| r.project == project) {
                check(owner.external == session && !owner.cancel.is_cancelled() && !owner.live.lock().ending, "This production already has a running agent.", 409)?;
                return Ok(owner.clone());
            }
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute("INSERT INTO chats(id,library,project,folder,provider,model,title,updated) VALUES(?,?,?,?,?,?,?,?)", params![run.chat, self.0.root, project, history_path(cwd), "external", "", format!("External · {}", head(task, 65)), ms()])?;
            tx.execute("INSERT INTO turns(id,chat,message,context,model,reply,error) VALUES(?,?,?,?,?,?,?)", params![run.id, run.chat, "Delegated work", "External MCP", "", "", "Interrupted. Check your CLI before retrying."])?;
            tx.commit()?;
            active.push(run.clone());
            Ok(run)
        })
    }

    pub(super) fn finish_external(&self, run: &Arc<Run>) {
        {
            let mut state = run.live.lock();
            if state.ending || !state.workers.iter().all(|job| job.finished()) {
                return;
            }
            state.ending = true;
            state.reply = "External request finished. Review each worker’s report above.".into();
        }
        let stopped = run.cancel.is_cancelled();
        self.cost_external(
            &run.project,
            &run.id,
            run.started,
            &run.preset,
            if stopped { "stopped" } else { "completed" },
        );
        if let Err(e) = self.complete(run, stopped.then_some("Stopped"), false) {
            eprintln!("Could not save worker reports: {e}")
        }
    }
}
