use super::*;
use crate::usage;

const DIRECT: &str = "input_tokens";
const CACHED: &str = "cache_read_input_tokens";
const WRITE: &str = "cache_creation_input_tokens";
const OUTPUT: &str = "output_tokens";
const TOKEN_FIELDS: [&str; 4] = [DIRECT, CACHED, WRITE, OUTPUT];
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub(super) use crate::usage::count as token_count;

fn counts(tokens: &Value, model: &str, complete: bool) -> Value {
    let direct = json!(token_count(&tokens[DIRECT]));
    let cached = json!(token_count(&tokens[CACHED]));
    let write = json!(token_count(&tokens[WRITE]));
    let output = json!(token_count(&tokens[OUTPUT]));
    let uncached = usage::add(&[&direct, &write]);
    let input = usage::add(&[&uncached, &cached]);
    let total = usage::add(&[&input, &output]);
    usage::snapshot(
        &json!({
            "directInput": direct, "uncachedInput": uncached, "input": input,
            "cachedInput": cached, "cacheWrite": write, "output": output, "total": total
        }),
        model,
        complete,
    )
}

pub(super) fn context_size(usage: &Value) -> Option<u64> {
    let mut total = 0;
    for key in TOKEN_FIELDS {
        let field = &usage[key];
        if !field.is_null() {
            total += token_count(field)?;
        }
    }
    (1..=MAX_SAFE_INTEGER).contains(&total).then_some(total)
}

#[derive(Default)]
pub(super) struct Meter {
    indexes: HashMap<String, usize>,
    requests: Vec<RequestUsage>,
    streaming: String,
    default_model: String,
}

struct RequestUsage {
    at: i64,
    tokens: Value,
    model: String,
    speed: String,
    write_5m: u64,
}

impl RequestUsage {
    fn new() -> Self {
        Self {
            at: ms(),
            tokens: json!({}),
            model: String::new(),
            speed: String::new(),
            write_5m: 0,
        }
    }
}

impl Meter {
    pub(super) fn update(&mut self, frame: &Value) -> Option<Value> {
        match frame["type"].s() {
            "system" if frame["subtype"] == "init" => {
                self.default_model = frame["model"].s().into()
            }
            "assistant" if !frame["error"].yes() => {
                let message = &frame["message"];
                return self.remember(
                    message["id"].s(),
                    message["model"].s(),
                    &message["usage"],
                    false,
                );
            }
            "stream_event" => {
                let event = &frame["event"];
                match event["type"].s() {
                    "message_start" => {
                        let message = &event["message"];
                        let id = message["id"].s();
                        self.streaming = id.to_owned();
                        return self.remember(id, message["model"].s(), &message["usage"], false);
                    }
                    "message_delta" => {
                        let id = self.streaming.clone();
                        return self.remember(&id, "", &event["usage"], true);
                    }
                    "message_stop" => self.streaming.clear(),
                    _ => {}
                }
            }
            _ => {}
        }
        None
    }

    fn remember(
        &mut self,
        id: &str,
        model: &str,
        usage: &Value,
        include_output: bool,
    ) -> Option<Value> {
        if id.is_empty() {
            return None;
        }
        let index = *self.indexes.entry(id.to_owned()).or_insert_with(|| {
            self.requests.push(RequestUsage::new());
            self.requests.len() - 1
        });
        let request = &mut self.requests[index];
        if !model.is_empty() {
            request.model = model.to_owned();
        }
        for key in TOKEN_FIELDS {
            if (include_output || key != OUTPUT)
                && let Some(n) = token_count(&usage[key])
            {
                request.tokens[key] = json!(n);
            }
        }
        if usage["cache_creation"].yes() {
            request.write_5m =
                token_count(&usage["cache_creation"]["ephemeral_5m_input_tokens"]).unwrap_or(0);
        }
        if let Some(speed) = usage["speed"].as_str().filter(|s| *s != "standard") {
            request.speed = speed.to_owned();
        }
        if !usage.yes() {
            return None;
        }

        let tokens = |key| token_count(&request.tokens[key]).unwrap_or(0);
        let write = tokens(WRITE);
        let brief = write.min(request.write_5m);
        let mut data = json!({
            "key": id,
            "at": request.at,
            "input": tokens(DIRECT),
            "cached": tokens(CACHED),
            "write": brief,
            "write1h": write - brief,
            "output": tokens(OUTPUT)
        });
        if !request.speed.is_empty() {
            data["speed"] = json!(request.speed);
        }
        let model = if request.model.is_empty() {
            &self.default_model
        } else {
            &request.model
        };
        if !model.is_empty() {
            data["model"] = json!(model);
        }
        Some(data)
    }

    pub(super) fn snapshot(&self, result: &Value) -> Value {
        let observations: Vec<_> = self
            .requests
            .iter()
            .map(|r| counts(&r.tokens, &r.model, false))
            .collect();
        let observed = usage::combine(&observations);
        let model = if observed["models"].is_array() {
            ""
        } else {
            observed["model"].as_str().unwrap_or(&self.default_model)
        };
        let succeeded = success(result);
        let reported = counts(&result["usage"], model, succeeded);

        // modelUsage includes earlier turns in the session. Only result.usage
        // belongs to this loop, and failed turns can underreport streaming.
        if reported.is_null()
            || (!succeeded && TOKEN_FIELDS.iter().all(|k| !result["usage"][k].yes()))
        {
            return observed;
        }
        let count = |key: &str| {
            let reported = usage::count(&reported[key]);
            let streamed = usage::count(&observed[key]);
            if !succeeded && let (Some(a), Some(b)) = (reported, streamed) {
                return Some(a.max(b));
            }
            reported.or(streamed)
        };
        let mut snapshot = counts(
            &json!({
                DIRECT: count("directInput"), CACHED: count("cachedInput"),
                WRITE: count("cacheWrite"), OUTPUT: count("output")
            }),
            model,
            succeeded,
        );
        let partial: Vec<_> = observed["partial"]
            .rows()
            .iter()
            .filter(|key| reported[key.s()].is_null())
            .collect();
        if !partial.is_empty() {
            snapshot["partial"] = json!(partial);
        }
        snapshot.set("models", observed["models"].clone());
        snapshot
    }
}
