use std::{collections::HashMap, ffi::OsString, io, path::Path, time::Duration};

use storybench_core::{Result, error};

use super::process::execute;
use crate::agents::{PLUGINS, native_plugin};

pub(crate) const WHISPER_ARGS: &[&str] = &["run", "--python", "3.12", "--with", "faster-whisper"];

const LOAD_MODEL: &str = r#"from faster_whisper import WhisperModel
def load(offline):
    return WhisperModel("large-v3-turbo", device="cpu", compute_type="int8", local_files_only=offline)
try:
    model = load(True)
except (OSError, ValueError, RuntimeError):
    model = load(False)
"#;

pub async fn prepare_production(
    tools: Option<&Path>,
    mut env: HashMap<String, String>,
    mut progress: impl FnMut(&str),
) -> Result<()> {
    let tools = tools.map(std::path::absolute).transpose()?;
    let package = |name| match &tools {
        Some(tools) => Ok(tools.join(name)),
        None => native_plugin(name),
    };
    let video = package(PLUGINS[0])?.join("tools");
    let slides = package(PLUGINS[1])?.join("tools");
    if !video.join("transcribe.py").exists() {
        return Err(error(
            400,
            "Missing transcribe.py. Check the video pipeline source.",
        ));
    }

    // Keep uv and the plugin checks outside any checkout or production.
    let temp = tempfile::Builder::new()
        .prefix("storybench-tools-")
        .tempdir()?;
    env.insert("UV_NO_PROJECT".to_owned(), "1".to_owned());
    let python = if cfg!(windows) { "python" } else { "python3" };
    let check = |file: &Path, deep: bool| {
        let mut args = vec![
            OsString::from("-B"),
            file.as_os_str().to_owned(),
            OsString::from("check"),
        ];
        if deep {
            args.push(OsString::from("--deep"));
        }
        args
    };
    let channel = video.join("channel.py");
    let whisper = WHISPER_ARGS
        .iter()
        .copied()
        .chain(["python", "-c", LOAD_MODEL])
        .map(OsString::from)
        .collect();
    for (label, program, args) in [
        ("Video tools", python, check(&channel, false)),
        (
            "Slide rendering",
            python,
            check(&slides.join("deck.py"), true),
        ),
        (
            "Whisper speech model (large-v3-turbo, about 1.6 GB on first download)",
            "uv",
            whisper,
        ),
        (
            "Screen text and speech recognition",
            python,
            check(&channel, true),
        ),
    ] {
        progress(label);
        let result = execute(
            program.as_ref(),
            &args,
            temp.path(),
            &env,
            Duration::from_secs(1800),
            1024 * 1024,
        )
        .await;
        let problem = match result {
            Ok(output) if output.status.success() => continue,
            Ok(output) => {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let failures = stdout
                    .lines()
                    .filter(|line| {
                        ["MISSING", "FAILED", "OLD"]
                            .iter()
                            .any(|prefix| line.starts_with(prefix))
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                if !failures.is_empty() {
                    failures
                } else {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    stderr
                        .trim()
                        .lines()
                        .last()
                        .filter(|line| !line.is_empty())
                        .map(|line| line.chars().take(300).collect())
                        .unwrap_or_else(|| {
                            output
                                .status
                                .code()
                                .map_or_else(|| output.status.to_string(), |code| code.to_string())
                        })
                }
            }
            Err(cause)
                if cause
                    .downcast_ref::<io::Error>()
                    .is_some_and(|e| e.kind() == io::ErrorKind::NotFound) =>
            {
                "ENOENT".to_owned()
            }
            Err(cause) => cause.to_string(),
        };
        let repair = if cfg!(windows) {
            "Run the Windows installer with production tools selected."
        } else {
            "Run ./install.sh --deps --plugins from the Storybench source."
        };
        return Err(error(400, format!("{label} failed. {problem} {repair}")));
    }
    temp.close()?;
    Ok(())
}
