use std::{
    collections::HashMap,
    ffi::{OsStr, OsString},
    path::Path,
    process::{Output, Stdio},
    time::Duration,
};

use storybench_core::{Result, error};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    time::timeout,
};

pub(super) async fn execute(
    program: &OsStr,
    args: &[OsString],
    cwd: &Path,
    env: &HashMap<String, String>,
    duration: Duration,
    limit: usize,
) -> Result<Output> {
    #[cfg(windows)]
    let resolved = resolve_windows_program(program, env);
    #[cfg(windows)]
    let program = resolved.as_os_str();
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .envs(env)
        .env("PWD", cwd)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command.spawn()?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let (status, stdout, stderr) = timeout(duration, async {
        tokio::try_join!(
            async { Ok(child.wait().await?) },
            collect(stdout, limit),
            collect(stderr, limit)
        )
    })
    .await
    .map_err(|_| error(400, "ETIMEDOUT"))??;
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

async fn collect(stream: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    stream
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > limit {
        return Err(error(400, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"));
    }
    Ok(bytes)
}

#[cfg(windows)]
fn resolve_windows_program(program: &OsStr, env: &HashMap<String, String>) -> OsString {
    let file = Path::new(program);
    if file.components().count() > 1 {
        return program.to_owned();
    }
    let path = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
        .map(|(_, value)| value)
        .filter(|value| !value.is_empty());
    let filename = if file.extension().is_none() {
        file.with_extension("exe")
    } else {
        file.to_owned()
    };
    path.into_iter()
        .flat_map(std::env::split_paths)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&filename))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| file.to_owned())
        .into_os_string()
}
