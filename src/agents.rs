use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

use serde_json::{Value, json};
use storybench_core::{Result, directory, error, plugin_root};

#[path = "agents/pipeline.rs"]
mod pipeline_guide;
#[path = "agents/reference.rs"]
mod reference;

pub use pipeline_guide::pipeline;
pub use reference::reference_handoff_value;

#[allow(dead_code)]
pub fn reference_handoff(item: &Value, shared: bool) -> String {
    reference_handoff_value(item, shared).to_string()
}

pub(crate) const PLUGINS: [&str; 2] = ["storybench-video", "storybench-slides"];

pub fn native_plugin(name: &str) -> Result<PathBuf> {
    if !PLUGINS.contains(&name) {
        return Err(error(400, "Unknown Storybench plugin."));
    }
    Ok(plugin_root(name))
}

pub(crate) fn quote(value: &str) -> String {
    if cfg!(windows) {
        powershell_quote(value)
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

fn powershell_quote(value: &str) -> String {
    let quoted: String = value
        .chars()
        .flat_map(|ch| [Some(ch), matches!(ch, '\'' | '‘' | '’').then_some(ch)])
        .flatten()
        .collect();
    format!("'{quoted}'")
}

fn command(args: &[&str], standalone: bool) -> String {
    let run = args
        .iter()
        .map(|arg| quote(arg))
        .collect::<Vec<_>>()
        .join(" ");
    if cfg!(windows) && standalone {
        format!("& {run}")
    } else {
        run
    }
}

fn registered_executable(executable: &Path, home: Option<&Path>) -> PathBuf {
    #[cfg(unix)]
    if let Some(home) = home {
        return unix_executable(executable, home, cfg!(target_os = "macos"));
    }
    #[cfg(not(unix))]
    let _ = home;
    executable.to_owned()
}

#[cfg(unix)]
fn unix_executable(executable: &Path, home: &Path, macos: bool) -> PathBuf {
    let current = home.join(".local/share/storybench-next/current");
    let installed = if macos {
        current.join("Storybench Next.app/Contents/MacOS/storybench")
    } else {
        current.join("storybench")
    };
    let matches = |a: &Path, b: &Path| matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b);
    if !matches(&installed, executable) {
        return executable.to_owned();
    }
    if macos {
        // The installer launcher restores runtime-path for clients without a login shell.
        let launcher = home.join(".local/bin/storybench-next");
        if matches(&launcher, &current.join("scripts/macos/cli")) {
            return launcher;
        }
    }
    installed
}

pub fn frame_command(root: &Path, project_id: &str) -> String {
    let executable = env::current_exe().unwrap_or_else(|_| PathBuf::from("storybench"));
    let executable = registered_executable(&executable, env::home_dir().as_deref());
    frame_command_for(&executable, root, project_id)
}

fn frame_command_for(executable: &Path, root: &Path, project_id: &str) -> String {
    command(
        &[
            &executable.to_string_lossy(),
            "frame",
            "--root",
            &root.to_string_lossy(),
            "--project",
            project_id,
            "--note",
            "NOTE_ID",
        ],
        true,
    )
}

pub fn connections(root: &Path) -> Result<Value> {
    let root = storybench_core::root_path(Some(root));
    let mut desktop = storybench_chat::mcp_config(&root, "", &Value::Null);
    let executable = desktop["command"]
        .as_str()
        .ok_or_else(|| error(400, "Could not locate the Storybench executable."))?;
    desktop["command"] = json!(registered_executable(
        Path::new(executable),
        env::home_dir().as_deref(),
    ));
    connection_configs(desktop)
}

fn connection_configs(desktop: Value) -> Result<Value> {
    let executable = desktop["command"].as_str().expect("native command path");
    let args = desktop["args"]
        .as_array()
        .ok_or_else(|| error(400, "Could not build the Storybench MCP command."))?;
    let argv: Vec<_> = std::iter::once(executable)
        .chain(args.iter().filter_map(Value::as_str))
        .collect();
    let run = command(&argv, false);
    let bindings: Vec<_> = desktop["env"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, value)| Some(quote(&format!("{name}={}", value.as_str()?))))
        .collect();
    let codex_env = bindings
        .iter()
        .map(|value| format!("--env {value} "))
        .collect::<String>();
    let claude_env = if bindings.is_empty() {
        String::new()
    } else {
        format!("-e {} ", bindings.join(" "))
    };
    let terminal = if cfg!(windows) {
        "PowerShell"
    } else {
        "a terminal"
    };
    let common = format!(
        "Run in {terminal}, restart the client and ask it to call workspace_overview. This registers the selected library for your user account."
    );
    let (open_instructions, open_config) = if cfg!(windows) {
        let mut entry = json!({"type": "local", "command": argv});
        if !bindings.is_empty() {
            entry["environment"] = desktop["env"].clone();
        }
        (
            "Merge this entry into your OpenCode configuration. Restart OpenCode, then ask it to call workspace_overview. Install local video and slide skills from Storybench’s agent setup.".to_owned(),
            serde_json::to_string_pretty(&json!({"mcp": {"storybench": entry}}))?,
        )
    } else {
        let root_arg = argv.last().copied().unwrap_or_default();
        let skills = command(&[executable, "skills", "--root", root_arg], true);
        (
            format!(
                "{common} The second command adds local video and slide skills. Start OpenCode in this library."
            ),
            format!("opencode mcp add storybench -- {run}\n{skills}"),
        )
    };
    Ok(json!([
        {
            "id": "codex",
            "name": "Codex",
            "instructions": common,
            "config": format!("codex mcp add storybench {codex_env}-- {run}")
        },
        {
            "id": "claude",
            "name": "Claude Code",
            "instructions": common,
            "config": format!("claude mcp add --scope user --transport stdio storybench {claude_env}-- {run}")
        },
        {
            "id": "opencode",
            "name": "OpenCode",
            "instructions": open_instructions,
            "config": open_config
        },
        {
            "id": "desktop",
            "name": "Desktop MCP (JSON)",
            "instructions": "For clients with mcpServers settings, merge the storybench entry into your existing configuration. Keep other servers and restart your client.",
            "config": serde_json::to_string_pretty(&json!({"mcpServers": {"storybench": desktop}}))?
        }
    ]))
}

pub fn install_skills(root: &Path) -> Result<Value> {
    let root = root.canonicalize()?;
    let target = directory(&directory(&root, ".opencode")?, "skills")?;
    let mut installed = Vec::new();
    for name in PLUGINS {
        let source = fs::read(native_plugin(name)?.join("SKILL.md"))?;
        let file = directory(&target, name)?.join("SKILL.md");
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&file)
        {
            Ok(mut target) => {
                if let Err(cause) = target.write_all(&source) {
                    drop(target);
                    let _ = fs::remove_file(&file);
                    return Err(cause.into());
                }
            }
            Err(cause) if cause.kind() == io::ErrorKind::AlreadyExists => {
                if !fs::symlink_metadata(&file)?.is_file() || fs::read(&file)? != source {
                    return Err(error(
                        400,
                        format!(
                            "Preserving existing file. Move it before installing: {}",
                            file.display()
                        ),
                    ));
                }
            }
            Err(cause) => return Err(cause.into()),
        }
        installed.push(canonical_path_spelling(&file));
    }
    Ok(json!(installed.join("\n")))
}

/// Match realpathSync.native for record keys and display. Keep the original
/// canonical path for filesystem operations, including long Windows names.
pub(crate) fn canonical_path_spelling(path: &Path) -> String {
    let path = path.to_string_lossy();
    if cfg!(windows) {
        windows_path_spelling(&path)
    } else {
        path.into_owned()
    }
}

pub(crate) fn windows_path_spelling(path: &str) -> String {
    if let Some(network) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{network}");
    }
    if let Some(disk) = path.strip_prefix(r"\\?\")
        && let [drive, b':', b'\\', ..] = disk.as_bytes()
        && drive.is_ascii_alphabetic()
    {
        return disk.to_owned();
    }
    path.to_owned()
}

#[cfg(test)]
#[path = "agents/tests.rs"]
mod tests;
