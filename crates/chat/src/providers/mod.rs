use super::*;
use clients::Launcher;
use costs::Meter;
mod claude;
pub(crate) mod codex;
mod opencode;

pub(crate) async fn models(
    provider: &str,
    launcher: &Launcher,
    sign_in_required: &mut bool,
) -> Result<Value> {
    match provider {
        "codex" => codex::models(launcher, sign_in_required).await,
        "claude" => claude::models(launcher).await,
        "opencode" => opencode::models(launcher).await,
        _ => Err(anyhow!("Unknown client.")),
    }
}

pub(crate) fn run_in_background(child: &tokio::process::Child) {
    device::background(child)
}

#[derive(Debug, Clone)]
pub(crate) struct Steer {
    pub id: String,
    pub prompt: String,
}
impl Steer {
    pub fn from_entry(v: &Value) -> Self {
        Self {
            id: v["id"].s().into(),
            prompt: v["prompt"].s().into(),
        }
    }
}

#[derive(Clone)]
enum Target {
    Lead(Arc<Run>, usize),
    Worker(Arc<Run>, Arc<Job>),
    Distill(Arc<Mutex<String>>),
    Compact,
}

/// One invocation, including native continuations. The provider owns transport
/// and protocol parsing, this type owns visible events and usage accounting.
#[derive(Clone)]
pub(crate) struct Call {
    pub launcher: Launcher,
    pub prompt: String,
    pub model: String,
    pub effort: Option<String>,
    pub session_id: String,
    pub stage: String,
    pub role: String,
    pub mcp: Value,
    pub compact: bool,
    pub background: bool,
    pub automatic: bool,
    pub cancel: CancellationToken,
    chat: Chat,
    provider: String,
    target: Target,
    meter: Arc<Meter>,
}

impl Chat {
    pub(crate) fn lead_call(
        &self,
        run: &Arc<Run>,
        input: &Value,
        prompt: String,
        compact: bool,
    ) -> Call {
        let role = if compact { "compaction" } else { "lead" };
        let (session_id, before) = {
            let state = run.live.lock();
            (state.session.clone(), len(&state.reply))
        };
        let mut call = self.call(
            &run.provider,
            input,
            if compact {
                Target::Compact
            } else {
                Target::Lead(run.clone(), before)
            },
            run.cancel.child_token(),
            json!({"role":role,"project":run.project,"turn":run.id,"preset":run.preset}),
        );
        call.prompt = prompt;
        call.session_id = session_id;
        call.compact = compact;
        call
    }
    pub(crate) fn worker_call(&self, run: &Arc<Run>, job: &Arc<Job>, input: &Value) -> Call {
        let info = job.info();
        let meter = json!({"role":info["role"],"project":run.project,"turn":run.id,"worker":info["workerId"],"preset":run.preset});
        let mut call = self.call(
            info["provider"].s(),
            input,
            Target::Worker(run.clone(), job.clone()),
            job.cancel.clone(),
            meter,
        );
        call.launcher
            .env
            .insert("STORYBENCH_WORKER".into(), "1".into());
        call.role = info["role"].s().to_string();
        call.background = true;
        call
    }
    pub(crate) fn distill_call(
        &self,
        provider: &str,
        input: &Value,
        cancel: CancellationToken,
        reply: Arc<Mutex<String>>,
    ) -> Call {
        self.call(
            provider,
            input,
            Target::Distill(reply),
            cancel,
            input["meter"].clone(),
        )
    }
    fn call(
        &self,
        provider: &str,
        input: &Value,
        target: Target,
        cancel: CancellationToken,
        meter: Value,
    ) -> Call {
        let mut launcher = self.0.clients.launcher(input);
        launcher.cwd = PathBuf::from(input["cwd"].s());
        launcher.env.insert("PWD".into(), input["cwd"].s().into());
        let model = input["model"].s();
        let effort = input["effort"].s();
        Call {
            launcher,
            prompt: input["prompt"].s().into(),
            model: model.into(),
            effort: input["effort"].as_str().map(str::to_owned),
            session_id: String::new(),
            stage: input["stage"].s().into(),
            role: String::new(),
            mcp: input["mcp"].clone(),
            compact: false,
            background: false,
            automatic: input["automatic"] == true,
            cancel,
            chat: self.clone(),
            provider: provider.into(),
            target,
            meter: Arc::new(self.meter(provider, model, effort, &meter)),
        }
    }
}

impl Call {
    pub(crate) async fn invoke(self) -> Result<Value> {
        let provider = self.provider.clone();
        let meter = self.meter.clone();
        let cancel = self.cancel.clone();
        let result = if cancel.is_cancelled() {
            Err(anyhow!("Stopped"))
        } else {
            match provider.as_str() {
                "claude" => claude::run(self).await,
                "codex" => codex::run(self).await,
                "opencode" => opencode::run(self).await,
                _ => Err(anyhow!("Unknown client.")),
            }
        };
        meter.finish(if result.is_ok() {
            "completed"
        } else if cancel.is_cancelled() {
            "stopped"
        } else {
            "failed"
        });
        result
    }
    pub(crate) fn can_ask(&self) -> bool {
        matches!(self.target, Target::Lead(..) | Target::Worker(..))
    }
    pub(crate) fn administrative(&self) -> bool {
        matches!(
            self.mcp["env"]["STORYBENCH_CHAT_MODE"].s(),
            "library" | "project"
        )
    }
    pub(crate) fn evidence_only(&self) -> bool {
        self.administrative()
            || matches!(self.stage.as_str(), "research" | "design" | "review")
            || self.mcp["env"]["STORYBENCH_ARC"].yes()
            || self.mcp["env"]["STORYBENCH_CHAT_PAGE"] == "arcs"
    }
    pub(crate) fn on_text(&self, delta: &str) {
        if delta.is_empty() || self.cancel.is_cancelled() {
            return;
        }
        match &self.target {
            Target::Lead(run, _) => {
                let mut state = run.live.lock();
                state.reply.push_str(delta);
                state.version += 1;
                if state.reply.len() > 512000 && len(&state.reply) > 512000 {
                    drop(state);
                    run.stop()
                }
            }
            Target::Worker(_, job) => job.text(delta),
            Target::Distill(reply) => {
                let mut text = reply.lock();
                text.push_str(delta);
                if text.len() > 64000 && len(&text) > 64000 {
                    self.cancel.cancel()
                }
            }
            Target::Compact => {}
        }
    }
    pub(crate) fn on_discard(&self, count: usize) {
        if count == 0 || self.cancel.is_cancelled() {
            return;
        }
        match &self.target {
            Target::Lead(run, before) => {
                let mut state = run.live.lock();
                state.reply = head(
                    &state.reply,
                    len(&state.reply).saturating_sub(count).max(*before),
                );
                state.version += 1;
            }
            Target::Worker(_, job) => job.discard(count),
            Target::Distill(reply) => {
                let mut text = reply.lock();
                *text = head(&text, len(&text).saturating_sub(count));
            }
            Target::Compact => {}
        }
    }
    pub(crate) fn on_session(&self, id: &str) {
        if self.cancel.is_cancelled() {
            return;
        }
        match &self.target {
            Target::Lead(run, _) if !id.is_empty() && len(id) <= 512 => {
                run.live.lock().session = id.to_string();
                if let Err(e) = self.chat.history(|db| {
                    db.execute(
                        "UPDATE chats SET session=? WHERE id=?",
                        params![id, run.chat],
                    )?;
                    Ok(())
                }) {
                    eprintln!("Could not save chat session: {e}")
                }
            }
            Target::Worker(_, job) => job.connected(),
            _ => {}
        }
    }
    pub(crate) fn on_status(&self, status: &str) {
        match &self.target {
            Target::Lead(run, _) => run.live.lock().status(status),
            Target::Worker(_, job) => job.status(status),
            _ => {}
        }
    }
    pub(crate) fn on_usage(&self, value: Value) {
        self.meter.usage(&value);
        match &self.target {
            Target::Lead(run, _) => {
                let mut state = run.live.lock();
                if let Some(last) = state.snapshots.last_mut() {
                    *last = value.clone()
                }
                state.usage = if state.snapshots.len() > 1 {
                    usage::combine(&state.snapshots)
                } else {
                    value
                };
                state.version += 1;
            }
            Target::Worker(_, job) => job.usage(value),
            _ => {}
        }
    }
    pub(crate) fn on_request(&self, data: Value) {
        self.meter.request(&data)
    }
    pub(crate) fn on_activity(&self) {
        if let Target::Worker(_, job) = &self.target {
            job.activity()
        }
    }
    pub(crate) fn on_context(&self, tokens: u64) {
        if !self.cancel.is_cancelled()
            && tokens <= 9_007_199_254_740_991
            && let Target::Lead(run, _) = &self.target
        {
            run.live.lock().context = Some(tokens)
        }
    }
    pub(crate) fn on_compacted(&self, _meta: Value) {
        // Adapter returns the result of an explicit compaction. Incidental
        // compactions are accounted for in the provider's context events.
    }
    pub(crate) fn on_steerable(&self) -> mpsc::UnboundedReceiver<Steer> {
        let (send, recv) = mpsc::unbounded_channel();
        if let Target::Lead(run, _) = &self.target
            && !self.cancel.is_cancelled()
        {
            let mut state = run.live.lock();
            for entry in state.steers.iter().filter(|v| !v.has("at")) {
                let _ = send.send(Steer::from_entry(entry));
            }
            state.channel = Some(send);
        }
        recv
    }
    pub(crate) fn on_received(&self, id: &str) {
        if let Target::Lead(run, _) = &self.target {
            let _ = self.chat.history(|db| {
                let mut state = run.live.lock();
                if state.arrived(id) {
                    history::save_steers(db, run, &state)?
                }
                Ok(())
            });
        }
    }
    pub(crate) async fn ask(&self, data: Value) -> Value {
        match &self.target {
            Target::Lead(run, _) => run.ask(&data, &self.cancel, "", 300).await,
            Target::Worker(run, job) => {
                let _idle = job.idle();
                run.ask(&data, &self.cancel, &job.label(), 300).await
            }
            _ => Value::Null,
        }
    }
    pub(crate) async fn approve(&self, data: Value) -> bool {
        match &self.target {
            Target::Lead(run, _) => run.approve(&data, &self.cancel, "", true, 300).await,
            Target::Worker(run, job) => {
                let _idle = job.idle();
                run.approve(&data, &self.cancel, &job.label(), !job.external, 300)
                    .await
            }
            _ => false,
        }
    }
    pub(crate) async fn collect_answers(&self, questions: &Value) -> Value {
        if !self.can_ask() || questions.rows().is_empty() {
            return Value::Null;
        }
        let mut answers = vec![];
        for q in questions.rows() {
            if self.cancel.is_cancelled()
                || q["question"].s().trim_matches(js_whitespace).is_empty()
                || !q["options"].is_array()
            {
                return Value::Null;
            }
            let choices: Vec<_> = q["options"]
                .rows()
                .iter()
                .map(|o| {
                    let mut v = json!({"label":o["label"]});
                    if o["description"].yes() {
                        v["description"] = o["description"].clone()
                    }
                    v
                })
                .collect();
            let title = if q["header"].yes() {
                q["header"].s()
            } else {
                "Question"
            };
            let multiple = q["multiple"] == true || q["multiSelect"] == true;
            let custom = q["custom"] != false;
            if (!custom && choices.is_empty())
                || choices
                    .iter()
                    .any(|c| c["label"].s().trim_matches(js_whitespace).is_empty())
            {
                return Value::Null;
            }
            let values = self
                .ask(json!({"title":title,"prompt":q["question"],"choices":choices,"custom":custom,"multiple":multiple}))
                .await;
            // Validate against the provider's original labels. The sidebar trims
            // them for display, which can otherwise change a choice's native value.
            if self.cancel.is_cancelled()
                || values.rows().is_empty()
                || (!multiple && values.rows().len() > 1)
                || values.rows().iter().any(|value| {
                    value.s().trim_matches(js_whitespace).is_empty()
                        || (!custom && !choices.iter().any(|c| c["label"] == *value))
                })
            {
                return Value::Null;
            }
            answers.push(values);
        }
        Value::Array(answers)
    }
}
