//! Native stdio adapter for the Codex app-server.
use super::*;
use crate::usage;
use std::path::Component;

mod interaction;
mod transport;
mod turn;
use transport::{App, stopped};

fn arc_tools(mcp: &Value) -> bool {
    mcp["env"]["STORYBENCH_ARC"].yes()
}

fn overrides(connector: bool, stage: &str, evidence_only: bool, arc: bool) -> Vec<&'static str> {
    let mut settings = vec!["features.plugins=false"];
    if !connector {
        settings.push("features.apps=false");
    }
    settings.extend([
        "features.multi_agent=false",
        "features.multi_agent_v2=false",
        "skills.bundled.enabled=false",
        "skills.include_instructions=false",
        "web_search=\"disabled\"",
    ]);
    if stage == "distill" || evidence_only {
        settings.push("features.shell_tool=false");
    }
    if arc {
        settings.push("features.default_mode_request_user_input=false");
    }
    settings
}

fn thread_tools(config: &Value, mcp: &Value, cwd: &Path) -> Value {
    let mut servers = serde_json::Map::new();
    if let Some(effective) = config["mcp_servers"].as_object() {
        for name in effective.keys() {
            servers.insert(name.clone(), json!({"enabled":false}));
        }
    }
    if mcp.yes() {
        // Codex merges configuration tables. Use an unused name to avoid
        // inheriting another registration's transport, env or allowlist.
        let mut name = "storybench".to_owned();
        if servers.contains_key(&name) {
            name = "storybench_sidebar".into();
            for suffix in 1.. {
                if !servers.contains_key(&name) {
                    break;
                }
                name = format!("storybench_sidebar{suffix}");
            }
        }
        let mut entry = mcp.only(&["command", "args"]);
        entry.merge(json!({"enabled":true,"required":true,"tool_timeout_sec":3600,"cwd":cwd}));
        entry["env"] = mcp.get("env").cloned().unwrap_or_else(|| json!({}));
        servers.insert(name, entry);
    }
    json!({"mcp_servers":servers})
}

fn path_parts(path: &Path) -> Vec<std::ffi::OsString> {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_owned());
    let mut parts = Vec::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir => {
                if parts.last().is_some_and(|p: &std::ffi::OsString| {
                    matches!(Path::new(p).components().next(), Some(Component::Normal(_)))
                }) {
                    parts.pop();
                }
            }
            other => parts.push(other.as_os_str().to_owned()),
        }
    }
    parts
}

fn same_path_part(a: &std::ffi::OsStr, b: &std::ffi::OsStr) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn project_contains(folder: &Path, cwd: &Path) -> bool {
    let folder = path_parts(folder);
    let cwd = path_parts(cwd);
    #[cfg(windows)]
    // Win32 path.relative reports an absolute path for another drive or UNC
    // share. The native adapter's workspace override is skipped in that case.
    if folder
        .first()
        .zip(cwd.first())
        .is_some_and(|(a, b)| !same_path_part(a, b))
    {
        return true;
    }
    folder.len() <= cwd.len() && folder.iter().zip(&cwd).all(|(a, b)| same_path_part(a, b))
}

fn use_workspace(config: &Value, cwd: &Path) -> bool {
    config.get("sandbox_mode").is_some_and(Value::is_null)
        && !config["default_permissions"].yes()
        && !config["permissions"].yes()
        && !config["profile"].yes()
        && config["approval_policy"] != "never"
        && !config["sandbox_workspace_write"].yes()
        && !config["projects"].as_object().is_some_and(|projects| {
            projects.iter().any(|(folder, project)| {
                project["trust_level"] == "untrusted" && project_contains(Path::new(folder), cwd)
            })
        })
}

fn workspace_allowed(settings: &Value) -> bool {
    let Some(requirements) = settings.get("requirements") else {
        return false;
    };
    requirements.is_null()
        || (requirements.yes()
            && !requirements["defaultPermissions"].yes()
            && !requirements["allowedPermissionProfiles"].yes()
            && (requirements["allowedSandboxModes"].is_null()
                || requirements["allowedSandboxModes"]
                    .rows()
                    .iter()
                    .any(|mode| mode == "workspace-write")))
}

async fn config_read(app: &mut App, cwd: &Path, cancel: &CancellationToken) -> Result<Value> {
    let settings = app
        .rpc(
            "config/read",
            json!({"cwd":cwd,"includeLayers":false}),
            cancel,
        )
        .await?;
    settings
        .get("config")
        .filter(|config| config.is_object())
        .cloned()
        .ok_or_else(|| anyhow!("Could not read the current Codex model settings."))
}

async fn list_models(app: &mut App, config: &Value, cancel: &CancellationToken) -> Result<Value> {
    let configured = config["model"].s();
    let preferred = config["model_reasoning_effort"].s();
    let provider = config["model_provider"].s();
    let mut models = serde_json::Map::new();
    let mut cursors = HashSet::new();
    let mut cursor = Value::Null;
    loop {
        if !cursors.insert(cursor.clone()) {
            return Err(anyhow!("Codex repeated its model list cursor."));
        }
        let mut params = json!({"cursor":cursor,"limit":100,"includeHidden":false});
        if !provider.is_empty() {
            params["modelProvider"] = json!(provider);
        }
        let result = app.rpc("model/list", params, cancel).await?;
        let entries = result["data"]
            .as_array()
            .ok_or_else(|| anyhow!("Invalid Codex model list."))?;
        for entry in entries {
            let id = if entry["model"].yes() {
                entry["model"].s()
            } else {
                entry["id"].s()
            };
            if id.is_empty() || entry["hidden"].yes() {
                continue;
            }
            let mut efforts = Vec::new();
            if entry["supportedReasoningEfforts"].yes()
                && !entry["supportedReasoningEfforts"].is_array()
            {
                return Err(anyhow!("Invalid Codex model list."));
            }
            for option in entry["supportedReasoningEfforts"].rows() {
                let effort = option
                    .get("reasoningEffort")
                    .filter(|value| !value.is_null())
                    .unwrap_or(option)
                    .s();
                if !effort.is_empty() {
                    unique(&mut efforts, effort);
                }
            }
            let name = entry["displayName"]
                .as_str()
                .filter(|name| !name.is_empty())
                .unwrap_or(id);
            let mut model = json!({"id":id,"name":name,"efforts":efforts});
            if !entry["defaultReasoningEffort"].s().is_empty() {
                model["defaultEffort"] = entry["defaultReasoningEffort"].clone();
            }
            if (configured.is_empty() && entry["isDefault"].yes()) || id == configured {
                model["default"] = json!(true);
            }
            models.insert(id.into(), model);
        }
        if result["nextCursor"].s().is_empty() {
            break;
        }
        cursor = result["nextCursor"].clone();
    }
    if !configured.is_empty() && !models.contains_key(configured) {
        models.insert(
            configured.into(),
            json!({"id":configured,"name":configured,"efforts":[],"default":true}),
        );
    }
    if !preferred.is_empty()
        && let Some(model) = models.values_mut().find(|model| model["default"] == true)
    {
        model["defaultEffort"] = json!(preferred);
    }
    Ok(Value::Array(models.into_values().collect()))
}

pub(crate) async fn models(launcher: &Launcher, sign_in_required: &mut bool) -> Result<Value> {
    let mut app = App::spawn(launcher, &[], true, false, false)?;
    let cancel = CancellationToken::new();
    let result = async {
        app.initialize(&cancel).await?;
        let account = app
            .rpc("account/read", json!({"refreshToken":false}), &cancel)
            .await?;
        *sign_in_required = account["requiresOpenaiAuth"] == true
            && account.get("account").is_some_and(Value::is_null);
        let entries = async {
            let config = config_read(&mut app, &launcher.cwd, &cancel).await?;
            list_models(&mut app, &config, &cancel).await
        }
        .await;
        if *sign_in_required {
            // Sign-in status survives a subsequent catalog failure, as in the
            // desktop's client inspector. The account itself stays local.
            Ok(json!({"models":entries.unwrap_or_else(|_| json!([])),"signInRequired":true}))
        } else {
            Ok(json!({"models":entries?}))
        }
    }
    .await;
    app.finish(result).await
}

pub(crate) async fn limits(launcher: &Launcher) -> Result<Value> {
    let mut app = App::spawn(launcher, &[], true, false, false)?;
    let cancel = CancellationToken::new();
    let result = async {
        app.initialize(&cancel).await?;
        app.rpc("account/rateLimits/read", json!({}), &cancel).await
    }
    .await;
    app.finish(result).await
}

async fn run_thread(app: &mut App, call: &Call) -> Result<Value> {
    let cancel = &call.cancel;
    let cwd = &call.launcher.cwd;
    app.initialize(cancel).await?;
    let config = config_read(app, cwd, cancel).await?;
    let (mcp, stage) = if call.compact {
        (&Value::Null, "")
    } else {
        (&call.mcp, call.stage.as_str())
    };
    let mut params = json!({"cwd":cwd,"config":thread_tools(&config, mcp, cwd)});
    if stage == "distill" {
        params["ephemeral"] = json!(true);
        params["sandbox"] = json!("read-only");
    } else if !call.compact {
        if call.administrative() {
            params["sandbox"] = json!("read-only");
        } else if use_workspace(&config, cwd) {
            let requirements = app
                .rpc("configRequirements/read", json!({}), cancel)
                .await?;
            if workspace_allowed(&requirements) {
                params["sandbox"] = json!("workspace-write");
            }
        }
    }

    let mut model = call.model.clone();
    let mut effort = call.effort.clone().unwrap_or_default();
    if !call.compact {
        let resuming = !call.session_id.is_empty();
        let reset_model = resuming && model.is_empty();
        let reset_effort = (resuming || !model.is_empty()) && call.effort.as_deref() == Some("");
        if reset_model || reset_effort {
            let models = list_models(app, &config, cancel).await?;
            let entry = models.rows().iter().find(|entry| {
                if model.is_empty() {
                    entry["default"] == true
                } else {
                    entry["id"] == model
                }
            });
            if reset_model {
                model = entry.ok_or_else(|| {
                    anyhow!("Codex did not report a default model. Choose a model to continue.")
                })?["id"]
                    .s()
                    .into();
            }
            if reset_effort && let Some(entry) = entry {
                effort = entry["defaultEffort"].s().into();
            }
        }
        if !model.is_empty() {
            params["model"] = json!(model);
        }
    }
    let method = if call.session_id.is_empty() {
        "thread/start"
    } else {
        params["threadId"] = json!(call.session_id);
        "thread/resume"
    };
    let opened = app.rpc(method, params, cancel).await?;
    let thread = opened["thread"]["id"].s();
    if thread.is_empty() || (!call.session_id.is_empty() && call.session_id != thread) {
        return Err(anyhow!("Codex did not open the requested thread."));
    }
    if !call.compact {
        call.on_session(thread);
    }
    turn::run(app, call, thread, &model, &effort, &opened).await
}

pub(crate) async fn run(call: Call) -> Result<Value> {
    if call.compact && call.session_id.is_empty() {
        return Err(anyhow!("Codex has no thread to compact."));
    }
    if call.cancel.is_cancelled() {
        return Err(stopped());
    }
    let settings = if call.compact {
        overrides(false, "", false, false)
    } else {
        overrides(
            false,
            &call.stage,
            call.evidence_only(),
            arc_tools(&call.mcp),
        )
    };
    let mut app = App::spawn(
        &call.launcher,
        &settings,
        false,
        false,
        call.background && !call.compact,
    )?;
    let result = run_thread(&mut app, &call).await;
    let result = if call.cancel.is_cancelled() {
        Err(stopped())
    } else {
        result
    };
    app.finish(result).await
}

const CANVA: &str = "connector_68df33b1a2d081918778431a9cfca8ba";
const APPS: &str = "codex_apps";
const CANVA_ERROR: &str =
    "Could not reach Canva in Codex. Check that the Canva app is connected and enabled.";

fn canva_tool(key: &str, tool: &Value) -> bool {
    let Some(operation) = key.strip_prefix("canva.") else {
        return false;
    };
    let meta = &tool["_meta"];
    let owner = if meta["connector_id"].is_null() {
        &meta["connectorId"]
    } else {
        &meta["connector_id"]
    };
    !operation.is_empty()
        && operation
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        && tool["name"] == key
        && owner == CANVA
        && (meta["connectorId"].is_null() || meta["connectorId"] == CANVA)
}

async fn canva(
    app: &mut App,
    cwd: &Path,
    input: &Value,
    cancel: &CancellationToken,
) -> Result<Value> {
    app.initialize(cancel).await?;
    let config = config_read(app, cwd, cancel).await?;
    let opened = app
        .rpc(
            "thread/start",
            json!({
                "cwd":cwd,"ephemeral":true,"sandbox":"read-only","approvalPolicy":"never",
                "config":thread_tools(&config, &Value::Null, cwd)
            }),
            cancel,
        )
        .await?;
    let thread = opened["thread"]["id"].s();
    if thread.is_empty() {
        return Err(anyhow!("Codex returned no connector thread."));
    }
    let installed = app
        .rpc(
            "app/installed",
            json!({"threadId":thread,"forceRefresh":false}),
            cancel,
        )
        .await?;
    if !installed["apps"]
        .rows()
        .iter()
        .any(|entry| entry["id"] == CANVA && entry["enabled"] == true && entry["callable"] == true)
    {
        return Err(anyhow!("Canva unavailable."));
    }
    let status = app
        .rpc(
            "mcpServerStatus/list",
            json!({"threadId":thread,"serverName":APPS,"connectorId":CANVA}),
            cancel,
        )
        .await?;
    let tools: Vec<_> = status["data"]
        .rows()
        .iter()
        .find(|entry| entry["name"] == APPS)
        .and_then(|entry| entry["tools"].as_object())
        .into_iter()
        .flatten()
        .filter(|(key, tool)| canva_tool(key, tool))
        .collect();
    if tools.is_empty() {
        return Err(anyhow!("Canva tools unavailable."));
    }
    if !input["operation"].yes() {
        return Ok(json!(
            tools
                .iter()
                .map(|(key, _)| &key["canva.".len()..])
                .collect::<Vec<_>>()
        ));
    }
    let name = format!("canva.{}", input["operation"].s());
    let Some((_, tool)) = tools.into_iter().find(|(key, _)| *key == &name) else {
        return Ok(
            json!({"error":"Unknown Canva operation. List the available operations first."}),
        );
    };
    if !input["parameters"].yes() {
        return Ok(tool.only(&["description", "inputSchema"]));
    }
    let result = app
        .rpc(
            "mcpServer/tool/call",
            json!({
                "threadId":thread,"server":APPS,"tool":name,"arguments":input["parameters"]
            }),
            cancel,
        )
        .await?;
    Ok(result.only(&["content", "structuredContent", "isError"]))
}

pub async fn codex_canva(
    executable: &Path,
    env: &HashMap<String, String>,
    cwd: &Path,
    input: &Value,
) -> Result<Value> {
    let launcher = Launcher {
        executable: executable.to_owned(),
        env: env.clone(),
        cwd: cwd.to_owned(),
    };
    let settings = overrides(true, "", false, false);
    let mut app =
        App::spawn(&launcher, &settings, false, true, false).map_err(|_| anyhow!(CANVA_ERROR))?;
    let result = canva(&mut app, cwd, input, &CancellationToken::new()).await;
    app.finish(result).await.map_err(|_| anyhow!(CANVA_ERROR))
}

#[cfg(test)]
mod tests;
