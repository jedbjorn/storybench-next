use super::*;
use service::Live;

pub(crate) fn is_question(text: &str) -> bool {
    text.trim_end_matches(js_whitespace).ends_with(['?', '？'])
        || text.split('\n').any(|line| {
            let line = line.trim_start_matches(js_whitespace);
            line.strip_prefix("**")
                .unwrap_or(line)
                .get(.."Question for you:".len())
                .is_some_and(|start| start.eq_ignore_ascii_case("Question for you:"))
        })
}
fn valid_text(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|text| {
        !text.trim_matches(js_whitespace).is_empty() && len(text.trim_matches(js_whitespace)) <= max
    })
}
pub(crate) fn valid_question(data: &Value) -> bool {
    valid_text(&data["prompt"], 8000)
        && (!data.has("title") || valid_text(&data["title"], 240))
        && (!data.has("multiple") || data["multiple"].is_boolean())
        && (!data.has("choices")
            || (data["choices"].is_array()
                && data["choices"].rows().len() <= 20
                && data["choices"].rows().iter().all(|c| {
                    valid_text(&c["label"], 512)
                        && (!c.has("description")
                            || c["description"].as_str().is_some_and(|s| len(s) <= 2000))
                })))
}
fn question(data: &Value, source: &str, limit: Duration) -> Option<Value> {
    if !valid_question(data) || (data.has("custom") && !data["custom"].is_boolean()) {
        return None;
    }
    let choices: Vec<Value> = data["choices"]
        .rows()
        .iter()
        .map(|c| {
            let mut result = json!({"label":c["label"].s().trim_matches(js_whitespace)});
            result.set("description", c["description"].clone());
            result
        })
        .collect();
    if data["custom"] == false && choices.is_empty() {
        return None;
    }
    Some(
        json!({"id":uuid(),"type":"question","title":data["title"].as_str().unwrap_or("Your input").trim_matches(js_whitespace),
        "prompt":data["prompt"].s().trim_matches(js_whitespace),"choices":choices,"multiple":data["multiple"]==true,"source":source,
        "custom":data["custom"]!=false,"expires":ms()+limit.as_millis() as i64}),
    )
}

fn answers(item: &Value, input: Option<&Value>) -> Result<Value> {
    if input == Some(&Value::Null) {
        return Ok(Value::Null);
    }
    let values = input.map(Json::rows).unwrap_or_default();
    let max = if item["multiple"] == true { 21 } else { 1 };
    require(
        (1..=max).contains(&values.len())
            && values.iter().all(|s| valid_text(s, 4000))
            && values
                .iter()
                .map(|s| len(s.s().trim_matches(js_whitespace)) + 1)
                .sum::<usize>()
                <= 12001,
        "Choose an answer or write a shorter reply.",
    )?;
    let mut list = vec![];
    for value in values {
        let value = value.s().trim_matches(js_whitespace);
        require(
            item["custom"] == true || item["choices"].rows().iter().any(|c| c["label"] == value),
            "Choose a listed answer.",
        )?;
        unique(&mut list, value);
    }
    Ok(json!(list))
}

pub(crate) struct Pending {
    pub item: Value,
    send: oneshot::Sender<Value>,
}
impl Pending {
    pub fn is_question(&self) -> bool {
        self.item["type"] == "question"
    }
    pub fn resolve(self, state: &mut Live, value: Value) {
        if self.is_question() {
            state.questions.push(
                json!({"prompt":self.item["prompt"],"answers":value,"source":self.item["source"]}),
            );
        }
        state.version += 1;
        let _ = self.send.send(value);
    }
}

impl Run {
    pub fn answer(&self, data: &Value) -> Result<()> {
        let mut state = self.live.lock();
        let question = data["action"] == "answer";
        check(
            state.pending.front().is_some_and(|first| {
                first.is_question() == question && first.item["id"] == data["request"]
            }) && data["turn"] == self.id,
            if question {
                "This question has expired."
            } else {
                "This request has expired."
            },
            409,
        )?;
        let value = if question {
            answers(&state.pending[0].item, data.get("answers"))?
        } else {
            json!(data["allow"] == true)
        };
        state
            .pending
            .pop_front()
            .unwrap()
            .resolve(&mut state, value);
        Ok(())
    }
    async fn request(&self, item: Value, cancel: &CancellationToken, limit: Duration) -> Value {
        let (send, recv) = oneshot::channel();
        let id = item["id"].s().to_string();
        {
            let mut state = self.live.lock();
            if state.pending.len() >= 12 || self.cancel.is_cancelled() || cancel.is_cancelled() {
                return Value::Null;
            }
            state.pending.push_back(Pending { item, send });
            state.version += 1;
        }
        // Also remove a pending item if the requesting MCP transport goes away.
        struct Guard<'a>(&'a Run, String);
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                let mut state = self.0.live.lock();
                if let Some(i) = state.pending.iter().position(|p| p.item["id"] == self.1) {
                    state
                        .pending
                        .remove(i)
                        .unwrap()
                        .resolve(&mut state, Value::Null)
                }
            }
        }
        let _guard = Guard(self, id);
        tokio::select! {
            answer=recv=>answer.unwrap_or_default(),
            _=cancel.cancelled()=>Value::Null,
            _=self.cancel.cancelled()=>Value::Null,
            _=tokio::time::sleep(limit)=>Value::Null
        }
    }
    pub async fn ask(
        &self,
        data: &Value,
        cancel: &CancellationToken,
        source: &str,
        seconds: u64,
    ) -> Value {
        let limit = Duration::from_secs(seconds);
        let Some(item) = question(data, source, limit) else {
            return Value::Null;
        };
        self.request(item, cancel, limit).await
    }
    pub async fn approve(
        &self,
        data: &Value,
        cancel: &CancellationToken,
        source: &str,
        tool: bool,
        seconds: u64,
    ) -> bool {
        if self.cancel.is_cancelled()
            || cancel.is_cancelled()
            || data["title"].s().trim_matches(js_whitespace).is_empty()
            || !data["detail"].is_string()
            || len(data["detail"].s()) > 24000
        {
            return false;
        }
        let mut title = data["title"].s().to_owned();
        if !source.is_empty() {
            title = format!("{source} · {title}")
        }
        if len(&title) > 240 {
            return false;
        }
        if tool && self.allow_tools {
            return true;
        }
        self.request(
            json!({"id":uuid(),"title":title,"detail":data["detail"]}),
            cancel,
            Duration::from_secs(seconds),
        )
        .await
            == true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn question_mark_or_explicit_marker_pauses_the_queue() {
        for text in [
            "Ready？\u{feff}",
            "Question for you: choose",
            "Done.\n  **QUESTION FOR YOU:** Choose",
        ] {
            assert!(is_question(text));
        }
        for text in [
            "Done.",
            "Earlier question for you: ignored",
            "Question? Answered.",
            "****Question for you: ignored",
        ] {
            assert!(!is_question(text));
        }
        let item = question(&json!({"prompt":"\u{feff}Pick a title\u{85}","choices":[{"label":"\u{feff}Video "}],"custom":false}), "", Duration::from_secs(1)).unwrap();
        assert_eq!(item["prompt"], "Pick a title\u{85}");
        assert_eq!(
            answers(&item, Some(&json!([" \u{feff}Video"]))).unwrap(),
            json!(["Video"])
        );
    }
}
