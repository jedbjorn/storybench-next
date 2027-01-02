use super::{Api, Call, Json, Launcher, Notice, identifier};
use crate::{js_whitespace, key_proxy::Overlay};
use anyhow::Result;
use serde_json::{Map, Value, json};

const NATIVE_TOOLS: &[&str] = &[
    "shell",
    "edit",
    "read",
    "glob",
    "grep",
    "list",
    "webfetch",
    "websearch",
    "codesearch",
    "browser",
    "skill",
    "external_directory",
    "classify",
    "generate_*",
    "opencode_*",
];

pub(super) struct LaunchRules(Vec<&'static str>);

impl LaunchRules {
    pub(super) fn new(mcp: bool, ask: bool, administrative: bool) -> Self {
        let mut actions = Vec::new();
        if !ask {
            actions.push("question");
        }
        // Desktop presets own worker routing. OpenCode automations run beyond
        // the lifetime of the launch.
        if mcp {
            actions.extend(["subagent", "automation_*"]);
        }
        if administrative {
            actions.extend_from_slice(NATIVE_TOOLS);
        }
        Self(actions)
    }

    pub(super) fn session(&self) -> Vec<Value> {
        self.0
            .iter()
            .map(|action| {
                json!({
                    "action": action, "resource": "*", "effect": "deny"
                })
            })
            .collect()
    }
}

fn object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

pub(super) fn proxy_env(index: usize) -> (String, String) {
    (
        format!("STORYBENCH_OPENCODE_PROXY_TOKEN_{index}"),
        format!("STORYBENCH_OPENCODE_PROXY_URL_{index}"),
    )
}

fn section<'a>(
    parent: &'a mut Map<String, Value>,
    name: &str,
) -> Result<&'a mut Map<String, Value>> {
    parent
        .entry(name)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| Notice::new("Check your OpenCode provider settings.").into())
}

fn managed_provider(
    config: &mut Map<String, Value>,
    overlay: &Overlay,
    index: usize,
) -> Result<()> {
    let id = overlay.provider.as_str();
    let ollama = id == "ollama-cloud";
    let (token, url) = proxy_env(index);
    // When both spellings occur in one OPENCODE_CONFIG_CONTENT, a new V2
    // block can hide a legacy provider's models. Update its own spelling.
    let legacy = config.get("provider").and_then(|v| v.get(id)).is_some();
    let native = !legacy || config.get("providers").and_then(|v| v.get(id)).is_some();
    for (enabled, providers, settings) in [
        (legacy, "provider", "options"),
        (native, "providers", "settings"),
    ] {
        if !enabled {
            continue;
        }
        let provider = section(section(config, providers)?, id)?;
        if !ollama && !overlay.models.is_empty() && providers == "providers" {
            provider
                .entry("package")
                .or_insert_with(|| json!("@opencode/ai/providers/openai-compatible"));
        }
        let options = section(provider, settings)?;
        options.insert("apiKey".into(), json!(format!("{{env:{token}}}")));
        options.insert("baseURL".into(), json!(format!("{{env:{url}}}")));
        if ollama || !overlay.models.is_empty() {
            let models = section(provider, "models")?;
            let flash = ollama.then_some("deepseek-v4.1-flash:latest");
            for name in overlay.models.iter().map(String::as_str).chain(flash) {
                // OpenCode 2 merges the empty declaration with its native
                // profile, keeping names, limits, variants and defaults.
                models.entry(name).or_insert_with(|| json!({}));
            }
        }
    }
    Ok(())
}

pub(super) fn configuration(
    launcher: &Launcher,
    mcp: &Value,
    rules: &LaunchRules,
    overlays: &[Overlay],
) -> Result<String> {
    let source = launcher
        .env
        .get("OPENCODE_CONFIG_CONTENT")
        .map(String::as_str)
        .filter(|text| !text.is_empty())
        .unwrap_or("{}");
    let mut config: Map<String, Value> = serde_json::from_str::<Value>(source)
        .ok()
        .and_then(|value| match value {
            Value::Object(object) => Some(object),
            _ => None,
        })
        .ok_or_else(|| {
            anyhow::anyhow!(
                "Expected JSON in OPENCODE_CONFIG_CONTENT. Check your OpenCode configuration."
            )
        })?;
    config.shift_remove("server");
    for (index, overlay) in overlays.iter().enumerate() {
        managed_provider(&mut config, overlay, index)?;
    }
    let mut servers = config.get("mcp").map(object).unwrap_or_default();
    let has_native_servers = servers
        .get("servers")
        .is_some_and(|value| value.is_object() || value.is_array());
    let has_legacy_servers = servers
        .keys()
        .any(|key| key != "servers" && key != "timeout");
    let native_permissions = config.get("permissions").is_some_and(Value::is_array);
    let native_rules =
        native_permissions || (!config.contains_key("permission") && has_native_servers);
    let native_servers = has_native_servers || (!has_legacy_servers && native_permissions);

    // Permission order matters. OpenCode uses the last matching rule.
    if native_rules {
        let mut existing = config
            .get("permissions")
            .map(Value::rows)
            .unwrap_or_default()
            .to_vec();
        existing.retain(|rule| !rules.0.contains(&rule["action"].s()));
        existing.extend(rules.session());
        config.insert("permissions".into(), Value::Array(existing));
    } else if !rules.0.is_empty() {
        let mut existing = match config.get("permission") {
            Some(Value::String(effect)) => Map::from_iter([("*".into(), json!(effect))]),
            Some(value) => object(value),
            None => Map::new(),
        };
        for action in &rules.0 {
            let names: &[&str] = match *action {
                "shell" => &["bash", "shell"],
                "edit" => &["edit", "write", "apply_patch"],
                "subagent" => &["task"],
                _ => std::slice::from_ref(action),
            };
            for name in names {
                existing.shift_remove(*name);
                existing.insert((*name).into(), json!("deny"));
            }
        }
        config.insert("permission".into(), Value::Object(existing));
    }

    if mcp.yes() {
        let mut command = vec![mcp["command"].clone()];
        command.extend_from_slice(mcp["args"].rows());
        let mut server = json!({
            "type": "local",
            "command": command,
            "environment": mcp.get("env").cloned().unwrap_or_else(|| json!({})),
            "cwd": launcher.cwd,
        });
        if native_servers {
            server["disabled"] = json!(false);
            server["timeout"] =
                json!({ "startup": 3600000, "catalog": 3600000, "execution": 3600000 });
            let mut native = servers.get("servers").map(object).unwrap_or_default();
            native.insert("storybench".into(), server);
            servers.insert("servers".into(), Value::Object(native));
        } else {
            server["enabled"] = json!(true);
            server["timeout"] = json!(3600000);
            servers.insert("storybench".into(), server);
        }
        config.insert("mcp".into(), Value::Object(servers));
    }
    Ok(Value::Object(config).to_string())
}

struct Question {
    key: String,
    prompt: Value,
    min: f64,
    max: f64,
}

fn form_questions(form: &Value) -> Option<Vec<Question>> {
    let fields = form["fields"].as_array()?;
    if fields.is_empty() || fields.len() > 20 {
        return None;
    }
    let mut questions = Vec::with_capacity(fields.len());
    for field in fields {
        let key = field["key"].as_str()?;
        if field["hidden"].yes()
            || field["when"]
                .as_array()
                .is_some_and(|when| !when.is_empty())
            || field["when"].as_str().is_some_and(|when| !when.is_empty())
            || field["when"]["length"].yes()
        {
            return None;
        }
        let multiple = field["type"] == "multiselect";
        if !multiple
            && (field["type"] != "string"
                || ["format", "pattern", "minLength", "maxLength"]
                    .iter()
                    .any(|&name| field[name].yes()))
        {
            return None;
        }
        let options = if field["options"].is_null() {
            &[][..]
        } else {
            field["options"].as_array()?.as_slice()
        };
        if (multiple && options.is_empty())
            || !options
                .iter()
                .all(|option| option["label"].is_string() && option["value"].is_string())
        {
            return None;
        }
        let custom = field["custom"] == true || (options.is_empty() && field["custom"] != false);
        let min = if multiple {
            selection_limit(&field["minItems"], 1.)
        } else {
            1.
        };
        let max = if multiple {
            selection_limit(&field["maxItems"], f64::INFINITY)
        } else {
            1.
        };
        if !(min <= max && max >= 1.) || (!custom && min > options.len() as f64) {
            return None;
        }
        let limit = if !multiple || (min <= 1. && !max.is_finite()) {
            String::new()
        } else if min == max {
            format!(" (choose {min})")
        } else if max.is_finite() {
            format!(" (choose {min}–{max})")
        } else {
            format!(" (choose at least {min})")
        };
        let header = if field["title"].yes() {
            &field["title"]
        } else {
            &form["title"]
        };
        let description = if field["description"].yes() {
            &field["description"]
        } else {
            &field["title"]
        };
        let mut prompt = json!({
            "header": header,
            "question": format!("{}{limit}", description.s()),
            "options": options,
            "multiple": multiple,
        });
        if !custom {
            prompt["custom"] = json!(false);
        }
        questions.push(Question {
            key: key.to_owned(),
            prompt,
            min,
            max,
        });
    }
    Some(questions)
}

fn selection_limit(value: &Value, fallback: f64) -> f64 {
    match value {
        Value::Null => fallback,
        Value::Bool(value) => {
            if *value {
                1.
            } else {
                0.
            }
        }
        Value::String(value) if value.trim_matches(js_whitespace).is_empty() => 0.,
        Value::String(value) => value
            .trim_matches(js_whitespace)
            .parse()
            .unwrap_or(f64::NAN),
        _ => value.as_f64().unwrap_or(f64::NAN),
    }
}

fn form_answer(questions: &[Question], answers: &Value) -> Option<Value> {
    let answers = answers
        .as_array()
        .filter(|answers| answers.len() == questions.len())?;
    let mut reply = Map::new();
    for (question, values) in questions.iter().zip(answers) {
        let values = values.as_array()?;
        let count = values.len() as f64;
        if count < question.min || count > question.max {
            return None;
        }
        let options = question.prompt["options"].rows();
        let native = |label: &Value| {
            options
                .iter()
                .find(|option| option["label"] == *label)
                .map_or_else(|| label.clone(), |option| option["value"].clone())
        };
        let answer = if question.prompt["multiple"] == true {
            Value::Array(values.iter().map(native).collect())
        } else {
            native(values.first()?)
        };
        reply.insert(question.key.clone(), answer);
    }
    Some(json!({ "answer": reply }))
}

fn settled(error: &anyhow::Error) -> bool {
    matches!(Notice::status(error), Some(404 | 409))
}

fn ignore_settled(result: Result<Value>) -> Result<()> {
    match result {
        Err(error) if !settled(&error) => Err(error),
        _ => Ok(()),
    }
}

fn check_cancel(call: &Call) -> Result<()> {
    if call.cancel.is_cancelled() {
        return Err(super::cancelled());
    }
    Ok(())
}

pub(super) async fn answer_form(form: &Value, api: &Api, call: &Call) -> Result<()> {
    let session = identifier(form["sessionID"].s())?;
    let id = identifier(form["id"].s())?;
    let path = format!("/api/session/{session}/form/{id}");
    let answer = if let Some(questions) = form_questions(form) {
        let prompts = Value::Array(
            questions
                .iter()
                .map(|question| question.prompt.clone())
                .collect(),
        );
        let answers = call.collect_answers(&prompts).await;
        form_answer(&questions, &answers)
    } else {
        None
    };
    check_cancel(call)?;
    if let Some(answer) = answer {
        match api.post(&format!("{path}/reply"), &answer).await {
            Ok(_) => return Ok(()),
            Err(error) if !settled(&error) && Notice::status(&error) != Some(400) => {
                return Err(error);
            }
            Err(_) => {}
        }
    }
    let path = format!("{path}?message=The%20user%20skipped%20this%20question.");
    ignore_settled(api.delete(&path).await)
}

fn permission_question(props: &Value, can_ask: bool) -> Option<Value> {
    let action = props["action"]
        .as_str()
        .filter(|action| !action.trim_matches(js_whitespace).is_empty())?;
    let resources = props["resources"].as_array()?;
    if (action == "question" && !can_ask)
        || (action == "skill" && resources.iter().any(|resource| resource == "question"))
        || !resources.iter().all(Value::is_string)
    {
        return None;
    }
    let title = format!("Allow OpenCode to use {action} once?");
    let detail =
        serde_json::to_string_pretty(&props.only(&["resources", "metadata", "source"])).ok()?;
    if super::len(&title) > 240 || super::len(&detail) > 24000 {
        return None;
    }
    Some(json!({ "title": title, "detail": detail }))
}

pub(super) async fn permission(props: &Value, api: &Api, call: &Call) -> Result<()> {
    let session = identifier(props["sessionID"].s())?;
    let id = identifier(props["id"].s())?;
    let allow = match permission_question(props, call.can_ask()) {
        Some(question) => call.approve(question).await,
        None => false,
    };
    check_cancel(call)?;
    let body = if allow {
        json!({ "decision": "once" })
    } else {
        json!({ "decision": "reject", "message": "Storybench declined this request." })
    };
    ignore_settled(
        api.post(
            &format!("/api/session/{session}/permission/{id}/reply"),
            &body,
        )
        .await,
    )
}
