use super::{
    Api, CONNECT_TIMEOUT, Call, Json, Notice, identifier, interactions, model_id, valid_label,
};
use crate::usage;
use anyhow::{Result, anyhow};
use futures_util::{StreamExt, stream::FuturesUnordered};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use tokio::{sync::Notify, time};

pub(super) struct Turn<'a> {
    call: &'a Call,
    active: Option<String>,
    usage: Usage,
    text: Text,
    retrying: bool,
    running: bool,
    sessions: HashSet<String>,
    requested: HashSet<String>,
    tools: HashMap<String, Tool>,
    tool_order: VecDeque<String>,
}

impl<'a> Turn<'a> {
    pub(super) fn new(call: &'a Call) -> Self {
        Self {
            call,
            active: None,
            usage: Usage::default(),
            text: Text::default(),
            retrying: false,
            running: false,
            sessions: HashSet::new(),
            requested: HashSet::new(),
            tools: HashMap::new(),
            tool_order: VecDeque::new(),
        }
    }

    pub(super) fn active_path(&self) -> Option<&str> {
        self.active.as_deref()
    }

    pub(super) fn emit_usage(&self, complete: bool) {
        if let Some(snapshot) = self.usage.snapshot(&self.call.model, complete) {
            self.call.on_usage(snapshot);
        }
    }

    pub(super) async fn prompt(&mut self, api: &Api, session: &str) -> Result<()> {
        self.sessions.insert(session.to_owned());
        let steering = Steering::default();
        let mut events = api.events().await?;
        time::timeout(CONNECT_TIMEOUT, async {
            loop {
                let event = events.next().await?;
                if event["type"] == "server.connected" {
                    return Ok::<_, anyhow::Error>(());
                }
                if self.receive(api, session, &steering, None, &event).await? {
                    return Ok(());
                }
            }
        })
        .await
        .map_err(|_| Notice::new("OpenCode did not open its event stream."))??;

        self.call.on_status("Thinking");
        let path = format!("/api/session/{}", identifier(session)?);
        self.active = Some(path.clone());
        let accepted = super::ms();
        tokio::select! {
            biased;
            result = steering.send(api, &path, self.call) => result,
            result = async {
                loop {
                    let event = events.next().await?;
                    if self.receive(api, session, &steering, Some(accepted), &event).await? {
                        return Ok(());
                    }
                }
            } => result,
        }
    }

    async fn receive(
        &mut self,
        api: &Api,
        session: &str,
        steering: &Steering,
        accepted: Option<i64>,
        event: &Value,
    ) -> Result<bool> {
        if self.call.cancel.is_cancelled() {
            return Err(super::cancelled());
        }
        let kind = event["type"].s();
        let props = &event["data"];
        if !props.is_object() && !props.is_array() {
            return Ok(false);
        }
        if kind == "session.created"
            && self.sessions.contains(props["parentID"].s())
            && let Some(id) = props["sessionID"].as_str()
        {
            self.sessions.insert(id.to_owned());
        }
        let request = if kind == "form.created" {
            &props["form"]
        } else {
            props
        };
        let Some(sid) = request["sessionID"]
            .as_str()
            .filter(|sid| self.sessions.contains(*sid))
        else {
            return Ok(false);
        };
        if matches!(kind, "form.created" | "permission.asked") {
            if self.requested.insert(request["id"].s().to_owned()) {
                if kind == "form.created" {
                    interactions::answer_form(request, api, self.call).await?;
                } else {
                    interactions::permission(request, api, self.call).await?;
                }
            }
            return Ok(false);
        }
        if sid != session {
            return Ok(false);
        }

        let message = props["assistantMessageID"].s();
        match kind {
            "session.execution.started" => self.running = true,
            "session.inbox.delivered" => {
                if let Some(id) = props["inboxID"].as_str() {
                    steering.delivered(id, self.call);
                }
            }
            "session.execution.succeeded" | "session.idle" => {
                if kind == "session.idle"
                    && !self.running
                    && !finished(api, session, accepted).await?
                {
                    return Ok(false);
                }
                if steering.finish().await {
                    return Ok(true);
                }
                self.running = false;
            }
            "session.execution.failed" => return Err(failure(&props["error"])),
            "session.execution.interrupted" => return Err(interrupted(props["reason"].s())),
            "session.step.started" => {
                if let Some(model) = model_id(&props["model"]) {
                    self.usage.models.insert(message.to_owned(), model);
                }
                self.retrying = false;
            }
            "session.step.ended" | "session.step.failed" => {
                if props["tokens"].yes() {
                    let request = self.usage.step(message, &props["tokens"], &self.call.model);
                    self.call.on_request(request);
                    self.emit_usage(false);
                }
                if kind == "session.step.failed" {
                    match self.text.abandon(message) {
                        Retraction::Discard(count) => self.call.on_discard(count),
                        Retraction::Break => self.call.on_text("\n\n"),
                        Retraction::None => {}
                    }
                }
            }
            "session.text.delta" | "session.text.ended" => {
                let delta = if kind == "session.text.delta" {
                    props["delta"]
                        .as_str()
                        .filter(|text| !text.is_empty())
                        .map(|text| self.text.update(message, &props["ordinal"], text, false))
                } else {
                    props["text"]
                        .as_str()
                        .map(|text| self.text.update(message, &props["ordinal"], text, true))
                };
                if let Some(delta) = delta.transpose()?.flatten() {
                    self.call.on_text(&delta);
                }
            }
            "session.reasoning.delta" => {
                if props["delta"].as_str().is_some_and(|text| !text.is_empty()) {
                    self.call.on_activity();
                }
            }
            "session.tool.input.started" => {
                if let Some(id) = props["id"].as_str() {
                    self.remember_tool(
                        id,
                        Tool {
                            name: props["name"].clone(),
                            called: false,
                        },
                    );
                }
            }
            "session.tool.called" => {
                let id = props["id"].s();
                let mut tool = self.tools.get(id).cloned().unwrap_or_default();
                if !tool.called {
                    let name = match &tool.name {
                        Value::String(name) => name.clone(),
                        Value::Null => "a tool".to_owned(),
                        value => value.to_string(),
                    };
                    self.call
                        .on_status(&format!("Using {}", super::head(&name, 100)));
                    tool.called = true;
                }
                self.remember_tool(id, tool);
            }
            "session.tool.input.delta"
            | "session.tool.progress"
            | "session.tool.success"
            | "session.tool.failed" => self.call.on_activity(),
            "session.retry.scheduled" | "session.status" => {
                let retry = kind == "session.retry.scheduled" || props["status"]["type"] == "retry";
                if retry && !self.retrying {
                    self.call.on_status("OpenCode is retrying");
                }
                self.retrying = retry;
            }
            _ => {}
        }
        Ok(false)
    }

    fn remember_tool(&mut self, id: &str, tool: Tool) {
        if !self.tools.contains_key(id) {
            if self.tool_order.len() == 512
                && let Some(first) = self.tool_order.pop_front()
            {
                self.tools.remove(&first);
            }
            self.tool_order.push_back(id.to_owned());
        }
        self.tools.insert(id.to_owned(), tool);
    }
}

#[derive(Clone, Default)]
struct Tool {
    name: Value,
    called: bool,
}

fn failure(error: &Value) -> anyhow::Error {
    let name = ["type", "name", "_tag"]
        .iter()
        .map(|&key| &error[key])
        .find(|value| value.yes());
    let suffix = name
        .map(Value::s)
        .filter(|name| valid_label(name, 80))
        .map(|name| format!(" ({name})"))
        .unwrap_or_default();
    anyhow!(
        "OpenCode could not complete this turn{suffix}. Check your model and sign-in in OpenCode."
    )
}

fn interrupted(reason: &str) -> anyhow::Error {
    let suffix = if valid_label(reason, 40) {
        format!(" ({reason})")
    } else {
        String::new()
    };
    anyhow!("OpenCode stopped this turn{suffix}. Send the message again to continue.")
}

async fn finished(api: &Api, session: &str, accepted: Option<i64>) -> Result<bool> {
    let Some(accepted) = accepted else {
        return Ok(false);
    };
    let reply = api.get(&format!("/api/session/{session}")).await?;
    let info = &reply["data"];
    let Some(idle) = info["time"]["idle"]
        .as_f64()
        .filter(|idle| *idle >= accepted as f64)
    else {
        return Ok(false);
    };
    if info["time"]["busy"]
        .as_f64()
        .is_some_and(|busy| busy > idle)
    {
        return Ok(false);
    }
    match info["outcome"].s() {
        "failed" => Err(failure(&Value::Null)),
        "interrupted" => Err(interrupted("")),
        _ => Ok(true),
    }
}

#[derive(Default)]
struct Text {
    parts: HashMap<(String, String), String>,
    messages: HashMap<String, Streamed>,
    last: Option<String>,
}

#[derive(Default)]
struct Streamed {
    length: usize,
    interleaved: bool,
}

enum Retraction {
    None,
    Discard(usize),
    Break,
}

impl Text {
    fn update(
        &mut self,
        message: &str,
        ordinal: &Value,
        text: &str,
        full: bool,
    ) -> Result<Option<String>> {
        let ordinal = ordinal
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| ordinal.to_string());
        let sent = self.parts.entry((message.to_owned(), ordinal)).or_default();
        let delta = if full {
            match text.strip_prefix(sent.as_str()) {
                Some(delta) => delta,
                None if sent.starts_with(text) => return Ok(None),
                None => return Err(anyhow!("OpenCode replaced an earlier part of the reply.")),
            }
        } else {
            text
        };
        if delta.is_empty() {
            return Ok(None);
        }
        sent.push_str(delta);
        let current = self.messages.entry(message.to_owned()).or_default();
        if self.last.as_deref() != Some(message) && current.length != 0 {
            current.interleaved = true;
        }
        current.length += super::len(delta);
        self.last = Some(message.to_owned());
        Ok(Some(delta.to_owned()))
    }

    fn abandon(&mut self, message: &str) -> Retraction {
        self.parts.retain(|(id, _), _| id != message);
        let Some(current) = self
            .messages
            .remove(message)
            .filter(|text| text.length != 0)
        else {
            return Retraction::None;
        };
        if self.last.as_deref() == Some(message) {
            self.last = None;
            if !current.interleaved {
                return Retraction::Discard(current.length);
            }
        }
        Retraction::Break
    }
}

#[derive(Default)]
struct Usage {
    models: HashMap<String, String>,
    steps: Vec<(String, Value)>,
}

impl Usage {
    fn step(&mut self, message: &str, tokens: &Value, selected: &str) -> Value {
        self.steps.push((message.to_owned(), tokens.clone()));
        let zero = json!(0);
        let or_zero = |value: &Value| {
            if value.is_null() {
                zero.clone()
            } else {
                value.clone()
            }
        };
        json!({
            "key": self.steps.len(),
            "model": self.models.get(message).map(String::as_str).unwrap_or(selected),
            "at": super::ms(),
            "input": or_zero(&tokens["input"]),
            "cached": or_zero(&tokens["cache"]["read"]),
            "write": or_zero(&tokens["cache"]["write"]),
            "write1h": 0,
            "output": usage::add(&[&or_zero(&tokens["output"]), &or_zero(&tokens["reasoning"])]),
        })
    }

    fn snapshot(&self, selected: &str, complete: bool) -> Option<Value> {
        let steps: Vec<_> = self
            .steps
            .iter()
            .map(|(message, tokens)| {
                let model = self
                    .models
                    .get(message)
                    .map(String::as_str)
                    .unwrap_or(selected);
                token_counts(tokens, model)
            })
            .collect();
        let mut snapshot = usage::combine(&steps);
        if snapshot.is_null() {
            return None;
        }
        snapshot["complete"] = json!(complete && snapshot["complete"] == true);
        Some(snapshot)
    }
}

fn token_counts(tokens: &Value, model: &str) -> Value {
    let direct = &tokens["input"];
    let read = &tokens["cache"]["read"];
    let write = &tokens["cache"]["write"];
    let reasoning = &tokens["reasoning"];
    let zero = json!(0);
    // Session totals include earlier turns. Per-step counts add the cache to
    // input and reasoning to visible output.
    let uncached = usage::add(&[direct, write]);
    let input = usage::add(&[&uncached, read]);
    let output = usage::add(&[
        &tokens["output"],
        if reasoning.is_null() {
            &zero
        } else {
            reasoning
        },
    ]);
    let counts = json!({
        "directInput": direct, "input": input, "uncachedInput": uncached,
        "cachedInput": read, "cacheWrite": write, "output": output, "reasoning": reasoning,
        "total": usage::add(&[&input, &output]),
    });
    if counts
        .as_object()
        .unwrap()
        .values()
        .any(|value| usage::count(value).is_some_and(|n| n > 0))
    {
        return usage::snapshot(&counts, model, true);
    }
    Value::Null
}

#[derive(Default)]
struct Steering {
    state: Mutex<SteerState>,
    sent: Notify,
}

#[derive(Default)]
struct SteerState {
    sending: usize,
    waiting: HashMap<String, String>,
    delivered: HashSet<String>,
    closed: bool,
}

impl Steering {
    async fn send(&self, api: &Api, path: &str, call: &Call) -> Result<()> {
        let path = format!("{path}/prompt");
        api.post(&path, &json!({ "text": call.prompt })).await?;
        let mut steers = call.on_steerable();
        let mut open = true;
        let mut sending = FuturesUnordered::new();
        loop {
            tokio::select! {
                Some((local, remote)) = sending.next(), if !sending.is_empty() => {
                    self.response(local, remote, call);
                }
                steer = steers.recv(), if open => {
                    if let Some(steer) = steer {
                        if self.begin() {
                            let path = &path;
                            sending.push(async move {
                                let remote = api.post(path, &json!({
                                    "text": steer.prompt, "delivery": "steer"
                                })).await.ok().and_then(|reply| reply["data"]["id"].as_str().map(str::to_owned));
                                (steer.id, remote)
                            });
                        }
                    } else {
                        open = false;
                    }
                }
                else => std::future::pending::<()>().await,
            }
        }
    }

    fn begin(&self) -> bool {
        let mut state = self.state.lock();
        if state.closed {
            return false;
        }
        state.sending += 1;
        true
    }

    fn response(&self, local: String, remote: Option<String>, call: &Call) {
        let mut state = self.state.lock();
        state.sending -= 1;
        if let Some(remote) = remote.filter(|id| !id.is_empty()) {
            if state.delivered.contains(&remote) {
                drop(state);
                call.on_received(&local);
            } else {
                state.waiting.insert(remote, local);
            }
        }
        self.sent.notify_one();
    }

    fn delivered(&self, remote: &str, call: &Call) {
        let mut state = self.state.lock();
        state.delivered.insert(remote.to_owned());
        let local = state.waiting.remove(remote);
        drop(state);
        if let Some(local) = local {
            call.on_received(&local);
        }
    }

    async fn finish(&self) -> bool {
        loop {
            {
                let mut state = self.state.lock();
                if state.sending == 0 {
                    if state.waiting.is_empty() {
                        state.closed = true;
                    }
                    return state.closed;
                }
            }
            self.sent.notified().await;
        }
    }
}

#[cfg(test)]
mod token_tests {
    use super::*;

    #[test]
    fn token_numbers_accept_equivalent_json_spellings() {
        for spelling in ["10", "10.0", "1e1"] {
            let number: Value = serde_json::from_str(spelling).unwrap();
            let tokens = json!({"input":number,"cache":{"read":number,"write":number},"output":number,"reasoning":number});
            let mut usage = Usage::default();
            let request = usage.step("step", &tokens, "provider/model");
            assert_eq!(request["output"], 20);
            assert_eq!(
                usage.snapshot("provider/model", true).unwrap(),
                json!({
                    "input":30,"uncachedInput":20,"directInput":10,"cachedInput":10,
                    "cacheWrite":10,"output":20,"reasoning":10,"total":50,
                    "model":"provider/model","complete":true
                })
            );
        }
        for invalid in [
            json!(-1),
            json!(0.1),
            json!(9_007_199_254_740_992_u64),
            json!("10"),
        ] {
            assert!(usage::count(&invalid).is_none());
        }
    }
}
