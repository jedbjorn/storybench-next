use super::*;

const UNSUPPORTED: &str = "No user answer or approval was provided. For ordinary questions use Storybench ask_creator or ask in plain text starting with \"Question for you:\" and end this turn. Never request secrets or substitute a reply for tool approval.";
const SKIPPED: &str = "No user answer or approval was provided. If the answer is necessary, ask in a final message beginning \"Question for you:\" and end this turn.";
const SECRET: &str = "Do not ask for secrets here. No user answer or approval was provided. If setup is required, ask the creator to complete it in the CLI and end this turn.";

pub(super) fn unsupported(id: &Value, message: &str) -> Value {
    json!({"id":id,"error":{"code":-32601,"message":message}})
}

pub(super) fn dynamic_call(id: &Value) -> Value {
    json!({"id":id,"result":{"success":false,"contentItems":[{"type":"inputText","text":UNSUPPORTED}]}})
}

pub(super) struct Request {
    id: Value,
    method: String,
    params: Value,
    item: Option<Value>,
    current: bool,
}

impl Request {
    pub(super) fn new(message: &Value, item: Option<&Value>, current: bool) -> Self {
        Self {
            id: message["id"].clone(),
            method: message["method"].s().into(),
            params: message["params"].clone(),
            item: item.cloned(),
            current,
        }
    }

    pub(super) async fn answer(self, call: Option<&Call>) -> Value {
        let call = call.filter(|_| self.current);
        let item = self.item.as_ref().unwrap_or(&Value::Null);
        let result = match self.method.as_str() {
            "item/tool/call" => return dynamic_call(&self.id),
            "item/tool/requestUserInput" => questions(&self.params, call).await,
            "item/commandExecution/requestApproval" => {
                decide(command(&self.params, item), call).await
            }
            "item/fileChange/requestApproval" => {
                decide(file_changes(&self.params, item), call).await
            }
            "mcpServer/elicitation/request" => {
                let prompt = elicitation(&self.params);
                let supported = prompt.is_some();
                let allowed = approve(prompt, call).await;
                json!({
                    "action": if allowed {"accept"} else {"decline"},
                    "content": if allowed {json!({})} else {Value::Null},
                    "_meta": if supported {Value::Null} else {json!({"message":UNSUPPORTED})}
                })
            }
            "item/permissions/requestApproval" => json!({"permissions":{},"scope":"turn"}),
            "execCommandApproval" | "applyPatchApproval" => json!({"decision":"abort"}),
            _ => return unsupported(&self.id, UNSUPPORTED),
        };
        json!({"id":self.id,"result":result})
    }
}

fn question_input(q: &Value) -> Option<Value> {
    let title = if q["header"].yes() {
        q["header"].clone()
    } else {
        json!("Question from Codex")
    };
    let options = if q["options"].is_null() {
        json!([])
    } else {
        q["options"].clone()
    };
    let input = json!({"title":title,"prompt":q["question"],"choices":options,"multiple":false});
    if !crate::questions::valid_question(&input) {
        return None;
    }
    let choices: Vec<_> = input["choices"]
        .rows()
        .iter()
        .map(|option| {
            let mut choice = option.only(&["label", "description"]);
            choice["label"] = json!(option["label"].s().trim_matches(js_whitespace));
            choice
        })
        .collect();
    Some(
        json!({"title":input["title"].s().trim_matches(js_whitespace),"prompt":input["prompt"].s().trim_matches(js_whitespace),"choices":choices,"multiple":false}),
    )
}

async fn questions(params: &Value, call: Option<&Call>) -> Value {
    let call = call.filter(|call| call.can_ask() && !arc_tools(&call.mcp));
    let mut answers = serde_json::Map::new();
    for q in params["questions"].rows() {
        let id = q["id"].s();
        if id.is_empty() || answers.contains_key(id) {
            continue;
        }
        let mut reply = json!([UNSUPPORTED]);
        if q["isSecret"].yes() {
            reply = json!([SECRET]);
        } else if let Some(call) = call.filter(|call| !call.cancel.is_cancelled())
            && let Some(input) = question_input(q)
        {
            reply = json!([SKIPPED]);
            let result = call.ask(input).await;
            if result.rows().len() == 1 && !result[0].s().is_empty() {
                reply = result;
            }
        }
        answers.insert(id.to_owned(), json!({"answers":reply}));
    }
    json!({"answers":answers})
}

fn prompt(title: &str, lines: impl IntoIterator<Item = String>) -> Value {
    let detail = lines
        .into_iter()
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if detail.is_empty() || len(&detail) > 24000 || len(title) > 240 {
        return Value::Null;
    }
    json!({"title":title,"detail":detail})
}

fn display(value: &Value) -> String {
    if !value.yes() {
        String::new()
    } else if let Some(text) = value.as_str() {
        text.to_owned()
    } else {
        value.to_string()
    }
}

fn command(p: &Value, item: &Value) -> Option<Value> {
    let decisions = &p["availableDecisions"];
    if (!decisions.is_null() && !decisions.rows().iter().any(|choice| choice == "accept"))
        || (p["kind"].yes() && !matches!(p["kind"].s(), "command" | "humanCommand"))
    {
        return None;
    }
    let network = &p["networkApprovalContext"];
    if network.yes() {
        if network["host"].s().is_empty() || network["protocol"].s().is_empty() {
            return None;
        }
        return Some(prompt(
            "Allow this network destination?",
            [
                network.to_string(),
                display(&p["reason"]),
                "Codex may group pending requests to the same destination.".into(),
            ],
        ));
    }
    let command = if p["command"].is_null() {
        item["command"].s()
    } else {
        p["command"].s()
    };
    if command.is_empty() {
        return None;
    }
    let cwd = if p["cwd"].yes() {
        &p["cwd"]
    } else {
        &item["cwd"]
    };
    let extra = &p["additionalPermissions"];
    Some(prompt(
        "Run this command once?",
        [
            command.into(),
            display(cwd),
            display(&p["reason"]),
            if extra.yes() {
                extra.to_string()
            } else {
                String::new()
            },
        ],
    ))
}

fn file_changes(p: &Value, item: &Value) -> Option<Value> {
    let changes = item["changes"].rows();
    if item["type"] != "fileChange" || changes.is_empty() || !p["grantRoot"].is_null() {
        return None;
    }
    let mut lines = Vec::with_capacity(changes.len() + 1);
    for change in changes {
        let kind = change.get("kind").map(Value::to_string).unwrap_or_default();
        lines.push(format!(
            "{kind}\n{}\n{}",
            display(&change["path"]),
            display(&change["diff"])
        ));
    }
    lines.push(display(&p["reason"]));
    Some(prompt("Apply these file changes once?", lines))
}

fn elicitation(p: &Value) -> Option<Value> {
    let schema = &p["requestedSchema"];
    if p["mode"] != "form"
        || p["serverName"].s().is_empty()
        || p["message"].s().is_empty()
        || schema["type"] != "object"
        || !schema["properties"]
            .as_object()
            .is_some_and(|properties| properties.is_empty())
        || !schema["required"].rows().is_empty()
        || !schema["required"].s().is_empty()
    {
        return None;
    }
    Some(prompt(
        "Allow one MCP request?",
        [p["serverName"].s().into(), p["message"].s().into()],
    ))
}

async fn approve(prompt: Option<Value>, call: Option<&Call>) -> bool {
    if let (Some(call), Some(prompt)) = (call, prompt)
        && !prompt.is_null()
    {
        return call.approve(prompt).await;
    }
    false
}

async fn decide(prompt: Option<Value>, call: Option<&Call>) -> Value {
    let accepted = approve(prompt, call).await;
    json!({"decision":if accepted {"accept"} else {"decline"}})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_command_diff_and_empty_elicitation_are_representable() {
        let cmd = json!({"command":"echo sample","cwd":"/production"});
        assert_eq!(
            command(&json!({}), &cmd).unwrap()["detail"],
            "echo sample\n/production"
        );
        assert!(command(&json!({"availableDecisions":["acceptForSession"]}), &cmd).is_none());
        let huge = json!({"command":"🎬".repeat(12001)});
        assert!(command(&huge, &cmd).unwrap().is_null());
        let network = json!({"networkApprovalContext":{"host":"example.test","protocol":"https"},"reason":"Export"});
        assert_eq!(
            command(&network, &cmd).unwrap()["title"],
            "Allow this network destination?"
        );
        let edit = json!({"type":"fileChange","changes":[{"path":"deck.txt","kind":{"type":"update"},"diff":"+Story"}]});
        assert_eq!(
            file_changes(&json!({}), &edit).unwrap()["detail"],
            "{\"type\":\"update\"}\ndeck.txt\n+Story"
        );
        assert!(file_changes(&json!({"grantRoot":"/elsewhere"}), &edit).is_none());
        let mut form = json!({"mode":"form","serverName":"storybench","message":"Save?","requestedSchema":{"type":"object","properties":{}}});
        assert_eq!(elicitation(&form).unwrap()["detail"], "storybench\nSave?");
        form["requestedSchema"]["properties"]["name"] = json!({"type":"string"});
        assert!(elicitation(&form).is_none());
    }

    #[tokio::test]
    async fn unsupported_requests_preserve_ids_and_protocol_shapes() {
        let question = json!({"id":"a","method":"item/tool/requestUserInput","params":{"questions":[
            {"id":"__proto__","isSecret":true},{"id":"__proto__","question":"Duplicate"},
            {"id":"plain","question":"Choose","options":[{"label":"suggestion"}]}
        ]}});
        let answer = Request::new(&question, None, false).answer(None).await;
        assert_eq!(answer["id"], "a");
        assert_eq!(
            answer["result"]["answers"]["__proto__"]["answers"][0],
            SECRET
        );
        assert_eq!(
            answer["result"]["answers"]["plain"]["answers"][0],
            UNSUPPORTED
        );
        for (method, result) in [
            (
                "item/permissions/requestApproval",
                json!({"permissions":{},"scope":"turn"}),
            ),
            ("execCommandApproval", json!({"decision":"abort"})),
            (
                "item/commandExecution/requestApproval",
                json!({"decision":"decline"}),
            ),
        ] {
            let request = json!({"id":42,"method":method,"params":{"command":"date"}});
            assert_eq!(
                Request::new(&request, None, false).answer(None).await,
                json!({"id":42,"result":result})
            );
        }
    }

    #[test]
    fn question_fields_are_trimmed_and_unknown_properties_are_removed() {
        let q = json!({"question":" Pick one ","options":[{"label":" Yes ","description":" Keep whitespace ","unknown":true}]});
        assert_eq!(
            question_input(&q).unwrap(),
            json!({
                "title":"Question from Codex","prompt":"Pick one","choices":[{"label":"Yes","description":" Keep whitespace "}],"multiple":false
            })
        );
        assert!(question_input(&json!({"question":"🎬".repeat(4001)})).is_none());
        assert!(
            question_input(
                &json!({"question":"hello","options":[{"label":"x","description":null}]})
            )
            .is_none()
        );
    }
}
