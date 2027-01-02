use super::*;
use futures_util::{StreamExt, future::BoxFuture, stream::FuturesUnordered};
use std::io::{self, ErrorKind};
use std::process::{ExitStatus, Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin},
};

mod config;
mod meter;

const DISCOVERY_LIMIT: u64 = 4 * 1024 * 1024;
const DIAGNOSTIC_LIMIT: usize = 2_000;
const COMPACT_WINDOW: &str = "400000";

pub(crate) async fn models(launcher: &Launcher) -> Result<Value> {
    let output = timeout(Duration::from_secs(10), model_output(launcher))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| anyhow!("Could not read the Claude Code model list."))?;
    config::catalog(&String::from_utf8_lossy(&output), launcher)
}

async fn model_output(launcher: &Launcher) -> io::Result<Vec<u8>> {
    let mut child = launcher
        .command()
        .args(config::DISCOVERY_ARGS)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let initialize = async move {
        // Older versions can exit without reading the initialization request.
        let _ = write_frame(
            &mut stdin,
            json!({
                "type": "control_request",
                "request_id": "models",
                "request": {"subtype": "initialize", "hooks": {}}
            }),
        )
        .await;
        Ok(())
    };
    let (_, output, _, status) = tokio::try_join!(
        initialize,
        bounded_output(stdout),
        bounded_output(stderr),
        child.wait()
    )?;
    if !status.success() {
        return Err(io::Error::other("Claude Code model discovery failed"));
    }
    Ok(output)
}

async fn bounded_output(stream: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    stream
        .take(DISCOVERY_LIMIT + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() as u64 > DISCOVERY_LIMIT {
        return Err(io::Error::other(
            "Claude Code model discovery exceeded its output limit",
        ));
    }
    Ok(bytes)
}

pub(crate) async fn run(call: Call) -> Result<Value> {
    require(!call.cancel.is_cancelled(), "Stopped")?;
    let args = config::arguments(&call)?;
    let mut command = call.launcher.command();
    command
        .args(args)
        .env_remove("DISABLE_COMPACT")
        .env_remove("DISABLE_AUTO_COMPACT")
        .env("CLAUDE_CODE_AUTO_COMPACT_WINDOW", COMPACT_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !call.compact && call.mcp.yes() && call.evidence_only() {
        command.env("ENABLE_TOOL_SEARCH", "false");
    }
    #[cfg(unix)]
    command.process_group(0);

    let mut child = command.spawn()?;
    #[cfg(unix)]
    let mut group = ProcessGroup(child.id());
    if call.background {
        run_in_background(&child);
    }

    let outcome = tokio::select! {
        biased;
        _ = call.cancel.cancelled() => Err(anyhow!("Stopped")),
        outcome = process_turn(&call, &mut child) => outcome,
    };
    let (turn, status, diagnostic) = match outcome {
        Ok(outcome) => outcome,
        Err(error) => {
            #[cfg(unix)]
            {
                group.signal("INT");
                let _ = timeout(Duration::from_secs(2), child.wait()).await;
                drop(group);
            }
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(error);
        }
    };
    #[cfg(unix)]
    {
        group.0 = None;
    }
    if !status.success() || !success(&turn.result) {
        return Err(result_error(&turn.result, &diagnostic));
    }
    if call.compact {
        return turn
            .compacted
            .ok_or_else(|| anyhow!("Claude Code did not compact the conversation."));
    }
    Ok(Value::Null)
}

#[cfg(unix)]
struct ProcessGroup(Option<u32>);

#[cfg(unix)]
impl ProcessGroup {
    fn signal(&self, signal: &str) {
        if let Some(pid) = self.0 {
            // The child was launched in a new process group with its PID.
            let _ = std::process::Command::new("/bin/kill")
                .args(["-s", signal, "--", &format!("-{pid}")])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.signal("KILL");
    }
}

async fn process_turn<'a>(
    call: &'a Call,
    child: &mut Child,
) -> Result<(Turn<'a>, ExitStatus, String)> {
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let (send, receive) = mpsc::unbounded_channel();
    let turn = Turn::new(call);
    let prompt = if call.compact {
        "/compact"
    } else {
        &call.prompt
    };
    let _ = send.send(turn.user_frame(prompt, None));

    let (turn, (), diagnostic, status) = tokio::try_join!(
        read_turn(stdout, turn, send),
        write_frames(stdin, receive),
        diagnostics(stderr),
        async { Ok(child.wait().await?) }
    )?;
    Ok((turn, status, diagnostic))
}

async fn write_frame(stdin: &mut ChildStdin, frame: Value) -> io::Result<()> {
    let mut line = frame.to_string();
    line.push('\n');
    stdin.write_all(line.as_bytes()).await
}

async fn write_frames(
    mut stdin: ChildStdin,
    mut receive: mpsc::UnboundedReceiver<Value>,
) -> Result<()> {
    while let Some(frame) = receive.recv().await {
        match write_frame(&mut stdin, frame).await {
            Err(error) if error.kind() == ErrorKind::BrokenPipe => break,
            result => result?,
        }
    }
    Ok(())
}

async fn diagnostics(mut stderr: impl AsyncRead + Unpin) -> Result<String> {
    let mut tail_bytes = Vec::new();
    let mut chunk = [0; 4096];
    loop {
        let n = stderr.read(&mut chunk).await?;
        if n == 0 {
            return Ok(tail(
                &String::from_utf8_lossy(&tail_bytes),
                DIAGNOSTIC_LIMIT,
            ));
        }
        tail_bytes.extend_from_slice(&chunk[..n]);
        // Keep enough bytes for the final UTF-16 diagnostic window.
        let overflow = tail_bytes.len().saturating_sub(4 * DIAGNOSTIC_LIMIT + 3);
        tail_bytes.drain(..overflow);
    }
}

async fn read_turn<'a>(
    stdout: impl AsyncRead + Unpin,
    mut turn: Turn<'a>,
    send: mpsc::UnboundedSender<Value>,
) -> Result<Turn<'a>> {
    let mut send = Some(send);
    let mut stdout = BufReader::new(stdout);
    let mut line = Vec::new();

    loop {
        tokio::select! {
            biased;
            // Deliver buffered steering as soon as the init frame enables it.
            steer = next_steer(&mut turn.steering), if send.is_some() => {
                match (steer, &send) {
                    (Some(steer), Some(send)) if !send.is_closed() => {
                        let frame = turn.user_frame(&steer.prompt, Some(&steer.id));
                        if send.send(frame).is_ok() {
                            turn.steers.insert(steer.id);
                        }
                    }
                    (None, _) => turn.steering = None,
                    _ => {}
                }
            }
            size = stdout.read_until(b'\n', &mut line) => {
                if size? == 0 {
                    break;
                }
                if let Some(tx) = &send {
                    let text = String::from_utf8_lossy(&line);
                    if !text.trim_matches(config::whitespace).is_empty() {
                        let frame = serde_json::from_str(&text)
                            .map_err(|_| anyhow!("Invalid Claude Code stream."))?;
                        turn.receive(frame, tx)?;
                        if !turn.result.is_null() {
                            send = None;
                        }
                    }
                }
                line.clear();
            }
            Some(answer) = turn.reviews.next(), if !turn.reviews.is_empty() => {
                if let Some((id, response)) = answer
                    && turn.pending.remove(&id).is_some()
                    && let Some(tx) = &send
                {
                    let _ = tx.send(control_frame(&id, response));
                }
            }
        }
    }
    turn.clear_pending();
    turn.steering = None;
    Ok(turn)
}

async fn next_steer(steering: &mut Option<mpsc::UnboundedReceiver<Steer>>) -> Option<Steer> {
    match steering {
        Some(steering) => steering.recv().await,
        None => std::future::pending().await,
    }
}

fn success(result: &Value) -> bool {
    result["subtype"] == "success" && !result["is_error"].yes()
}

fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".to_owned(),
        Value::Array(values) => values
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => value.to_string(),
    }
}

fn result_error(result: &Value, diagnostic: &str) -> anyhow::Error {
    let mut reasons = vec![&result["errors"][0]];
    if result["is_error"].yes() {
        reasons.push(&result["result"]);
    }
    reasons.push(&result["terminal_reason"]);
    let reason = reasons
        .iter()
        .find(|r| r.yes())
        .map(|r| js_string(r))
        .unwrap_or_else(|| {
            let diagnostic = diagnostic.trim_matches(config::whitespace);
            if !diagnostic.is_empty() {
                diagnostic.to_owned()
            } else if result["subtype"].yes() {
                js_string(&result["subtype"])
            } else {
                "No final response.".to_owned()
            }
        });
    anyhow!("Claude Code: {}", head(&reason, DIAGNOSTIC_LIMIT))
}

type Review<'a> = BoxFuture<'a, Option<(String, Value)>>;

struct Turn<'a> {
    call: &'a Call,
    session: String,
    result: Value,
    streamed: bool,
    has_text: bool,
    finished_tools: VecDeque<String>,
    seen: HashSet<String>,
    pending: HashMap<String, CancellationToken>,
    reviews: FuturesUnordered<Review<'a>>,
    meter: meter::Meter,
    earlier: Value,
    steering: Option<mpsc::UnboundedReceiver<Steer>>,
    steers: HashSet<String>,
    compacted: Option<Value>,
}

impl<'a> Turn<'a> {
    fn new(call: &'a Call) -> Self {
        Self {
            call,
            session: String::new(),
            result: Value::Null,
            streamed: false,
            has_text: false,
            finished_tools: VecDeque::new(),
            seen: HashSet::new(),
            pending: HashMap::new(),
            reviews: FuturesUnordered::new(),
            meter: meter::Meter::default(),
            earlier: Value::Null,
            steering: None,
            steers: HashSet::new(),
            compacted: None,
        }
    }

    fn user_frame(&self, prompt: &str, uuid: Option<&str>) -> Value {
        let mut frame = json!({"type": "user"});
        if let Some(uuid) = uuid.filter(|id| !id.is_empty()) {
            frame["uuid"] = json!(uuid);
        }
        let session = if self.session.is_empty() {
            &self.call.session_id
        } else {
            &self.session
        };
        frame["session_id"] = json!(session);
        frame["parent_tool_use_id"] = Value::Null;
        frame["message"] = json!({"role": "user", "content": prompt});
        frame
    }

    fn text(&mut self, text: &Value) {
        if let Some(delta) = text.as_str().filter(|s| !s.is_empty()) {
            self.has_text = true;
            if !self.call.compact {
                self.call.on_text(delta);
            }
        }
    }

    fn clear_pending(&mut self) {
        self.pending.clear();
        self.reviews.clear();
    }

    fn control(&mut self, frame: &Value, send: &mpsc::UnboundedSender<Value>) -> Result<()> {
        let id = frame["request_id"].s();
        require(
            !id.is_empty() && self.seen.insert(id.to_owned()),
            "Invalid Claude Code permission request.",
        )?;
        let request = &frame["request"];
        if request["subtype"] != "can_use_tool" {
            let _ = send.send(json!({
                "type": "control_response",
                "response": {
                    "subtype": "error",
                    "request_id": id,
                    "error": "Unsupported Storybench control request."
                }
            }));
            return Ok(());
        }

        let id = id.to_owned();
        let request = request.clone();
        let cancel = CancellationToken::new();
        self.pending.insert(id.clone(), cancel.clone());
        let call = self.call;
        self.reviews.push(Box::pin(async move {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => None,
                response = permission(call, &request) => Some((id, response)),
            }
        }));
        Ok(())
    }

    fn receive(&mut self, frame: Value, send: &mpsc::UnboundedSender<Value>) -> Result<()> {
        let kind = frame["type"].s();
        match kind {
            "control_request" => return self.control(&frame, send),
            "control_cancel_request" => {
                if let Some(token) = self.pending.remove(frame["request_id"].s()) {
                    token.cancel();
                }
                return Ok(());
            }
            _ => {}
        }
        // Delegated requests share stdio with the lead. Their transcript is separate.
        if frame["parent_tool_use_id"].yes() {
            return Ok(());
        }
        if kind == "user" && self.steers.remove(frame["uuid"].s()) {
            if self.has_text && !self.call.compact {
                self.call.on_text("\n\n");
            }
            self.call.on_received(frame["uuid"].s());
            return Ok(());
        }

        let init = kind == "system" && frame["subtype"] == "init";
        if init {
            require(
                !matches!(
                    frame["permissionMode"].s(),
                    "bypassPermissions" | "auto" | "acceptEdits"
                ),
                "Claude Code did not start in manual approval mode.",
            )?;
        }
        if (init || kind == "result") && frame["session_id"].yes() {
            let id = frame["session_id"].s();
            require(
                !id.is_empty()
                    && (self.call.session_id.is_empty() || id == self.call.session_id)
                    && (self.session.is_empty() || id == self.session),
                "Claude Code returned an unexpected session.",
            )?;
            if self.session.is_empty() {
                self.session = id.to_owned();
                self.call.on_session(id);
            }
        }
        if init {
            self.steering = Some(self.call.on_steerable());
        }
        if kind == "system" && frame["subtype"] == "compact_boundary" {
            self.compaction(&frame["compact_metadata"]);
        }
        let assistant = kind == "assistant" && !frame["error"].yes();
        if assistant
            && !self.call.compact
            && let Some(tokens) = meter::context_size(&frame["message"]["usage"])
        {
            self.call.on_context(tokens);
        }
        self.update_usage(&frame);

        match kind {
            "user" => self.tool_results(&frame["message"]["content"]),
            "stream_event" => self.stream_event(&frame["event"])?,
            "assistant" if assistant && !self.streamed => {
                for block in frame["message"]["content"].rows() {
                    if block["type"] == "text" {
                        self.text(&block["text"]);
                    }
                }
            }
            "result" => {
                self.clear_pending();
                if success(&frame) {
                    if !self.has_text {
                        self.text(&frame["result"]);
                    }
                    // A steer sent at the end of one response may open the next loop.
                    if !self.steers.is_empty() {
                        return Ok(());
                    }
                }
                self.result = frame;
                self.steers.clear();
                self.steering = None;
            }
            _ => require(!frame.is_null(), "Invalid Claude Code stream.")?,
        }
        Ok(())
    }

    fn compaction(&mut self, metadata: &Value) {
        let mut compacted = json!({});
        if let Some(before) = meter::token_count(&metadata["pre_tokens"]) {
            compacted["before"] = json!(before);
        }
        if let Some(after) = meter::token_count(&metadata["post_tokens"]) {
            compacted["after"] = json!(after);
            if !self.call.compact {
                self.call.on_context(after);
            }
        }
        if let Some(trigger) = metadata.get("trigger") {
            compacted["trigger"] = trigger.clone();
        }
        if self.call.compact {
            self.compacted = Some(compacted);
        } else {
            self.call.on_compacted(compacted);
        }
    }

    fn update_usage(&mut self, frame: &Value) {
        let result = frame["type"] == "result";
        let request = self.meter.update(frame);
        if request.is_none() && !result {
            return;
        }
        if let Some(request) = request {
            self.call.on_request(request);
        }
        let snapshot = self
            .meter
            .snapshot(if result { frame } else { &Value::Null });
        if snapshot.is_null() {
            return;
        }
        let usage = if self.earlier.is_null() {
            snapshot
        } else {
            crate::usage::combine(&[self.earlier.clone(), snapshot])
        };
        self.call.on_usage(usage.clone());
        if result {
            self.earlier = usage;
            self.meter = meter::Meter::default();
        }
    }

    fn tool_results(&mut self, content: &Value) {
        let mut finished = false;
        for block in content.rows() {
            let id = block["tool_use_id"].s();
            if block["type"] != "tool_result"
                || id.is_empty()
                || self.finished_tools.iter().any(|seen| seen == id)
            {
                continue;
            }
            if self.finished_tools.len() == 512 {
                self.finished_tools.pop_front();
            }
            self.finished_tools.push_back(id.to_owned());
            finished = true;
        }
        if finished {
            self.call.on_activity();
        }
    }

    fn stream_event(&mut self, event: &Value) -> Result<()> {
        require(!event.is_null(), "Invalid Claude Code stream.")?;
        match event["type"].s() {
            "message_start" => self.streamed = false,
            "content_block_start" if event["content_block"]["type"] == "tool_use" => {
                let name = event["content_block"].get("name").map(js_string);
                self.call.on_status(&format!(
                    "Using {}",
                    head(name.as_deref().unwrap_or("undefined"), 160)
                ));
            }
            "content_block_delta" => {
                let delta = &event["delta"];
                match delta["type"].s() {
                    "text_delta" => {
                        self.streamed = true;
                        self.text(&delta["text"]);
                    }
                    "thinking_delta" if !delta["thinking"].s().is_empty() => {
                        self.call.on_activity()
                    }
                    "input_json_delta" if !delta["partial_json"].s().is_empty() => {
                        self.call.on_activity()
                    }
                    _ => {}
                }
            }
            _ => {}
        }
        Ok(())
    }
}

fn control_frame(id: &str, response: Value) -> Value {
    json!({
        "type": "control_response",
        "response": {"subtype": "success", "request_id": id, "response": response}
    })
}

fn deny(message: &str) -> Value {
    json!({"behavior": "deny", "message": message})
}

async fn permission(call: &Call, request: &Value) -> Value {
    let tool = request["tool_name"].s();
    let input = &request["input"];
    if tool == "AskUserQuestion" || (tool == "Skill" && input["skill"] == "question") {
        let questions = &input["questions"];
        if tool == "AskUserQuestion"
            && config::can_ask(call)
            && questions.is_array()
            && unique_questions(questions.rows())
            && let Some(answers) = questionnaire_answers(call, questions).await
        {
            return answers;
        }
        return deny(
            "Question skipped or unsupported. Do not retry a skipped question. For unsupported prompts use Storybench ask_creator or ask in plain text and finish this turn.",
        );
    }

    if !input.is_object()
        || !(1..=200).contains(&tool.len())
        || !tool
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
    {
        return deny("Storybench cannot answer this kind of request.");
    }
    let detail = serde_json::to_string_pretty(input).expect("JSON input serializes");
    if len(&detail) > 24_000 {
        return deny("This action is too large to review. Break it into smaller steps.");
    }
    // Never echo permission_suggestions, which can apply to future requests.
    if !call.compact
        && call
            .approve(json!({"title": format!("Allow Claude to use {tool}?"), "detail": detail}))
            .await
    {
        return json!({"behavior": "allow", "updatedInput": input});
    }
    deny("This action was not approved.")
}

fn unique_questions(questions: &[Value]) -> bool {
    let mut seen = HashSet::new();
    questions.iter().all(|q| match q.get("question") {
        Some(Value::Array(_) | Value::Object(_)) => true,
        value => seen.insert(value.map(Value::to_string)),
    })
}

async fn questionnaire_answers(call: &Call, questions: &Value) -> Option<Value> {
    if questions.rows().is_empty() {
        return None;
    }
    let mut answers = serde_json::Map::new();
    for q in questions.rows() {
        let question = q["question"]
            .as_str()
            .filter(|s| !s.trim_matches(config::whitespace).is_empty())?;
        let response = call.collect_answers(&json!([q])).await;
        let answer = questionnaire_answer(q, &response[0])?;
        answers.insert(question.to_owned(), json!(answer));
    }
    Some(json!({
        "behavior": "allow",
        "updatedInput": {"questions": questions, "answers": answers}
    }))
}

fn questionnaire_answer(question: &Value, response: &Value) -> Option<String> {
    let values: Vec<&str> = response
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()?;
    let multiple = question["multiple"] == true || question["multiSelect"] == true;
    if values.is_empty()
        || (!multiple && values.len() > 1)
        || values.iter().any(|value| {
            value.trim_matches(config::whitespace).is_empty()
                || (question["custom"] == false
                    && !question["options"]
                        .rows()
                        .iter()
                        .any(|option| option["label"] == *value))
        })
    {
        return None;
    }
    Some(values.join(", "))
}

#[cfg(test)]
mod tests;
