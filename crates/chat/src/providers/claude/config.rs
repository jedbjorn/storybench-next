use super::*;
use std::{collections::BTreeSet, path::Component};

pub(super) const DISCOVERY_ARGS: &[&str] = &[
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--safe-mode",
    "--strict-mcp-config",
    "--no-session-persistence",
];

const STREAM_ARGS: &[&str] = &[
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
];

pub(super) fn can_ask(call: &Call) -> bool {
    !call.compact && !call.mcp["env"]["STORYBENCH_ARC"].yes() && call.can_ask()
}

pub(super) fn arguments(call: &Call) -> Result<Vec<String>> {
    let session = &call.session_id;
    let mut args = STREAM_ARGS.to_vec();
    if !call.compact {
        args.extend(["--include-partial-messages", "--replay-user-messages"]);
    }
    args.extend([
        "--permission-mode",
        "manual",
        "--permission-prompt-tool",
        "stdio",
    ]);
    if call.compact {
        require(
            valid_argument(session),
            "Invalid Claude Code session value.",
        )?;
        let settings = tool_settings(&call.launcher).to_string();
        args.extend([
            "--strict-mcp-config",
            "--no-chrome",
            "--tools",
            "",
            "--settings",
            &settings,
            "--resume",
            session,
        ]);
        return Ok(args.into_iter().map(str::to_owned).collect());
    }

    let distill = call.stage == "distill";
    let mcp = &call.mcp;
    let settings = if distill || mcp.yes() {
        tool_settings(&call.launcher).to_string()
    } else {
        String::new()
    };
    if distill {
        args.extend([
            "--safe-mode",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--tools",
            "",
            "--settings",
            &settings,
        ]);
    }

    let tools;
    let ask = can_ask(call);
    if mcp.yes() {
        let mut allowed = Vec::new();
        if !call.evidence_only() {
            allowed.extend([
                "Read",
                "Write",
                "Edit",
                "Glob",
                "Grep",
                "Bash",
                "ToolSearch",
            ]);
            if cfg!(windows) {
                allowed.push("PowerShell");
            }
        }
        if ask {
            allowed.push("AskUserQuestion");
        }
        tools = allowed.join(",");
        args.extend([
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--no-chrome",
            "--tools",
            &tools,
            "--settings",
            &settings,
        ]);
    }
    if !ask {
        args.extend(["--disallowedTools", "AskUserQuestion", "Skill(question)"]);
    }

    // Omitting the model on resume keeps the CLI's previous override.
    let model = if call.model.is_empty() && !session.is_empty() {
        "default"
    } else {
        &call.model
    };
    for (flag, value) in [
        ("--model", model),
        ("--effort", call.effort.as_deref().unwrap_or_default()),
        ("--resume", session),
    ] {
        if value.is_empty() {
            continue;
        }
        require(
            valid_argument(value),
            format!("Invalid Claude Code {} value.", &flag[2..]),
        )?;
        args.extend([flag, value]);
    }

    let mut args: Vec<_> = args.into_iter().map(str::to_owned).collect();
    if mcp.yes() {
        args.extend([
            "--mcp-config".into(),
            json!({"mcpServers": {"storybench": mcp}}).to_string(),
        ]);
    }
    Ok(args)
}

pub(super) fn whitespace(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

fn valid_argument(value: &str) -> bool {
    !value.is_empty() && !value.starts_with('-') && !value.contains(|c| c == '\0' || whitespace(c))
}

pub(super) fn catalog(output: &str, launcher: &Launcher) -> Result<Value> {
    for frame in output
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
    {
        let answer = &frame["response"];
        if frame["type"] != "control_response" || answer["request_id"] != "models" {
            continue;
        }
        let response = &answer["response"];
        if answer["subtype"] != "success" || !response["models"].is_array() {
            break;
        }
        let mut models = Vec::new();
        for model in response["models"].rows() {
            let id = model["value"].s();
            if !valid_argument(id) {
                continue;
            }
            let title = model["displayName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            let resolved = model["resolvedModel"].s();
            let name = if !resolved.is_empty() && id != resolved {
                format!("{title} · {resolved}")
            } else {
                title.to_owned()
            };
            let mut efforts = Vec::new();
            if model["supportsEffort"] != false {
                for level in model["supportedEffortLevels"].rows().iter().map(Json::s) {
                    if level
                        .as_bytes()
                        .first()
                        .is_some_and(u8::is_ascii_alphanumeric)
                        && level
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                    {
                        unique(&mut efforts, level);
                    }
                }
            }
            let mut entry = json!({"id": id, "name": name, "efforts": efforts});
            if id == "default" || model["isDefault"] == true {
                entry["default"] = json!(true);
            }
            if efforts.contains(&model["defaultEffort"].s()) {
                entry["defaultEffort"] = model["defaultEffort"].clone();
            }
            models.push(entry);
        }
        let account = &response["account"];
        let mut result = json!({"models": models});
        if account["apiProvider"] == "firstParty"
            && account["tokenSource"] == "none"
            && !account["email"].yes()
            && !account["apiKeySource"].yes()
            && launcher
                .env
                .get("ANTHROPIC_BASE_URL")
                .is_none_or(String::is_empty)
        {
            result["signInRequired"] = json!(true);
        }
        return Ok(result);
    }
    Err(anyhow!("Claude Code did not report its available models."))
}

fn read_record(file: &Path) -> Option<Value> {
    use std::io::Read;

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut file = options.open(file).ok()?;
    let info = file.metadata().ok()?;
    if !info.is_file() || info.len() > 2 * 1024 * 1024 {
        return None;
    }
    let mut buffer = vec![0; info.len() as usize];
    file.read_exact(&mut buffer).ok()?;
    let text = String::from_utf8_lossy(&buffer);
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()
}

fn collect_plugins(plugins: &mut BTreeSet<String>, file: &Path, field: &str) {
    let Some(record) = read_record(file) else {
        return;
    };
    let Some(entries) = record[field].as_object() else {
        return;
    };
    for id in entries.keys() {
        let valid_part = |s: &str| {
            (1..=100).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        };
        if let Some((plugin, market)) = id.split_once('@')
            && market != "builtin"
            && valid_part(plugin)
            && valid_part(market)
        {
            plugins.insert(id.clone());
        }
    }
}

pub(super) fn tool_settings(launcher: &Launcher) -> Value {
    let nonempty_var = |name| {
        let value = if cfg!(windows) {
            launcher
                .env
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v)
        } else {
            launcher.env.get(name)
        };
        value.filter(|v| !v.is_empty()).map(String::as_str)
    };
    let config = match nonempty_var("CLAUDE_CONFIG_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => {
            let home = nonempty_var("HOME")
                .or_else(|| nonempty_var("USERPROFILE"))
                .map(PathBuf::from)
                .or_else(std::env::home_dir)
                .unwrap_or_default();
            home.join(".claude")
        }
    };
    let path = launcher.cwd.join(config);
    let mut config = PathBuf::new();
    // Resolve parent components before opening files, including where the
    // discarded component happens to be a symlink.
    for component in path.components() {
        match component {
            Component::ParentDir
                if config.has_root() || config.file_name().is_some_and(|p| p != "..") =>
            {
                config.pop();
            }
            component => config.push(component.as_os_str()),
        }
    }
    let mut plugins = BTreeSet::new();
    collect_plugins(
        &mut plugins,
        &config.join("plugins/installed_plugins.json"),
        "plugins",
    );
    collect_plugins(
        &mut plugins,
        &config.join("settings.json"),
        "enabledPlugins",
    );
    for folder in launcher
        .cwd
        .ancestors()
        .filter(|p| !p.as_os_str().is_empty())
    {
        for name in ["settings.json", "settings.local.json"] {
            collect_plugins(
                &mut plugins,
                &folder.join(".claude").join(name),
                "enabledPlugins",
            );
        }
        if folder.join(".git").exists() {
            break;
        }
    }

    let mut settings = json!({
        "disableClaudeAiConnectors": true,
        "syncClaudeAiSkills": false,
        "syncClaudeAiPlugins": false
    });
    if !plugins.is_empty() {
        settings["enabledPlugins"] = Value::Object(
            plugins
                .into_iter()
                .map(|id| (id, Value::Bool(false)))
                .collect(),
        );
    }
    settings
}
