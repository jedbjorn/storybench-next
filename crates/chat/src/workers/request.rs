use super::*;

fn valid_path(v: &Value) -> bool {
    (1..=2048).contains(&len(v.s())) && storybench_core::relative_path(v.s()).is_ok()
}
fn valid_text(v: &Value, max: usize) -> bool {
    (1..=max).contains(&len(v.s().trim_matches(js_whitespace)))
}
fn valid_field(v: &Value, max: usize) -> bool {
    valid_text(v, max)
        && !v
            .s()
            .trim_matches(js_whitespace)
            .chars()
            .any(|c| c.is_ascii_control())
}
fn valid_docs(v: &Value, min: usize) -> bool {
    (min..=3).contains(&v.rows().len())
        && v.rows()
            .iter()
            .all(|s| s.as_str().is_some_and(|s| len(s) <= 6000))
}
fn valid_agent_map(v: &Value) -> bool {
    v.fields(&["research", "design", "bulk", "review"])
        && v.as_object().unwrap().values().all(valid_agent)
}
fn iteration(v: &Value) -> bool {
    let name = Regex::new("^[a-z0-9][a-z0-9_-]{0,62}$").unwrap();
    let from = Regex::new("^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$").unwrap();
    name.is_match(v["name"].s())
        && (!v.has("from") || from.is_match(v["from"].s()))
        && (!v.has("brief") || name.is_match(v["brief"].s()))
        && ["source", "transcript"]
            .iter()
            .all(|&k| !v.has(k) || valid_path(&v[k]))
        && (!v.has("sources")
            || ((1..=50).contains(&v["sources"].rows().len())
                && v["sources"].rows().iter().all(valid_path)))
        && (!v.has("round") || uuid_ok(v["round"].s()))
        && ["escalate", "glance", "sameCut"]
            .iter()
            .all(|&k| !v.has(k) || v[k].is_boolean())
        && (!v.has("episode") || v["episode"].n() > 0)
        && (!v.has("storyFormat") || matches!(v["storyFormat"].s(), "long" | "short" | "both"))
        && matches!(
            v["scope"].s(),
            "arcs" | "first-cut" | "fix" | "edit" | "redesign"
        )
        && valid_text(&v["request"], 3000)
        && (!v.has("agents") || valid_agent_map(&v["agents"]))
}
fn valid_sample(v: &Value) -> bool {
    let id = v["id"].s();
    v.fields(&["id", "time", "source"])
        && id.len() == 22
        && id.starts_with("v-")
        && id[2..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && v["time"]
            .as_f64()
            .is_some_and(|n| (0.0..=86400.).contains(&n))
        && v["source"].as_str().is_some_and(|s| len(s) <= 2048)
}

pub(super) fn parse(name: &str, mut v: Value) -> Result<Value> {
    normalize_integers(&mut v);
    let keys: &[&str] = match name {
        "delegate_task" => &["role", "task", "agent"],
        "delegate_iteration" => &[
            "name",
            "from",
            "source",
            "sources",
            "round",
            "escalate",
            "transcript",
            "brief",
            "glance",
            "sameCut",
            "episode",
            "storyFormat",
            "scope",
            "request",
            "agents",
        ],
        "available_agents" => &["provider", "search", "offset"],
        "delegation_plan" | "worker_progress" | "arc_evidence" => &[],
        "ask_creator" => &["title", "prompt", "choices", "multiple"],
        "record_observation" => &["topic", "decision", "trigger"],
        "canva" => &["operation", "parameters"],
        "story_options" => &["round", "index", "baseRevision", "documents"],
        "video_arcs" => &[
            "round",
            "index",
            "baseRevision",
            "documents",
            "storyFormat",
            "shortDocuments",
        ],
        "wait_for_workers" => &["workerIds"],
        "agent_status" => &["workerId", "waitSeconds"],
        "cancel_agent" => &["workerId"],
        "scout_receipt" => &["samples"],
        "review_receipt" => &["render", "sha256", "frames"],
        _ => return Err(error(400, "Unknown delegation request.")),
    };
    require(
        (1..=128).contains(&len(v["projectId"].s())),
        "Invalid production.",
    )?;
    if let Some(key) = v.as_object().and_then(|obj| {
        obj.keys()
            .find(|k| *k != "projectId" && !keys.contains(&k.as_str()))
    }) {
        return Err(error(400, format!("Unrecognized key: {key}")));
    }
    let valid = match name {
        "delegate_task" => {
            require(
                v["role"].s().trim_matches(js_whitespace) != "lead",
                "Choose a worker role from the active preset.",
            )?;
            valid_text(&v["role"], 100)
                && valid_text(&v["task"], 4000)
                && (!v.has("agent") || valid_agent(&v["agent"]))
        }
        "delegate_iteration" => iteration(&v),
        "available_agents" => {
            (!v.has("provider") || matches!(v["provider"].s(), "codex" | "claude" | "opencode"))
                && (!v.has("search") || v["search"].as_str().is_some_and(|s| len(s) <= 160))
                && (!v.has("offset") || usage::count(&v["offset"]).is_some())
        }
        "ask_creator" => questions::valid_question(&v),
        "record_observation" => {
            valid_field(&v["topic"], 64)
                && valid_field(&v["decision"], 500)
                && matches!(
                    v["trigger"].s(),
                    "repeated_correction" | "reasoned_reaction" | "deliberate_rejection"
                )
        }
        "canva" => {
            (!v.has("operation") || (1..=128).contains(&len(v["operation"].s())))
                && (!v.has("parameters") || v["parameters"].is_object())
        }
        "story_options" | "video_arcs" => {
            (!v.has("round") || uuid_ok(v["round"].s()))
                && (!v.has("index") || v["index"].as_u64().is_some_and(|n| n <= 2))
                && (!v.has("baseRevision") || usage::count(&v["baseRevision"]).is_some())
                && (!v.has("documents") || valid_docs(&v["documents"], 1))
                && (!v.has("shortDocuments") || valid_docs(&v["shortDocuments"], 3))
                && (!v.has("storyFormat") || matches!(v["storyFormat"].s(), "long" | "short"))
        }
        "wait_for_workers" => {
            !v.has("workerIds")
                || ((1..=2).contains(&v["workerIds"].rows().len())
                    && v["workerIds"].rows().iter().all(|id| uuid_ok(id.s())))
        }
        "agent_status" | "cancel_agent" => {
            uuid_ok(v["workerId"].s())
                && (!v.has("waitSeconds") || v["waitSeconds"].as_u64().is_some_and(|s| s <= 15))
        }
        "scout_receipt" => {
            (1..=16).contains(&v["samples"].rows().len())
                && v["samples"].rows().iter().all(valid_sample)
        }
        "review_receipt" => {
            v["render"].as_str().is_some_and(|s| len(s) <= 80)
                && digest_ok(&v["sha256"])
                && (1..=3).contains(&v["frames"].rows().len())
                && v["frames"].rows().iter().all(|f| usage::count(f).is_some())
        }
        _ => true,
    };
    require(valid, "Invalid delegation request.")?;
    for key in [
        "agent", "role", "task", "request", "topic", "decision", "title", "prompt",
    ] {
        if let Some(value) = v.get_mut(key) {
            *value = json!(value.s().trim_matches(js_whitespace))
        }
    }
    if let Some(obj) = v.get_mut("agents").and_then(Value::as_object_mut) {
        for name in obj.values_mut() {
            *name = json!(name.s().trim_matches(js_whitespace))
        }
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_preset_selectors() {
        let mut job = json!({"projectId":"demo","role":"design","task":"Review the opening.","agent":" opus "});
        assert_eq!(
            parse("delegate_task", job.clone()).unwrap()["agent"],
            "opus"
        );
        job["provider"] = json!("codex");
        assert!(
            parse("delegate_task", job)
                .unwrap_err()
                .to_string()
                .contains("Unrecognized")
        );
        let mut plan = json!({"projectId":"demo","scope":"arcs","name":"options","transcript":"Work/transcript.json","request":"Propose arcs.","agents":{"research":"sol high"}});
        assert!(parse("delegate_iteration", plan.clone()).is_ok());
        plan["agents"]["lead"] = json!("opus");
        assert!(parse("delegate_iteration", plan).is_err());
    }
}
