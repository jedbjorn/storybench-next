use super::interaction::{Request, unsupported};
use super::*;
use std::{io, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout},
    task::JoinHandle,
    time::{Instant, sleep_until},
};

#[derive(Debug)]
struct Exited {
    settings: bool,
}

impl std::fmt::Display for Exited {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Codex app-server exited")
    }
}

impl std::error::Error for Exited {}

pub(super) fn stopped() -> anyhow::Error {
    anyhow!("Codex stopped.")
}

pub(super) struct App {
    child: Child,
    stdout: Lines<BufReader<ChildStdout>>,
    input: Option<mpsc::UnboundedSender<Value>>,
    writer: Option<JoinHandle<io::Result<()>>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    stderr_reader: JoinHandle<()>,
    sequence: u64,
    listing: bool,
    connector: bool,
}

impl App {
    pub(super) fn spawn(
        launcher: &Launcher,
        overrides: &[&str],
        listing: bool,
        connector: bool,
        background: bool,
    ) -> Result<Self> {
        let mut command = launcher.command();
        command.args(["app-server", "--stdio"]);
        for setting in overrides {
            command.args(["-c", setting]);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        if background {
            run_in_background(&child);
        }
        let mut stdin = child.stdin.take().expect("piped Codex stdin");
        let stdout = BufReader::new(child.stdout.take().expect("piped Codex stdout")).lines();
        let mut stderr_pipe = child.stderr.take().expect("piped Codex stderr");
        let stderr = Arc::new(Mutex::new(Vec::new()));
        let stderr_reader = {
            let stderr = stderr.clone();
            tokio::spawn(async move {
                let mut chunk = [0; 4096];
                while let Ok(n @ 1..) = stderr_pipe.read(&mut chunk).await {
                    let mut buffer = stderr.lock();
                    buffer.extend_from_slice(&chunk[..n]);
                    let excess = buffer.len().saturating_sub(8000);
                    buffer.drain(..excess);
                }
            })
        };
        let (input, mut outgoing) = mpsc::unbounded_channel::<Value>();
        // A slow stdin must not block reading stdout or noticing cancellation.
        let writer = tokio::spawn(async move {
            while let Some(message) = outgoing.recv().await {
                let mut line = message.to_string();
                line.push('\n');
                stdin.write_all(line.as_bytes()).await?;
            }
            stdin.shutdown().await
        });
        Ok(Self {
            child,
            stdout,
            input: Some(input),
            writer: Some(writer),
            stderr,
            stderr_reader,
            sequence: 0,
            listing,
            connector,
        })
    }

    pub(super) async fn initialize(&mut self, cancel: &CancellationToken) -> Result<()> {
        self.rpc(
            "initialize",
            json!({
                "clientInfo": {"name":"storybench", "title":"Storybench", "version":"2"},
                "capabilities": {"experimentalApi":self.connector}
            }),
            cancel,
        )
        .await?;
        self.send(json!({"method":"initialized", "params":{}}))
    }

    pub(super) fn send(&self, message: Value) -> Result<()> {
        let input = self
            .input
            .as_ref()
            .ok_or_else(|| anyhow!("Codex closed its input."))?;
        input
            .send(message)
            .map_err(|_| anyhow!("Codex closed its input."))
    }

    pub(super) fn begin(&mut self, method: &str, params: Value) -> Result<u64> {
        self.sequence += 1;
        self.send(json!({"id":self.sequence, "method":method, "params":params}))?;
        Ok(self.sequence)
    }

    pub(super) async fn read(&mut self, pending: &str) -> Result<Value> {
        loop {
            let line = tokio::select! {
                biased;
                line = self.stdout.next_line() => line,
                result = async { self.writer.as_mut().expect("running Codex input writer").await }, if self.writer.is_some() => {
                    self.writer.take();
                    result??;
                    return Err(anyhow!("Codex closed its input."));
                }
            };
            match line {
                Ok(Some(ref value)) if value.trim().is_empty() => continue,
                Ok(Some(value)) => {
                    return serde_json::from_str::<Value>(&value)
                        .ok()
                        .filter(Value::is_object)
                        .ok_or_else(|| anyhow!("Invalid response from the Codex app-server."));
                }
                Ok(None) => {
                    return Err(Exited {
                        settings: self.listing
                            || matches!(
                                pending,
                                "config/read" | "model/list" | "configRequirements/read"
                            ),
                    }
                    .into());
                }
                Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                    return Err(anyhow!("Invalid response from the Codex app-server."));
                }
                Err(error) => return Err(error.into()),
            }
        }
    }

    pub(super) async fn rpc(
        &mut self,
        method: &str,
        params: Value,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        if cancel.is_cancelled() {
            return Err(stopped());
        }
        let id = self.begin(method, params)?;
        let deadline = Instant::now()
            + Duration::from_secs(if method == "mcpServer/tool/call" {
                100
            } else {
                60
            });
        loop {
            let message = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(stopped()),
                _ = sleep_until(deadline) => return Err(anyhow!("Codex timed out during {method}")),
                message = self.read(method) => message?,
            };
            let incoming = message["method"].s();
            if incoming.is_empty() && message["id"] == id {
                return rpc_result(method, message);
            }
            if !incoming.is_empty() && !message["id"].is_null() {
                let id = &message["id"];
                let response = if self.connector {
                    unsupported(id, "Unsupported")
                } else {
                    Request::new(&message, None, false).answer(None).await
                };
                self.send(response)?;
            }
        }
    }

    pub(super) async fn finish<T>(mut self, result: Result<T>) -> Result<T> {
        // Codex needs EOF to save the rollout and stop its MCP children. Wait
        // for the process so a subsequent resume can acquire its writer lock.
        self.input.take();
        let exit = {
            let mut stdout = tokio::io::sink();
            let drain = tokio::io::copy(self.stdout.get_mut(), &mut stdout);
            tokio::pin!(drain);
            let wait = self.child.wait();
            tokio::pin!(wait);
            timeout(Duration::from_secs(3), async {
                tokio::select! {
                    status = &mut wait => status,
                    _ = &mut drain => wait.await,
                }
            })
            .await
        };
        let status = match exit {
            Ok(status) => status.ok(),
            Err(_) => {
                let _ = self.child.kill().await;
                self.child.wait().await.ok()
            }
        };
        let Err(error) = &result else { return result };
        let Some(exit) = error.downcast_ref::<Exited>() else {
            return result;
        };
        if exit.settings {
            return Err(anyhow!("Codex exited while reading model settings."));
        }
        // Usually the pipe is at EOF now. Do not wait on a stray descendant
        // keeping stderr open after its parent has exited.
        let _ = timeout(Duration::from_millis(50), &mut self.stderr_reader).await;
        let stderr = self.stderr.lock();
        let detail = tail(&String::from_utf8_lossy(&stderr), 2000);
        let code = status
            .and_then(|status| status.code())
            .map_or_else(|| "null".into(), |code| code.to_string());
        Err(anyhow!(
            "Codex exited before the turn completed ({code}). {}",
            detail.trim()
        ))
    }
}

impl Drop for App {
    fn drop(&mut self) {
        if let Some(writer) = &self.writer {
            writer.abort();
        }
        self.stderr_reader.abort();
    }
}

pub(super) fn rpc_result(method: &str, mut message: Value) -> Result<Value> {
    if !message["error"].yes() {
        return Ok(message["result"].take());
    }
    match method {
        "configRequirements/read" | "account/read" => Ok(json!({})),
        "config/read" | "model/list" => {
            Err(anyhow!("Could not read the current Codex model settings."))
        }
        _ => {
            let detail = message["error"]["message"].as_str().unwrap_or("undefined");
            Err(anyhow!("Codex {method} failed. {detail}"))
        }
    }
}
