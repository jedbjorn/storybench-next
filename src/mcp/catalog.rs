use super::{CATALOG, array, string, validate};
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::HashMap;
use storybench_video::stage_tools;

pub(super) struct Catalog {
    pub bound: String,
    pub mode: String,
    pub worker: bool,
    pub stage: String,
    pub arc: String,
    pub transcript: Value,
    pub draft: Value,
    pub glance: Value,
    pub surface: Value,
    pub short: bool,
    pub instructions: &'static str,
    pub tools: Value,
    pub schemas: HashMap<String, Value>,
    pub manual: HashMap<String, Value>,
}

pub(super) fn definition(name: &str) -> Option<&'static Value> {
    array(&CATALOG["tools"]).iter().find(|t| t["name"] == name)
}

fn omit(schema: &mut Value, keys: &[&str]) {
    schema["properties"]
        .as_object_mut()
        .unwrap()
        .retain(|key, _| !keys.contains(&key.as_str()));
    if let Some(req) = schema["required"].as_array_mut() {
        req.retain(|key| !keys.contains(&string(key)));
        if req.is_empty() {
            schema.as_object_mut().unwrap().shift_remove("required");
        }
    }
}
fn literal(schema: &mut Value, key: &str, v: &str, required: bool) {
    schema["properties"][key] = json!({"type":"string","const":v});
    if required {
        let req = schema["required"].as_array_mut().unwrap();
        if !req.iter().any(|k| k == key) {
            req.push(json!(key))
        }
    }
}

impl Catalog {
    pub fn new(
        bound: String,
        surface: Option<Value>,
        env: &HashMap<String, String>,
    ) -> Result<Self> {
        let get = |key: &str| env.get(key).map_or("", String::as_str);
        let worker = get("WORKER") == "1";
        let stage = if worker { get("ITERATION_STAGE") } else { "" };
        let arc = if !stage.is_empty() { get("ARC") } else { "" };
        let target = get("ITERATION_TARGET");
        let prior = get("ITERATION_FROM");
        let mode = if bound.is_empty() {
            ""
        } else {
            get("CHAT_MODE")
        };
        let admin = matches!(mode, "project" | "library");
        let lead = !mode.is_empty() && !get("TURN").is_empty() && stage.is_empty();
        let agenda = lead && get("CHAT_PAGE") == "arcs";
        let token = !get(if worker { "ASK" } else { "TURN" }).is_empty();
        let assigned =
            !arc.is_empty() || matches!(stage, "research" | "design" | "bulk" | "review");
        let editing = !assigned && mode != "slides" && !agenda;
        let instructions = if admin {
            "admin"
        } else if assigned {
            "stage"
        } else if !mode.is_empty() {
            "chat"
        } else if worker {
            "worker"
        } else {
            "external"
        };
        let input_ref = |kind: &str, key: &str| -> Result<Value> {
            if arc != kind || get(key).is_empty() {
                return Ok(Value::Null);
            }
            validate::parse(
                &CATALOG["videoInputRef"],
                &serde_json::from_str(get(key))?,
                false,
            )
        };
        let transcript = input_ref("research", "ARC_TRANSCRIPT_REF")?;
        let draft = input_ref("draft", "ARC_DRAFT_REF")?;
        let has_glance =
            stage == "research" && !bound.is_empty() && !get("GLANCE").is_empty() && !admin;
        let glance = if has_glance {
            serde_json::from_str(get("GLANCE"))?
        } else {
            Value::Null
        };
        let mut frame = Value::Null;
        if !admin
            && !bound.is_empty()
            && arc.is_empty()
            && (!assigned || stage == "design")
            && let Some(s) = surface.filter(|v| !v.is_null() && v != false)
        {
            frame = validate::parse(&CATALOG["surface"], &s, false)?;
        }
        let visible = |name: &str| -> bool {
            if admin {
                return !worker && !agenda && name == "workspace_admin"
                    || !worker && token && name == "ask_creator";
            }
            // These tools are registered directly on the MCP server.
            match name {
                "surface_frame" => return !frame.is_null(),
                "video_glance" => return has_glance,
                "video_scout" => return editing || (arc == "visual" && !bound.is_empty()),
                "video_review" => {
                    return editing
                        || arc == "draft"
                        || (arc.is_empty() && stage_tools(stage).contains(&name));
                }
                _ => {}
            }
            if !bound.is_empty()
                && matches!(
                    name,
                    "create_project" | "create_production" | "update_global_style"
                )
            {
                return false;
            }
            if worker
                && matches!(
                    name,
                    "workspace_admin" | "create_production" | "import_source" | "record_posture"
                )
            {
                return false;
            }
            if name == "workspace_admin" && agenda {
                return false;
            }
            if name == "manual_video" && !(lead && mode == "video" && !agenda) {
                return false;
            }
            // Worker RPC registrations depend on the session token and provider.
            match name {
                "canva" if bound.is_empty() || !token || worker || get("CANVA") != "1" => {
                    return false;
                }
                "story_options" if !lead || mode != "slides" || worker => return false,
                "video_arcs" if worker && !get("ARC").is_empty() && token => {}
                "video_arcs" | "delegate_iteration"
                    if !token || worker || get("ITERATION") != "1" =>
                {
                    return false;
                }
                "record_observation" if worker || !token || mode.is_empty() => return false,
                "ask_creator" if !token => return false,
                "wait_for_workers" if !token || worker => return false,
                "available_agents" | "delegation_plan" | "delegate_task" | "agent_status"
                | "cancel_agent"
                    if worker =>
                {
                    return false;
                }
                _ => {}
            }
            if !arc.is_empty() {
                return matches!(name, "project_context" | "video_arcs")
                    || (name == "video_transcript" && arc == "research")
                    || (name == "video_brief" && !get("ARC_BRIEF").is_empty());
            }
            if assigned {
                return matches!(name, "ask_creator" | "project_context")
                    || stage_tools(stage).contains(&name);
            }
            if mode.is_empty() {
                return true;
            }
            if name == "workspace_overview" {
                return false;
            }
            if name == "story_options" {
                return true;
            }
            if agenda {
                return matches!(
                    name,
                    "project_context"
                        | "record_posture"
                        | "record_observation"
                        | "ask_creator"
                        | "pipeline_skill"
                ) || mode != "slides"
                    && matches!(
                        name,
                        "video_arcs"
                            | "video_ingest"
                            | "delegate_iteration"
                            | "delegation_plan"
                            | "available_agents"
                            | "wait_for_workers"
                            | "agent_status"
                            | "cancel_agent"
                    );
            }
            mode != "slides"
                || !(name.starts_with("video_")
                    && !matches!(name, "video_transcript" | "video_ingest")
                    || matches!(
                        name,
                        "render_video" | "verify_video_render" | "update_review" | "update_release"
                    ))
        };
        let mut schemas = HashMap::new();
        let mut manual = HashMap::new();
        let mut tools = vec![];
        let operations =
            &definition("manual_video").unwrap()["inputSchema"]["properties"]["operation"]["enum"];
        for tool in array(&CATALOG["tools"]) {
            let name = string(&tool["name"]);
            if !visible(name) {
                continue;
            }
            let mut item = match name {
                "workspace_overview" if !bound.is_empty() => CATALOG["boundOverview"].clone(),
                "video_arcs" if worker => CATALOG["arcSubmit"].clone(),
                _ => tool.clone(),
            };
            if cfg!(windows) && name == "project_context" {
                item["description"] = json!(string(&item["description"]).replace(
                    "Optionally add --output",
                    "Run the command in PowerShell. Optionally add --output"
                ));
            }
            let mut schema = item["inputSchema"].take();
            if lead && mode == "video" && array(operations).iter().any(|op| op == name) {
                omit(&mut schema, &["projectId"]);
                manual.insert(name.to_owned(), schema);
                continue;
            }
            if name == "workspace_admin" {
                schema = crate::admin::workspace_admin_schema(&bound, mode);
                schema["additionalProperties"] = json!(false);
                item["description"] = json!(crate::admin::WORKSPACE_ADMIN_DESCRIPTION);
            }
            if stage == "bulk" && !target.is_empty() {
                match name {
                    "render_video" | "video_rough_cut" => {
                        literal(&mut schema, "name", target, true)
                    }
                    "video_revision" => {
                        literal(&mut schema, "name", target, false);
                        if !prior.is_empty() {
                            literal(&mut schema, "from", prior, true)
                        }
                    }
                    "register_artifact" => literal(
                        &mut schema,
                        "path",
                        &format!("Drafts/Video/{target}.mp4"),
                        true,
                    ),
                    _ => {}
                }
            }
            if name == "video_review" {
                let lock = if arc == "draft" {
                    get("ARC_DRAFT")
                } else if stage == "review" {
                    target
                } else {
                    ""
                };
                if !lock.is_empty() {
                    literal(&mut schema, "name", lock, true)
                }
            }
            if name == "video_scout" && arc == "visual" {
                omit(&mut schema, &["sources"])
            }
            if !arc.is_empty() && matches!(name, "video_brief" | "video_transcript") {
                if name == "video_brief" {
                    literal(&mut schema, "brief", get("ARC_BRIEF"), true)
                }
                omit(&mut schema, &["timeline", "revision", "plan"]);
                let path = transcript["path"].as_str().unwrap_or(get("ARC_TRANSCRIPT"));
                if arc == "research" && !path.is_empty() {
                    literal(&mut schema, "transcript", path, name == "video_transcript")
                }
                if arc == "escalate" {
                    omit(&mut schema, &["transcript"])
                }
            }
            if assigned && name == "video_brief" && stage != "research" {
                omit(&mut schema, &["change"]);
                item["annotations"]["readOnlyHint"] = json!(true);
            }
            if assigned && name == "video_revision" && stage != "bulk" {
                omit(&mut schema, &["name", "patches", "revision", "brief"]);
                item["annotations"]["readOnlyHint"] = json!(true);
            }
            item["inputSchema"] = validate::public(schema.clone());
            schemas.insert(name.to_owned(), schema);
            tools.push(item);
        }
        Ok(Self {
            bound,
            mode: mode.into(),
            worker,
            stage: stage.into(),
            arc: arc.into(),
            transcript,
            draft,
            glance,
            surface: frame,
            short: get("STORY_FORMAT") == "short",
            instructions: string(&CATALOG["instructions"][instructions]),
            tools: json!(tools),
            schemas,
            manual,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn launch(vars: &[(&str, &str)]) -> Catalog {
        let config = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Catalog::new("prod".into(), None, &config).unwrap()
    }

    #[test]
    fn stage_bindings_and_creator_surfaces() {
        let bulk = launch(&[
            ("WORKER", "1"),
            ("ITERATION_STAGE", "bulk"),
            ("ITERATION_TARGET", "next"),
            ("ITERATION_FROM", "prev"),
        ]);
        assert_eq!(
            bulk.schemas["register_artifact"]["properties"]["path"]["const"],
            "Drafts/Video/next.mp4"
        );
        assert_eq!(
            bulk.schemas["video_revision"]["properties"]["from"]["const"],
            "prev"
        );
        assert!(!bulk.schemas.contains_key("import_source"));
        let design = launch(&[("WORKER", "1"), ("ITERATION_STAGE", "design")]);
        assert!(!design.schemas.contains_key("render_video"));
        assert!(
            design.schemas["video_revision"]["properties"]
                .get("patches")
                .is_none()
        );
        let visual = launch(&[
            ("WORKER", "1"),
            ("ITERATION_STAGE", "research"),
            ("ARC", "visual"),
            ("ASK", "fixture"),
        ]);
        assert_eq!(visual.schemas.len(), 3);
        assert!(
            visual.schemas["video_scout"]["properties"]
                .get("sources")
                .is_none()
        );
        assert_eq!(
            visual.schemas["video_arcs"]["properties"]["documents"]["minItems"],
            2
        );
        let agenda = launch(&[
            ("CHAT_MODE", "slides"),
            ("CHAT_PAGE", "arcs"),
            ("TURN", "fixture"),
        ]);
        assert!(agenda.schemas.contains_key("story_options"));
        assert!(!agenda.schemas.contains_key("delegate_task"));
        assert!(!agenda.schemas.contains_key("workspace_admin"));
    }

    #[test]
    fn advertised_posture_lengths_and_actual_limits_are_distinct() {
        let chat = launch(&[("CHAT_MODE", "video"), ("TURN", "fixture")]);
        let schema = &chat.schemas["record_observation"];
        assert_eq!(schema["properties"]["topic"]["maxLength"], 57);
        let mut args = json!({"projectId":"prod","topic":"a".repeat(64),"decision":"b".repeat(500),"trigger":"reasoned_reaction"});
        assert_eq!(validate::parse(schema, &args, false).unwrap(), args);
        args["topic"] = json!("a".repeat(65));
        assert!(validate::parse(schema, &args, false).is_err());
        assert!(!chat.tools.to_string().contains("$maxLength"));
    }

    #[test]
    fn manual_schemas_preserve_nullable_fields_and_checks() {
        let chat = launch(&[("CHAT_MODE", "video"), ("TURN", "fixture")]);
        assert_eq!(chat.manual.len(), 8);
        let schema = &chat.manual["render_video"];
        let mut args = json!({"timeline":"test","name":"one","revision":1,"layouts":[{"segment":"first","mute":null}]});
        assert_eq!(validate::parse(schema, &args, true).unwrap(), args);
        args["layouts"][0]["mute"] = json!("false");
        assert_eq!(
            validate::parse(schema, &args, true)
                .unwrap_err()
                .to_string(),
            "layouts.0.mute Invalid input: expected boolean, received string"
        );
    }
}
