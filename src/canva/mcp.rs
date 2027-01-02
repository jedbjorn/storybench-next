use std::{
    collections::{HashMap, VecDeque},
    time::Duration,
};

use anyhow::{Result, anyhow, bail, ensure};
use reqwest::{Method, RequestBuilder, Response, StatusCode, header};
use serde_json::{Value, json};
use storybench_core::error;
use tokio::sync::mpsc;

use super::{http::Http, oauth, present, schema::Schemas, text};

const VERSION: &str = "2025-11-25";
const PROTOCOLS: &[&str] = &[
    VERSION,
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];
const RPC_TIMEOUT: Duration = Duration::from_secs(60);
const CALL_TIMEOUT: Duration = Duration::from_secs(90);

pub(super) async fn remote(http: &Http, data: &Value, input: &Value) -> Result<Value> {
    let endpoint = Endpoint {
        http: http.clone(),
        url: oauth::resource(data["custom"] == true),
        token: text(&data["tokens"]["access_token"]).to_owned(),
        session: None,
        version: None,
    };
    let mut rpc = Rpc {
        endpoint,
        next: 0,
        events: None,
    };
    rpc.initialize().await?;

    let mut tools = Vec::new();
    let mut schemas = Schemas::default();
    let mut validators = HashMap::new();
    let mut cursor = Value::Null;
    loop {
        let params = if present(&cursor) {
            json!({ "cursor": cursor })
        } else {
            json!({})
        };
        let page = rpc.request("tools/list", params, RPC_TIMEOUT).await?;
        ensure!(
            page.get("nextCursor").is_none_or(Value::is_string),
            "Invalid Canva tool list."
        );
        let items = page["tools"]
            .as_array()
            .filter(|items| {
                items.iter().all(|tool| {
                    tool["name"].is_string()
                        && tool["inputSchema"]["type"] == "object"
                        && tool.get("description").is_none_or(Value::is_string)
                })
            })
            .ok_or_else(|| anyhow!("Invalid Canva tool list."))?;
        // The SDK replaces its validators on each listTools page, while Canva
        // collects operation names across pages.
        validators.clear();
        for item in items {
            if let Some(output) = item.get("outputSchema") {
                validators.insert(text(&item["name"]).to_owned(), schemas.compile(output)?);
            }
        }
        tools.extend(items.iter().cloned());
        cursor = page["nextCursor"].clone();
        if !present(&cursor) || tools.len() >= 500 {
            break;
        }
    }
    ensure!(!tools.is_empty(), "Canva tools unavailable.");
    let operation = text(&input["operation"]);
    if operation.is_empty() {
        return Ok(Value::Array(
            tools.into_iter().map(|tool| tool["name"].clone()).collect(),
        ));
    }
    let Some(tool) = tools.iter().find(|tool| tool["name"] == operation) else {
        return Ok(
            json!({ "error": "Unknown Canva operation. List the available operations first." }),
        );
    };
    if !present(&input["parameters"]) {
        let mut schema = json!({ "inputSchema": tool["inputSchema"] });
        if let Some(description) = tool.get("description") {
            schema["description"] = description.clone();
        }
        return Ok(schema);
    }

    let result = rpc
        .request(
            "tools/call",
            json!({ "name": operation, "arguments": input["parameters"] }),
            CALL_TIMEOUT,
        )
        .await?;
    ensure!(
        result.is_object()
            && result.get("content").is_none_or(Value::is_array)
            && result.get("isError").is_none_or(Value::is_boolean)
            && result.get("structuredContent").is_none_or(Value::is_object),
        "Invalid Canva tool result."
    );
    if let Some(validator) = validators.get(operation) {
        let valid = match result.get("structuredContent") {
            Some(content) => schemas.matches(validator, content),
            None => result["isError"] == true,
        };
        ensure!(valid, "Invalid Canva structured tool result.");
    }
    let mut result = result;
    if result.get("content").is_none() {
        result["content"] = json!([]);
    }
    Ok(result)
}

#[derive(Clone)]
struct Endpoint {
    http: Http,
    url: &'static str,
    token: String,
    session: Option<header::HeaderValue>,
    version: Option<String>,
}

impl Endpoint {
    fn request(&self, method: Method) -> Result<RequestBuilder> {
        let accept = if method == Method::GET {
            "text/event-stream"
        } else {
            "application/json, text/event-stream"
        };
        let mut request = self
            .http
            .request(method, self.url)?
            .header(header::ACCEPT, accept)
            .bearer_auth(&self.token);
        if let Some(session) = &self.session {
            request = request.header("MCP-Session-Id", session);
        }
        if let Some(version) = &self.version {
            request = request.header("MCP-Protocol-Version", version);
        }
        Ok(request)
    }

    async fn post(&self, message: &Value) -> Result<Response> {
        let response = self
            .http
            .send(self.request(Method::POST)?.json(message))
            .await?;
        check_response(&response)?;
        Ok(response)
    }

    async fn events(&self, last_id: Option<&str>) -> Result<Response> {
        let mut request = self.request(Method::GET)?;
        if let Some(id) = last_id.filter(|id| !id.is_empty()) {
            request = request.header("Last-Event-ID", id);
        }
        self.http.send(request).await
    }

    async fn reply(&self, message: &Value) -> Result<()> {
        if let (Some(method), Some(id)) = (message["method"].as_str(), message.get("id")) {
            let response = if method == "ping" {
                json!({ "jsonrpc": "2.0", "id": id, "result": {} })
            } else {
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } })
            };
            self.post(&response).await?;
        }
        Ok(())
    }
}

struct Rpc {
    endpoint: Endpoint,
    next: u64,
    events: Option<Events>,
}

impl Rpc {
    async fn initialize(&mut self) -> Result<()> {
        let reply = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "Storybench", "version": "1" }
                }),
                RPC_TIMEOUT,
            )
            .await?;
        let version = text(&reply["protocolVersion"]);
        ensure!(
            PROTOCOLS.contains(&version)
                && reply["capabilities"]["tools"].is_object()
                && reply["serverInfo"]["name"].is_string()
                && reply["serverInfo"]["version"].is_string(),
            "Invalid Canva MCP initialization response."
        );
        self.endpoint.version = Some(version.to_owned());
        let reply = tokio::time::timeout(
            RPC_TIMEOUT,
            self.endpoint.post(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/initialized"
            })),
        )
        .await??;
        if reply.status() == StatusCode::ACCEPTED {
            self.events = Some(Events::start(self.endpoint.clone()));
        }
        Ok(())
    }

    async fn request(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let id = self.next;
        self.next += 1;
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        tokio::time::timeout(timeout, async {
            let response = self.endpoint.post(&message).await?;
            if let Some(session) = response.headers().get("MCP-Session-Id") {
                self.endpoint.session = Some(session.clone());
            }
            if response.status() == StatusCode::ACCEPTED {
                let events = self
                    .events
                    .as_mut()
                    .ok_or_else(|| anyhow!("No Canva event stream."))?;
                while let Some(message) = events.inbox.recv().await {
                    if let Some(result) = response_result(&message, id) {
                        return result;
                    }
                }
                bail!("Canva event stream ended early.");
            }

            match media_type(&response) {
                kind if kind.eq_ignore_ascii_case("application/json") => {
                    let message: Value = response.json().await?;
                    if let Some(batch) = message.as_array() {
                        return batch
                            .iter()
                            .find_map(|value| response_result(value, id))
                            .unwrap_or_else(|| Err(anyhow!("No matching Canva response.")));
                    }
                    response_result(&message, id)
                        .unwrap_or_else(|| Err(anyhow!("No matching Canva response.")))
                }
                kind if kind.eq_ignore_ascii_case("text/event-stream") => {
                    self.stream_result(response, id).await
                }
                _ => Err(anyhow!("Unexpected Canva response content type.")),
            }
        })
        .await?
    }

    async fn stream_result(&self, mut response: Response, id: u64) -> Result<Value> {
        let mut stream = Sse::default();
        for attempt in 0..=2 {
            if attempt > 0 {
                tokio::time::sleep(stream.retry_delay(attempt - 1)).await;
                let resumed = self.endpoint.events(stream.last_id.as_deref()).await;
                let Ok(resumed) = resumed else { continue };
                // This stream belongs to a submitted request. A failed
                // continuation cannot authorize replaying its tool call.
                if !resumed.status().is_success()
                    || !media_type(&resumed).eq_ignore_ascii_case("text/event-stream")
                {
                    continue;
                }
                response = resumed;
                stream.restart();
            }
            while let Ok(Some(message)) = stream.next(&mut response).await {
                if let Some(result) = response_result(&message, id) {
                    return result;
                }
                let _ = self.endpoint.reply(&message).await;
            }
            if stream.last_id.is_none() {
                break;
            }
        }
        bail!("Canva event stream ended early.");
    }
}

struct Events {
    inbox: mpsc::Receiver<Value>,
    task: tokio::task::JoinHandle<()>,
}

impl Events {
    fn start(endpoint: Endpoint) -> Self {
        let (sender, inbox) = mpsc::channel(16);
        let task = tokio::spawn(async move {
            let mut stream = Sse::default();
            for attempt in 0..=2 {
                if let Ok(mut response) = endpoint.events(stream.last_id.as_deref()).await {
                    if !response.status().is_success()
                        || !media_type(&response).eq_ignore_ascii_case("text/event-stream")
                    {
                        return;
                    }
                    while let Ok(Some(message)) = stream.next(&mut response).await {
                        if message["method"].is_string() {
                            let _ = endpoint.reply(&message).await;
                        } else if sender.send(message).await.is_err() {
                            return;
                        }
                    }
                }
                if attempt < 2 {
                    tokio::time::sleep(stream.retry_delay(attempt)).await;
                    stream.restart();
                }
            }
        });
        Self { inbox, task }
    }
}

impl Drop for Events {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn check_response(response: &Response) -> Result<()> {
    let status = response.status();
    if !status.is_success() {
        return Err(error(status.as_u16(), "Canva MCP request failed."));
    }
    Ok(())
}

fn media_type(response: &Response) -> &str {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .unwrap_or_default()
}

fn response_result(message: &Value, id: u64) -> Option<Result<Value>> {
    if message["jsonrpc"] != "2.0"
        || message["id"].as_u64() != Some(id)
        || message["method"].is_string()
    {
        return None;
    }
    if let Some(result) = message.get("result") {
        return Some(Ok(result.clone()));
    }
    if message["error"]["code"] == 401 {
        return Some(Err(error(401, "Canva MCP authorization expired.")));
    }
    Some(Err(anyhow!("Canva MCP request failed.")))
}

#[derive(Default)]
struct Sse {
    line: Vec<u8>,
    data: Vec<u8>,
    event: Vec<u8>,
    last_id: Option<String>,
    retry: Option<Duration>,
    messages: VecDeque<Value>,
    after_cr: bool,
    first_line: bool,
}

impl Sse {
    async fn next(&mut self, response: &mut Response) -> Result<Option<Value>> {
        while self.messages.is_empty() {
            let Some(chunk) = response.chunk().await? else {
                return Ok(None);
            };
            for byte in chunk {
                if self.after_cr {
                    self.after_cr = false;
                    if byte == b'\n' {
                        continue;
                    }
                }
                if byte == b'\n' || byte == b'\r' {
                    self.after_cr = byte == b'\r';
                    self.parse_line();
                    self.line.clear();
                } else {
                    self.line.push(byte);
                }
            }
        }
        Ok(self.messages.pop_front())
    }

    fn parse_line(&mut self) {
        let line = if self.first_line {
            &self.line
        } else {
            self.first_line = true;
            self.line
                .strip_prefix(b"\xef\xbb\xbf")
                .unwrap_or(&self.line)
        };
        if line.is_empty() {
            if (self.event.is_empty() || self.event == b"message")
                && let Ok(message) = serde_json::from_slice(&self.data)
            {
                self.messages.push_back(message);
            }
            self.data.clear();
            self.event.clear();
            return;
        }
        let (field, value) = match line.iter().position(|byte| *byte == b':') {
            Some(index) => (&line[..index], &line[index + 1..]),
            None => (line, &[][..]),
        };
        let value = value.strip_prefix(b" ").unwrap_or(value);
        match field {
            b"data" => {
                self.data.extend_from_slice(value);
                self.data.push(b'\n');
            }
            b"event" => self.event = value.to_vec(),
            b"id" if !value.contains(&0) => {
                self.last_id = String::from_utf8(value.to_vec())
                    .ok()
                    .filter(|id| !id.is_empty());
            }
            b"retry" if value.iter().all(u8::is_ascii_digit) => {
                if let Ok(delay) = String::from_utf8_lossy(value).parse() {
                    self.retry = Some(Duration::from_millis(delay));
                }
            }
            _ => {}
        }
    }

    fn retry_delay(&self, attempt: u32) -> Duration {
        self.retry.unwrap_or(Duration::from_millis(
            1000 * 3u64.pow(attempt) / 2u64.pow(attempt),
        ))
    }

    fn restart(&mut self) {
        *self = Self {
            last_id: self.last_id.take(),
            retry: self.retry,
            ..Self::default()
        };
    }
}
