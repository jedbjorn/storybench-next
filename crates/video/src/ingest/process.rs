use std::{
    collections::HashMap,
    env,
    ffi::OsString,
    io,
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    sync::LazyLock,
    time::Duration,
};

use regex::Regex;
use storybench_core::{Result, error, executable};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
};

use crate::Run;

type Environment = HashMap<String, String>;

const MAX_STDOUT: usize = 128 * 1024;
static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{2,3}):([0-5][0-9]|60)\.([0-9]) / [0-9]{2,3}:(?:[0-5][0-9]|60)\.[0-9]$")
        .expect("valid Whisper timestamp pattern")
});

// Keep the desktop runtime's tool and cache locations. In particular, uv must
// not read project, Python, package index, or network settings from this process.
pub(super) fn local_env(environment: &Environment) -> Environment {
    let get = |name| {
        if cfg!(windows) {
            environment
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value)
        } else {
            environment.get(name)
        }
    };
    let mut result = Environment::new();
    for name in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "SYSTEMROOT",
        "WINDIR",
        "TMPDIR",
        "TMP",
        "TEMP",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "UV_CACHE_DIR",
        "UV_PYTHON_INSTALL_DIR",
        "HF_HOME",
        "HF_HUB_CACHE",
        "HUGGINGFACE_HUB_CACHE",
    ] {
        if let Some(value) = get(name).filter(|value| Path::new(value).is_absolute()) {
            result.insert(name.to_owned(), value.clone());
        }
    }
    let path = env::split_paths(get("PATH").map_or("", String::as_str))
        .filter(|entry| entry.is_absolute());
    let path = env::join_paths(path).unwrap_or_default();
    result.insert("PATH".to_owned(), path.to_string_lossy().into_owned());
    result
}

fn find_executable(name: &str, environment: &Environment) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    env::split_paths(&environment["PATH"])
        .map(|dir| dir.join(&name))
        .find(|path| executable(path))
}

pub(super) struct LocalCommand<'a> {
    pub name: &'static str,
    pub args: Vec<OsString>,
    pub env: &'a Environment,
    pub cwd: &'a Path,
    pub stdin: Stdio,
    pub timeout: Duration,
    pub failure: &'a str,
    pub speech_duration: Option<f64>,
}

impl LocalCommand<'_> {
    pub async fn run(self, run: &Run) -> Result<Vec<u8>> {
        run.check()?;
        let missing = || {
            error(
                400,
                format!(
                    "{} is unavailable. Install Storybench production tools.",
                    self.name
                ),
            )
        };
        let program = find_executable(self.name, self.env).ok_or_else(missing)?;
        let mut command = Command::new(program);
        command
            .args(self.args)
            .current_dir(self.cwd)
            .env_clear()
            .envs(self.env)
            .stdin(self.stdin)
            .stdout(Stdio::piped())
            .stderr(if self.speech_duration.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
            command.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        let child = command.spawn().map_err(|problem| {
            if problem.kind() == io::ErrorKind::NotFound {
                missing()
            } else {
                error(400, self.failure)
            }
        })?;
        let mut process = RunningCommand { child, done: false };
        let outcome = tokio::select! {
            biased;
            _ = run.cancel.cancelled() => Err(run.check().unwrap_err()),
            _ = tokio::time::sleep(self.timeout) => Err(error(
                400,
                format!("{} timed out during video ingestion.", self.name),
            )),
            result = process.capture(self.speech_duration, run) => result,
        };
        match outcome {
            Ok((output, status)) => {
                process.done = true;
                run.check()?;
                if !status.success() {
                    return Err(error(400, self.failure));
                }
                Ok(output)
            }
            Err(problem) => {
                process.stop();
                let _ = process.child.wait().await;
                Err(problem)
            }
        }
    }
}

struct RunningCommand {
    child: Child,
    done: bool,
}

impl RunningCommand {
    async fn capture(
        &mut self,
        speech_duration: Option<f64>,
        run: &Run,
    ) -> Result<(Vec<u8>, ExitStatus)> {
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            // Best effort, as for the desktop's other background workers.
            let _ = Command::new("/usr/bin/renice")
                .args(["10", "-p", &pid.to_string()])
                .env_clear()
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status()
                .await;
        }
        let stdout = self.child.stdout.take().expect("piped command output");
        let stderr = self.child.stderr.take();
        let (output, ()) = tokio::try_join!(read_stdout(stdout), async {
            if let (Some(stderr), Some(duration)) = (stderr, speech_duration) {
                read_progress(stderr, duration, run).await?;
            }
            Ok(())
        })?;
        // Wait for the pipes to close before reaping the leader. A cancelled
        // uv wrapper may still have a Python child holding the pipes open.
        Ok((output, self.child.wait().await?))
    }

    fn stop(&mut self) {
        if self.done {
            return;
        }
        self.done = true;
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            let _ = std::process::Command::new("/bin/kill")
                .args(["-KILL", "--", &format!("-{pid}")])
                .env_clear()
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let _ = self.child.start_kill();
    }
}

impl Drop for RunningCommand {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn read_stdout(stdout: impl AsyncRead + Unpin) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    stdout
        .take((MAX_STDOUT + 1) as u64)
        .read_to_end(&mut output)
        .await?;
    if output.len() > MAX_STDOUT {
        return Err(error(
            400,
            "Video ingestion command returned too much data.",
        ));
    }
    Ok(output)
}

async fn read_progress(mut stderr: impl AsyncRead + Unpin, duration: f64, run: &Run) -> Result<()> {
    let mut buffer = [0; 4096];
    let mut tail = Vec::new();
    let mut latest = 0.0;
    loop {
        let read = stderr.read(&mut buffer).await?;
        if read == 0 {
            return Ok(());
        }
        tail.extend_from_slice(&buffer[..read]);
        let mut lines = tail.split(|byte| matches!(byte, b'\r' | b'\n')).peekable();
        while let Some(line) = lines.next() {
            if lines.peek().is_none() && line.len() > 64 {
                break;
            }
            let Some(time) = std::str::from_utf8(line)
                .ok()
                .and_then(|line| TIMESTAMP.captures(line))
            else {
                continue;
            };
            let number = |index: usize| time[index].parse::<f64>().unwrap_or_default();
            let elapsed = number(1) * 60.0 + number(2) + number(3) / 10.0;
            if elapsed > latest && elapsed <= duration + 0.1 {
                latest = elapsed;
                (run.progress)(serde_json::Value::Null);
                run.check()?;
            }
        }
        let start = tail
            .iter()
            .rposition(|byte| matches!(byte, b'\r' | b'\n'))
            .map_or(0, |index| index + 1);
        if tail.len() - start > 64 {
            tail.clear();
        } else {
            tail.drain(..start);
        }
    }
}
