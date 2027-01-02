use std::{env, path::Path};

use serde_json::{Value, json};
use storybench_core::{Result, checked_path, error, resources};
use storybench_store::RETIRED_SHORTS_GUIDANCE;

use super::{PLUGINS, native_plugin, quote};
use crate::plugins::WHISPER_ARGS;

#[path = "prompts.rs"]
mod prompts;
use prompts::*;

const VIDEO_STEPS: &[&str] = &[
    "setup",
    "draft",
    "redact",
    "clips",
    "hype",
    "headshot",
    "thumbnails",
    "publish",
];
const SLIDE_STEPS: &[&str] = &["setup", "brand", "outline", "footage", "build", "export"];

pub(super) const PYTHON: &str = if cfg!(windows) { "python" } else { "python3" };
pub(super) const MAC_PATH: &str = if cfg!(target_arch = "x86_64") {
    "/usr/local/opt/python@3.14/libexec/bin:/usr/local/bin:/opt/homebrew/opt/python@3.14/libexec/bin:/opt/homebrew/bin"
} else {
    "/opt/homebrew/opt/python@3.14/libexec/bin:/opt/homebrew/bin:/usr/local/opt/python@3.14/libexec/bin:/usr/local/bin"
};

pub(super) fn python() -> String {
    python_for(cfg!(target_os = "macos"))
}

fn python_for(macos: bool) -> String {
    if macos {
        format!(r#"env PATH="{MAC_PATH}:$PATH" python3"#)
    } else {
        PYTHON.to_owned()
    }
}

fn pipeline_commands(
    plan: &mut Value,
    entry: &Path,
    workspace: &Path,
    configured: bool,
    macos: bool,
) {
    // Managed plugins live inside the signed app. Local imports must not
    // write bytecode even when a client runs just one command.
    let flags = if macos { " -B" } else { "" };
    let run = format!(
        "{}{flags} {}",
        python_for(macos),
        quote(&entry.to_string_lossy())
    );
    let workspace_arg = quote(&workspace.to_string_lossy());
    if configured {
        plan["inspect"] = json!(format!("{run} show --dir {workspace_arg} --json"));
    } else {
        plan["init"] = json!(format!("{run} init {workspace_arg}"));
    }
    plan["check"] = json!(format!("{run} check --deep"));
}

#[cfg(any(test, windows))]
fn windows_shell(runtime: &Path, resources: &Path) -> String {
    use super::powershell_quote;

    let (dirs, tessdata) = storybench_core::runtime_env::windows_tools(runtime, resources);
    let mut path = String::new();
    for dir in dirs {
        let dir = dir.to_string_lossy().replace('/', "\\");
        if dir.contains(';') {
            path.push_str(&format!("\"{dir}\""));
        } else {
            path.push_str(&dir);
        }
        path.push(';');
    }
    let mut setup = format!("$env:Path = {} + $env:Path", powershell_quote(&path));
    if let Some(tessdata) = tessdata {
        setup.push_str(&format!(
            "\n$env:TESSDATA_PREFIX = {}",
            powershell_quote(&tessdata.to_string_lossy().replace('/', "\\"))
        ));
    }
    setup
}

#[cfg(not(windows))]
fn mac_shell() -> String {
    format!("export PATH=\"{MAC_PATH}:$PATH\"\nexport PYTHONDONTWRITEBYTECODE=1")
}

fn shell() -> Result<Option<String>> {
    #[cfg(windows)]
    {
        let exe = env::current_exe()?;
        Ok(exe.parent().map(|dir| windows_shell(dir, &resources())))
    }
    #[cfg(not(windows))]
    Ok(cfg!(target_os = "macos").then(mac_shell))
}

fn transcription(tools: &Path) -> Value {
    let script = quote(&tools.join("transcribe.py").to_string_lossy());
    json!({
        "extract": "ffmpeg -n -i INPUT -map 0:a:0 -ac 1 -ar 16000 -c:a pcm_s16le work/audio.wav",
        "transcribe": format!("uv {} {script} work/audio.wav work", WHISPER_ARGS.join(" ")),
        "instructions": "Use a fresh work directory. Replace INPUT with the quoted source path and select the speech track. Use the channel language (--language), glossary (--prompt) and recording.transcribe.model (--model, default large-v3-turbo). Quote values as data. Read work/transcript.txt and check word times in work/transcript.json. Run locally on CPU. Ask before downloading a missing model. Never upload audio."
    })
}

pub fn pipeline(mode: &str, step: &str, folder: &Path) -> Result<Value> {
    let (plugin, steps, workspace_dir, profile_name, entry_name) = match mode {
        "video" => (
            PLUGINS[0],
            VIDEO_STEPS,
            "Pipeline/Video",
            "channel.json",
            "channel.py",
        ),
        "slides" => (
            PLUGINS[1],
            SLIDE_STEPS,
            "Pipeline/Slides",
            "presentations.json",
            "deck.py",
        ),
        _ => return Err(error(400, "Choose pipeline mode video or slides.")),
    };
    if !steps.contains(&step) {
        return Err(error(
            400,
            format!("Choose a {mode} step: {}", steps.join(", ")),
        ));
    }
    let base = native_plugin(plugin)?;
    let tools = base.join("tools");
    let skill = base.join("skills").join(step).join("SKILL.md");
    let delegation = base.join("delegation.md");
    let entry = tools.join(entry_name);
    for file in [&skill, &delegation, &entry] {
        if !file.exists() {
            return Err(error(
                400,
                format!(
                    "Repair the Storybench installation. Missing plugin file at {}",
                    file.display()
                ),
            ));
        }
    }
    let workspace = checked_path(folder, workspace_dir)?;
    let profile = checked_path(&workspace, profile_name)?;
    let configured = profile.exists();
    let video = mode == "video";
    let shell = shell()?;
    let mut plan = json!({
        "skill": skill, "steps": steps, "tools": tools, "delegation": delegation,
        "workspace": workspace, "profile": profile, "configured": configured,
    });
    if !video && matches!(step, "outline" | "build") {
        plan["example"] = json!({
            "source": resources().join("examples").join("line-atlas").join("source"),
            "usage": "Optional example of custom SVG reveals tied to speaker notes. Study one slide if useful. Invent imagery for this subject."
        });
    }
    if !configured {
        plan["setup"] = json!(base.join("skills").join("setup").join("SKILL.md"));
    }
    if let Some(script) = &shell {
        plan["shell"] = json!(script);
    }
    pipeline_commands(
        &mut plan,
        &entry,
        &workspace,
        configured,
        cfg!(target_os = "macos"),
    );
    if video && matches!(step, "setup" | "draft" | "clips" | "hype" | "publish") {
        plan["speech"] = transcription(&tools);
    }
    let worker = env::var("STORYBENCH_WORKER").as_deref() == Ok("1");
    plan["handoff"] = json!(handoff(video, step, shell.is_some(), worker));
    Ok(plan)
}

fn handoff(video: bool, step: &str, shell: bool, worker: bool) -> Vec<String> {
    let publishing = video && matches!(step, "publish" | "thumbnails");
    let mut handoff = Vec::new();
    if shell {
        let terminal = if cfg!(windows) {
            "PowerShell"
        } else {
            "terminal"
        };
        handoff.push(format!(
            "Apply shell in every {terminal} session, including workers."
        ));
    }
    let mut prompts = vec![CHECK];
    if cfg!(target_os = "macos") {
        prompts.push(HOMEBREW);
    }
    if !video && matches!(step, "setup" | "outline" | "footage") {
        prompts.push(SLIDE_SPEECH);
    }
    prompts.push(READ_STEP);
    if step == "setup" {
        prompts.extend([WORK_LIST, MANAGEMENT]);
        if video {
            prompts.push(SOURCE_IMPORT);
        }
    }
    if matches!(step, "setup" | "draft" | "outline" | "build" | "clips") {
        prompts.push(HTML);
    }
    prompts.push(WORKSPACE);
    if matches!(step, "setup" | "brand") {
        prompts.push(STYLE);
    }
    if (video && matches!(step, "draft" | "clips" | "hype"))
        || (!video && matches!(step, "outline" | "build"))
    {
        prompts.push(STORY);
    }
    prompts.push(TARGETS);
    if video && matches!(step, "draft" | "clips") {
        prompts.push(VIDEO_TOOLS);
    }
    if video {
        prompts.extend([RETIRED_SHORTS_GUIDANCE, FEEDBACK, STAGED]);
    }
    if publishing {
        prompts.extend([PUBLISH_COPY, PUBLISH_CANVA, PUBLISH_ATTACH]);
    }
    prompts.push(if worker { WORKER } else { DELEGATION });
    handoff.extend(prompts.into_iter().map(str::to_owned));
    if !publishing {
        let output = if video { VIDEO_OUTPUT } else { SLIDE_OUTPUT };
        handoff.push(format!("{output} {REGISTER_OUTPUT}"));
    }
    if !video && matches!(step, "brand" | "build" | "export") {
        handoff.extend([SLIDE_OPTIONS.to_owned(), SLIDE_CANVA.to_owned()]);
    }
    if video {
        if step == "publish" {
            handoff.extend([RETENTION.to_owned(), RETAINED_FILES.to_owned()]);
        }
    } else {
        handoff.push(
            if step == "build" {
                SLIDE_BUILD
            } else {
                SLIDE_DELIVER
            }
            .to_owned(),
        );
    }
    handoff
}

#[cfg(test)]
#[path = "pipeline_tests.rs"]
mod tests;
