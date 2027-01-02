//! Line-delimited JSON-RPC. A single writer serializes replies and progress.
//! Requests run concurrently so a long render never blocks cancellation.
use super::{Session, string};
use anyhow::Result;
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::panic::AssertUnwindSafe;
use std::{collections::HashMap, sync::Arc};
use tokio::{
    io::{self, AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
};
use tokio_util::sync::CancellationToken;

fn response(id: &Value, result: Value) -> Value {
    json!({"result":result,"jsonrpc":"2.0","id":id})
}
fn failure(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
fn tool_error(message: String) -> Value {
    json!({"content":[{"type":"text","text":message}],"isError":true})
}
fn valid_id(id: &Value) -> bool {
    id.is_string()
        || id
            .as_f64()
            .is_some_and(|n| n.fract() == 0. && n.abs() <= 9007199254740991.)
}

// The SDK's stdio reader drops malformed envelopes before request handling.
// Only the outer JSON-RPC object is strict. Methods can extend params and _meta.
fn valid_envelope(req: &Value) -> bool {
    let Some(fields) = req.as_object() else {
        return false;
    };
    if req["jsonrpc"] != "2.0"
        || !req["method"].is_string()
        || !fields
            .keys()
            .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "method" | "params"))
        || !req.get("id").is_none_or(valid_id)
    {
        return false;
    }
    let Some(params) = req.get("params") else {
        return true;
    };
    params.is_object()
        && params.get("_meta").is_none_or(|meta| {
            meta.is_object()
                && meta.get("progressToken").is_none_or(valid_id)
                && meta
                    .get("io.modelcontextprotocol/related-task")
                    .is_none_or(|task| task["taskId"].is_string())
        })
}

fn initialize(session: &Session, p: &Value) -> Value {
    let version = match string(&p["protocolVersion"]) {
        v @ ("2025-06-18" | "2025-03-26" | "2024-11-05" | "2024-10-07") => v,
        _ => "2025-11-25",
    };
    json!({"protocolVersion":version,"capabilities":{"tools":{"listChanged":true}},
        "serverInfo":{"name":"storybench","version":env!("CARGO_PKG_VERSION")},"instructions":session.catalog.instructions})
}

fn request_errors(req: &Value) -> Vec<Value> {
    let method = string(&req["method"]);
    let mut issues = Vec::new();
    let mut check = |v: Option<&Value>, expected: &str, path: &[&str]| {
        let got = super::validate::received(v);
        if got != expected && !(got == "object" && expected == "record") {
            issues.push(
                json!({"expected":expected,"code":"invalid_type","path":path,
                "message":format!("Invalid input: expected {expected}, received {got}")}),
            );
        }
    };
    let Some(p) = req.get("params") else {
        if matches!(method, "initialize" | "tools/call") {
            check(None, "object", &["params"])
        }
        return issues;
    };
    match method {
        "initialize" => {
            check(
                p.get("protocolVersion"),
                "string",
                &["params", "protocolVersion"],
            );
            check(p.get("capabilities"), "object", &["params", "capabilities"]);
            check(p.get("clientInfo"), "object", &["params", "clientInfo"]);
            if p["clientInfo"].is_object() {
                for name in ["name", "version"] {
                    check(
                        p["clientInfo"].get(name),
                        "string",
                        &["params", "clientInfo", name],
                    )
                }
            }
        }
        "tools/list" if p.get("cursor").is_some() => {
            check(p.get("cursor"), "string", &["params", "cursor"])
        }
        "tools/call" => {
            // Valid tasks hit the capability error before method validation.
            // Malformed tasks are still part of the tools/call schema.
            if let Some(task) = p.get("task") {
                check(Some(task), "object", &["params", "task"]);
                if let Some(ttl) = task.get("ttl") {
                    check(Some(ttl), "number", &["params", "task", "ttl"]);
                }
            }
            check(p.get("name"), "string", &["params", "name"]);
            if p.get("arguments").is_some() {
                check(p.get("arguments"), "record", &["params", "arguments"])
            }
        }
        _ => {}
    }
    issues
}

enum Event {
    Progress(Value),
    Finished {
        key: String,
        seq: u64,
        answer: Value,
    },
}

type Active = HashMap<String, (u64, CancellationToken)>;

fn dispatch(
    session: &Arc<Session>,
    req: Value,
    seq: u64,
    active: &mut Active,
    events: &mpsc::UnboundedSender<Event>,
) -> Option<Value> {
    if !valid_envelope(&req) {
        return None;
    }
    let p = &req["params"];
    let method = string(&req["method"]);
    let Some(id) = req.get("id") else {
        if method == "notifications/cancelled"
            && let Some((_, token)) = active.get(&p["requestId"].to_string())
        {
            token.cancel()
        }
        return None;
    };
    if !matches!(method, "initialize" | "tools/list" | "tools/call" | "ping") {
        return Some(failure(id, -32601, "Method not found"));
    }
    if p["task"].is_object() && p["task"].get("ttl").is_none_or(Value::is_number) {
        return Some(failure(
            id,
            -32603,
            &format!("Server does not support task creation (required for {method})"),
        ));
    }
    let errors = request_errors(&req);
    if !errors.is_empty() {
        return Some(failure(
            id,
            -32603,
            &serde_json::to_string_pretty(&errors).unwrap(),
        ));
    }
    match method {
        "ping" => Some(response(id, json!({}))),
        "initialize" => Some(response(id, initialize(session, p))),
        "tools/list" => Some(response(id, json!({"tools":session.catalog.tools}))),
        _ => {
            let key = id.to_string();
            let cancel = CancellationToken::new();
            active.insert(key.clone(), (seq, cancel.clone()));
            let session = Arc::clone(session);
            let tx = events.clone();
            let done = events.clone();
            let worker = Arc::clone(&session.rpc);
            let progress_token = p["_meta"]["progressToken"].clone();
            let signal = cancel.clone();
            let progress = Arc::new(move |update: Value| {
                if signal.is_cancelled() {
                    return;
                }
                if update.is_null() {
                    worker.activity();
                    return;
                }
                if progress_token.is_null() {
                    return;
                }
                let mut params = json!({"progressToken":progress_token});
                if let Value::Object(event) = update {
                    params.as_object_mut().unwrap().extend(event)
                }
                let _ = tx.send(Event::Progress(
                    json!({"jsonrpc":"2.0","method":"notifications/progress","params":params}),
                ));
            });
            tokio::spawn(async move {
                let p = &req["params"];
                let args = p.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let call = session.call(string(&p["name"]), &args, cancel, progress);
                // Even if a peer panics, retire the pending request so that
                // the transport can finish draining when the client closes.
                let result = match AssertUnwindSafe(call).catch_unwind().await {
                    Ok(Ok(response)) => response,
                    Ok(Err(err)) => tool_error(err.to_string()),
                    Err(_) => tool_error("Internal error".to_owned()),
                };
                let _ = done.send(Event::Finished {
                    key,
                    seq,
                    answer: response(&req["id"], result),
                });
            });
            None
        }
    }
}

pub(super) async fn run(session: Arc<Session>) -> Result<()> {
    let mut input = BufReader::new(io::stdin()).lines();
    let mut out = io::stdout();
    let mut active = Active::new();
    let (events, mut results) = mpsc::unbounded_channel();
    let mut seq = 0;
    let mut eof = false;
    while !eof || !active.is_empty() {
        let message = tokio::select! {
            line=input.next_line(),if !eof=>{
                let Some(line)=line? else{eof=true;continue};
                seq+=1;
                serde_json::from_str(&line).ok().and_then(|req|
                    dispatch(&session,req,seq,&mut active,&events))
            }
            event=results.recv()=>match event{
                Some(Event::Progress(update))=>Some(update),
                Some(Event::Finished{key,seq,answer})=>{
                    if active.get(&key).is_some_and(|(current,_)|*current==seq){
                        let (_,token)=active.remove(&key).unwrap();
                        (!token.is_cancelled()).then_some(answer)
                    }else{None}
                }
                None=>break,
            }
        };
        if let Some(message) = message {
            let mut line = serde_json::to_vec(&message)?;
            line.push(b'\n');
            out.write_all(&line).await?;
            out.flush().await?;
        }
    }
    Ok(())
}
