use super::interaction::{Request, dynamic_call};
use super::transport::rpc_result;
use super::*;
use std::{future::Future, pin::Pin};
use tokio::time::{Instant, sleep_until};

const TOKENS: [&str; 5] = [
    "inputTokens",
    "cachedInputTokens",
    "cacheWriteInputTokens",
    "outputTokens",
    "reasoningOutputTokens",
];

use crate::usage::count as token_count;

#[derive(Default)]
struct Usage {
    previous: [Option<u64>; TOKENS.len()],
    counts: [Option<u64>; TOKENS.len()],
    baseline_missing: bool,
    requests: u64,
}

impl Usage {
    fn update(&mut self, data: &Value) -> [Option<u64>; TOKENS.len()] {
        let mut added = [None; TOKENS.len()];
        for (i, key) in TOKENS.iter().enumerate() {
            let Some(absolute) = token_count(&data["total"][key]) else {
                continue;
            };
            // Restored threads include earlier tokens in the cumulative count.
            // Use the last increment first and later difference the snapshots.
            added[i] = self.previous[i]
                .and_then(|previous| absolute.checked_sub(previous))
                .or_else(|| token_count(&data["last"][key]));
            if let Some(delta) = added[i] {
                self.counts[i] = Some(self.counts[i].unwrap_or(0).saturating_add(delta));
            } else if matches!(*key, "inputTokens" | "outputTokens") {
                self.baseline_missing = true;
            }
            self.previous[i] = Some(absolute);
        }
        added
    }

    fn snapshot(&self, model: &str, complete: bool) -> Value {
        let [input, cached, write, output, reasoning] = self.counts.map(|count| json!(count));
        let uncached = usage::sub(&input, &cached);
        let total = usage::add(&[&input, &output]);
        usage::snapshot(
            &json!({
                "input":input,"uncachedInput":uncached,"cachedInput":cached,
                "cacheWrite":write,"output":output,"reasoning":reasoning,"total":total
            }),
            model,
            complete && !self.baseline_missing,
        )
    }

    fn request(
        &mut self,
        added: [Option<u64>; TOKENS.len()],
        model: &str,
        speed: &str,
    ) -> Option<Value> {
        let [input, cached, write, output, _] = added.map(Option::unwrap_or_default);
        if !added.into_iter().flatten().any(|n| n > 0) {
            return None;
        }
        self.requests += 1;
        let mut request = json!({
            "key":self.requests,"at":ms(),"input":input.saturating_sub(cached).saturating_sub(write),
            "cached":cached,"write":write,"write1h":0,"output":output
        });
        if !model.is_empty() {
            request["model"] = json!(model);
        }
        if !speed.is_empty() {
            request["speed"] = json!(speed);
        }
        Some(request)
    }
}

fn context(last: &Value) -> Option<u64> {
    let input = token_count(&last["inputTokens"]).filter(|input| *input != 0)?;
    Some(
        token_count(&last["totalTokens"])
            .unwrap_or_else(|| input + token_count(&last["outputTokens"]).unwrap_or(0)),
    )
}

#[derive(Default)]
struct Transcript {
    streamed: HashMap<Value, String>,
}

impl Transcript {
    fn text(&mut self, id: &Value, delta: &str, mut emit: impl FnMut(&str)) {
        if delta.is_empty() {
            return;
        }
        if !self.streamed.is_empty() && !self.streamed.contains_key(id) {
            emit("\n\n");
        }
        self.streamed.entry(id.clone()).or_default().push_str(delta);
        emit(delta);
    }

    fn complete(&mut self, item: &Value, emit: impl FnMut(&str)) {
        if item["type"] != "agentMessage" {
            return;
        }
        let seen = self
            .streamed
            .get(&item["id"])
            .map(String::as_str)
            .unwrap_or_default();
        if let Some(delta) = item["text"].s().strip_prefix(seen) {
            self.text(&item["id"], delta, emit);
        }
    }
}

#[derive(Default)]
struct Steering(Vec<(Steer, u64)>);

impl Steering {
    fn send(&mut self, app: &mut App, thread: &str, turn: &str, steer: Steer) -> Result<()> {
        let id = app.begin(
            "turn/steer",
            json!({
                "threadId":thread,"expectedTurnId":turn,"clientUserMessageId":steer.id,
                "input":text_input(&steer.prompt)
            }),
        )?;
        if let Some(entry) = self
            .0
            .iter_mut()
            .find(|(pending, _)| pending.id == steer.id)
        {
            *entry = (steer, id);
        } else {
            self.0.push((steer, id));
        }
        Ok(())
    }

    fn response(&mut self, message: &Value) -> bool {
        let Some(index) = self.0.iter().position(|(_, id)| message["id"] == *id) else {
            return false;
        };
        if message["error"].yes() {
            self.0.remove(index);
        }
        // A successful RPC only queued input. The echo shows it was read.
        true
    }

    fn echo(&mut self, item: &Value) -> Option<String> {
        let index = self.0.iter().position(|(pending, _)| {
            item["clientId"] == pending.id
                || item["content"]
                    .rows()
                    .iter()
                    .any(|part| part["text"] == pending.prompt)
        })?;
        Some(self.0.remove(index).0.id)
    }
}

fn text_input(text: &str) -> Value {
    json!([{"type":"text","text":text,"text_elements":[]}])
}

fn current(message: &Value, thread: &str, turn: &str) -> bool {
    let id = if message["turnId"].is_null() {
        &message["turn"]["id"]
    } else {
        &message["turnId"]
    };
    !turn.is_empty() && message["threadId"] == thread && id == turn
}

#[derive(Default)]
struct Turn {
    id: String,
    transcript: Transcript,
    items: HashMap<Value, Value>,
    activity: VecDeque<String>,
    steers: Steering,
    usage: Usage,
    compacted: bool,
    last_error: String,
    requests: VecDeque<Request>,
}

impl Turn {
    fn receive(
        &mut self,
        app: &App,
        call: &Call,
        message: &Value,
        scope: &Scope<'_>,
    ) -> Result<Option<Value>> {
        let p = &message["params"];
        let method = message["method"].s();
        if call.compact
            && self.id.is_empty()
            && method == "turn/started"
            && p["threadId"] == scope.thread
        {
            self.id = p["turn"]["id"].s().into();
            if self.id.is_empty() {
                return Err(anyhow!("Codex returned no compaction turn ID."));
            }
            return Ok(None);
        }
        let current = current(p, scope.thread, &self.id);
        if !message["id"].is_null() {
            if method == "item/tool/call" {
                app.send(dynamic_call(&message["id"]))?;
            } else if !scope.stopping {
                let item = self.items.get(&p["itemId"]);
                self.requests
                    .push_back(Request::new(message, item, current && !call.compact));
            }
            return Ok(None);
        }
        if !current {
            return Ok(None);
        }
        if method == "thread/tokenUsage/updated" {
            let data = &p["tokenUsage"];
            if !call.compact
                && let Some(size) = context(&data["last"])
            {
                call.on_context(size);
            }
            if data.yes() {
                let added = self.usage.update(data);
                if let Some(request) = self.usage.request(added, scope.model, scope.speed) {
                    call.on_request(request);
                }
                self.report_usage(call, scope.model, false);
            }
            return Ok(None);
        }
        if scope.stopping && method != "turn/completed" {
            return Ok(None);
        }
        let emit = |delta: &str| {
            if !call.compact {
                call.on_text(delta);
            }
        };
        match method {
            "item/agentMessage/delta" => self.transcript.text(&p["itemId"], p["delta"].s(), emit),
            "item/reasoning/textDelta"
            | "item/reasoning/summaryTextDelta"
            | "item/commandExecution/outputDelta"
            | "item/fileChange/outputDelta"
            | "item/plan/delta" => {
                if !call.compact && !p["delta"].s().is_empty() {
                    call.on_activity();
                }
            }
            "item/started" => self.started(call, &p["item"]),
            "item/completed" => {
                let item = &p["item"];
                self.compacted |= item["type"] == "contextCompaction";
                self.transcript.complete(item, emit);
                self.items.remove(&item["id"]);
                if !call.compact && self.record_activity(item) {
                    call.on_activity();
                }
            }
            "error" => {
                if p["willRetry"].yes() {
                    if !call.compact {
                        call.on_status("Codex is retrying");
                    }
                } else {
                    self.last_error = p["error"]["message"].s().into();
                }
            }
            "turn/completed" => {
                let turn = &p["turn"];
                let success = turn["status"] == "completed";
                self.report_usage(call, scope.model, success && !scope.stopping);
                if scope.stopping {
                    return Err(stopped());
                }
                if !success {
                    let detail = [&turn["error"]["message"], &json!(self.last_error)]
                        .into_iter()
                        .map(Json::s)
                        .find(|message| !message.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            format!(
                                "Codex turn {}",
                                turn["status"].as_str().unwrap_or("undefined")
                            )
                        });
                    return Err(anyhow!("{detail}"));
                }
                let items = turn["items"].rows();
                if call.compact {
                    if self.compacted
                        || items.iter().any(|item| item["type"] == "contextCompaction")
                    {
                        return Ok(Some(json!({})));
                    }
                    return Err(anyhow!("Codex did not compact the conversation."));
                }
                for item in items {
                    self.transcript.complete(item, emit);
                }
                return Ok(Some(Value::Null));
            }
            _ => (),
        }
        Ok(None)
    }

    fn report_usage(&self, call: &Call, model: &str, complete: bool) {
        let snapshot = self.usage.snapshot(model, complete);
        if !snapshot.is_null() {
            call.on_usage(snapshot);
        }
    }

    fn started(&mut self, call: &Call, item: &Value) {
        let status = match item["type"].s() {
            "userMessage" => {
                if let Some(id) = self.steers.echo(item) {
                    call.on_received(&id);
                }
                None
            }
            "commandExecution" | "fileChange" => {
                self.items.insert(item["id"].clone(), item.clone());
                Some(if item["type"] == "commandExecution" {
                    "Running a command".into()
                } else {
                    "Editing files".into()
                })
            }
            "mcpToolCall" => Some(format!(
                "Using {} · {}",
                item["server"].as_str().unwrap_or("undefined"),
                item["tool"].as_str().unwrap_or("undefined")
            )),
            "webSearch" => Some("Searching the web".into()),
            _ => None,
        };
        if !call.compact
            && let Some(status) = status
        {
            call.on_status(&status);
        }
    }

    fn record_activity(&mut self, item: &Value) -> bool {
        let id = item["id"].s();
        if id.is_empty()
            || !matches!(
                item["type"].s(),
                "reasoning"
                    | "plan"
                    | "commandExecution"
                    | "fileChange"
                    | "mcpToolCall"
                    | "dynamicToolCall"
                    | "webSearch"
                    | "imageView"
                    | "imageGeneration"
            )
            || self.activity.iter().any(|seen| seen == id)
        {
            return false;
        }
        if self.activity.len() == 512 {
            self.activity.pop_front();
        }
        self.activity.push_back(id.to_owned());
        true
    }
}

struct Scope<'a> {
    thread: &'a str,
    model: &'a str,
    speed: &'a str,
    stopping: bool,
}

enum Event {
    Cancel,
    Deadline,
    Answer(Value),
    Steer(Option<Steer>),
    Message(Result<Value>),
}

type Answer<'a> = Pin<Box<dyn Future<Output = Value> + Send + 'a>>;

pub(super) async fn run(
    app: &mut App,
    call: &Call,
    thread: &str,
    model: &str,
    effort: &str,
    opened: &Value,
) -> Result<Value> {
    if call.cancel.is_cancelled() {
        return Err(stopped());
    }
    let (method, params) = if call.compact {
        ("thread/compact/start", json!({"threadId":thread}))
    } else {
        let mut params =
            json!({"threadId":thread,"cwd":call.launcher.cwd,"input":text_input(&call.prompt)});
        if !model.is_empty() {
            params["model"] = json!(model);
        }
        if !effort.is_empty() {
            params["effort"] = json!(effort);
        }
        ("turn/start", params)
    };
    let reported = opened["model"]
        .as_str()
        .filter(|model| !model.is_empty())
        .unwrap_or(if call.compact { "" } else { model });
    let speed = opened["serviceTier"]
        .as_str()
        .filter(|tier| *tier != "default")
        .unwrap_or_default();
    let mut scope = Scope {
        thread,
        model: reported,
        speed,
        stopping: false,
    };
    let mut turn = Turn::default();
    let request = app.begin(method, params)?;
    let mut pending = true;
    let mut deadline = Some(Instant::now() + Duration::from_secs(60));
    let mut early = Vec::new();
    let mut answer: Option<Answer<'_>> = None;
    let mut steers: Option<mpsc::UnboundedReceiver<Steer>> = None;
    loop {
        if answer.is_none()
            && let Some(request) = turn.requests.pop_front()
        {
            answer = Some(Box::pin(request.answer(Some(call))));
        }
        let event = tokio::select! {
            biased;
            _ = call.cancel.cancelled(), if !scope.stopping => Event::Cancel,
            _ = async { sleep_until(deadline.expect("active Codex deadline")).await }, if deadline.is_some() => Event::Deadline,
            result = async { answer.as_mut().expect("pending Codex answer").await }, if answer.is_some() => Event::Answer(result),
            steer = async { steers.as_mut().expect("registered Codex steerer").recv().await }, if steers.is_some() => Event::Steer(steer),
            message = app.read(if pending { method } else { "" }) => Event::Message(message),
        };
        match event {
            Event::Cancel => {
                if turn.id.is_empty() {
                    return Err(stopped());
                }
                scope.stopping = true;
                answer = None;
                steers = None;
                turn.requests.clear();
                app.begin(
                    "turn/interrupt",
                    json!({"threadId":thread,"turnId":turn.id}),
                )?;
                deadline = Some(Instant::now() + Duration::from_millis(1500));
            }
            Event::Deadline => {
                return Err(if scope.stopping {
                    stopped()
                } else {
                    anyhow!("Codex timed out during {method}")
                });
            }
            Event::Answer(message) => {
                answer = None;
                if !call.cancel.is_cancelled() {
                    app.send(message)?;
                }
            }
            Event::Steer(Some(steer)) => turn.steers.send(app, thread, &turn.id, steer)?,
            Event::Steer(None) => steers = None,
            Event::Message(message) => {
                let message = message?;
                if message["method"].s().is_empty() {
                    if turn.steers.response(&message)
                        || !pending
                        || message["id"] != request
                        || scope.stopping
                    {
                        continue;
                    }
                    let result = rpc_result(method, message)?;
                    pending = false;
                    deadline = None;
                    if !call.compact {
                        turn.id = result["turn"]["id"].s().into();
                        if turn.id.is_empty() {
                            return Err(anyhow!("Codex returned no turn ID."));
                        }
                        for message in early.drain(..) {
                            if call.cancel.is_cancelled() {
                                break;
                            }
                            if let Some(result) = turn.receive(app, call, &message, &scope)? {
                                return Ok(result);
                            }
                        }
                        if !call.cancel.is_cancelled() {
                            steers = Some(call.on_steerable());
                        }
                    }
                } else if !call.compact && pending && message["params"]["threadId"] == thread {
                    // turn/start can publish events before its response. The
                    // reply's ID determines which buffered events belong here.
                    early.push(message);
                } else if let Some(result) = turn.receive(app, call, &message, &scope)? {
                    return Ok(result);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_excludes_restored_history_and_ignores_duplicate_snapshots() {
        let data = |input,
                    cached,
                    out,
                    reasoning,
                    last_input,
                    last_cached,
                    last_out,
                    last_reasoning| {
            json!({
                "total":{"inputTokens":input,"cachedInputTokens":cached,"outputTokens":out,"reasoningOutputTokens":reasoning},
                "last":{"inputTokens":last_input,"cachedInputTokens":last_cached,"outputTokens":last_out,"reasoningOutputTokens":last_reasoning}
            })
        };
        let mut usage = Usage::default();
        let first = data(1020, 510, 103, 23, 20, 10, 3, 3);
        assert_eq!(context(&first["last"]), Some(23));
        let added = usage.update(&first);
        let mut request = usage.request(added, "model", "priority").unwrap();
        request.drop_key("at");
        assert_eq!(
            request,
            json!({"key":1,"model":"model","speed":"priority","input":10,"cached":10,"write":0,"write1h":0,"output":3})
        );
        let second = data(1050, 525, 110, 24, 30, 15, 7, 1);
        usage.update(&second);
        let repeat = usage.update(&second);
        assert!(usage.request(repeat, "model", "priority").is_none());
        assert_eq!(
            usage.snapshot("model", true),
            json!({"model":"model","input":50,"uncachedInput":25,"cachedInput":25,"output":10,"reasoning":4,"total":60,"complete":true})
        );
        assert_eq!(context(&json!({"inputTokens":0,"totalTokens":14853})), None);
    }

    #[test]
    fn missing_baseline_stays_partial_even_when_turn_completes() {
        let mut usage = Usage::default();
        usage.update(
            &json!({"total":{"inputTokens":100,"outputTokens":2},"last":{"outputTokens":2}}),
        );
        usage.update(&json!({"total":{"inputTokens":120,"outputTokens":6}}));
        assert_eq!(
            usage.snapshot("", true),
            json!({"input":20,"output":6,"total":26,"complete":false})
        );
        let reset = usage.update(&json!({"total":{"inputTokens":4,"outputTokens":1},"last":{"inputTokens":4,"outputTokens":1}}));
        assert_eq!(reset, [Some(4), None, None, Some(1), None]);
    }

    #[test]
    fn streaming_fills_only_unseen_suffixes_and_separates_agent_items() {
        let mut transcript = Transcript::default();
        let mut text = String::new();
        let mut emit = |part: &str| text.push_str(part);
        let id = json!("msg");
        transcript.text(&id, "🎬 Hello", &mut emit);
        let complete = json!({"id":id,"type":"agentMessage","text":"🎬 Hello!"});
        transcript.complete(&complete, &mut emit);
        transcript.complete(&complete, &mut emit);
        transcript.complete(
            &json!({"id":id,"type":"agentMessage","text":"Revised"}),
            &mut emit,
        );
        transcript.complete(
            &json!({"id":"think","type":"reasoning","text":"private"}),
            &mut emit,
        );
        transcript.complete(
            &json!({"id":"other","type":"agentMessage","text":"Done."}),
            &mut emit,
        );
        assert_eq!(text, "🎬 Hello!\n\nDone.");
    }

    #[test]
    fn steer_requires_an_echo_and_error_leaves_message_undelivered() {
        let steer = || Steer {
            id: "creator".into(),
            prompt: "New cut".into(),
        };
        let mut steers = Steering(vec![(steer(), 8)]);
        assert!(steers.response(&json!({"id":8,"result":{"turnId":"turn"}})));
        assert_eq!(steers.0.len(), 1);
        assert_eq!(
            steers.echo(&json!({"clientId":"creator"})),
            Some("creator".into())
        );
        assert_eq!(steers.echo(&json!({"clientId":"creator"})), None);
        steers.0.push((steer(), 9));
        assert!(steers.response(&json!({"id":9,"error":{"message":"ended"}})));
        assert_eq!(steers.echo(&json!({"content":[{"text":"New cut"}]})), None);
        steers.0.push((steer(), 10));
        assert_eq!(
            steers.echo(&json!({"content":[{"text":"New cut"}]})),
            Some("creator".into())
        );
    }
}
