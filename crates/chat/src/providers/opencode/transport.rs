use super::{LaunchRules, Launcher, configuration, interactions::proxy_env, valid_label};
use crate::key_proxy;
use anyhow::{Result, anyhow};
use regex::Regex;
use reqwest::{Client, Method, Response, StatusCode, header};
use serde_json::Value;
use std::{fmt, future::Future, path::Path, process::Stdio, sync::LazyLock, time::Duration};
use tokio::{
    io::{self, AsyncBufReadExt, BufReader},
    process::{Child, ChildStdout},
    task::JoinHandle,
    time,
};
use tokio_util::sync::CancellationToken;

pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug)]
pub(super) struct Notice {
    message: String,
    status: Option<StatusCode>,
}

impl Notice {
    pub(super) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
        }
    }

    pub(super) fn status(error: &anyhow::Error) -> Option<u16> {
        error
            .downcast_ref::<Self>()?
            .status
            .map(|status| status.as_u16())
    }

    fn from_response(status: StatusCode, body: &Value) -> Self {
        let tag = body["_tag"].as_str().filter(|tag| valid_label(tag, 80));
        let suffix = tag.map(|tag| format!(" {tag}")).unwrap_or_default();
        Self {
            message: format!(
                "OpenCode request failed (HTTP {}{suffix}). Check the session and OpenCode configuration.",
                status.as_u16()
            ),
            status: Some(status),
        }
    }
}

impl fmt::Display for Notice {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for Notice {}

pub(super) fn outdated() -> Notice {
    Notice::new("Update OpenCode to 2.x to use it in Storybench.")
}

fn stopped() -> Notice {
    Notice::new("OpenCode stopped unexpectedly. Check that it starts with opencode serve.")
}

pub(super) fn cancelled() -> anyhow::Error {
    storybench_core::error(499, "OpenCode turn cancelled.")
}

pub(super) struct Server {
    pub(super) api: Api,
    process: Process,
    // Drop the per-process leases on normal close, timeouts and abandoned turns.
    _proxy: Option<key_proxy::Proxy>,
}

impl Server {
    pub(super) async fn start(
        launcher: &Launcher,
        home: &Path,
        mcp: &Value,
        rules: &LaunchRules,
        background: bool,
        cancel: &CancellationToken,
    ) -> Result<Self> {
        let proxy = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancelled()),
            proxy = key_proxy::start(home) => proxy.map_err(|_| {
                Notice::new("Could not start the OpenCode key proxy. Check the saved OpenCode keys.")
            })?,
        };
        let overlays = proxy.as_ref().map_or(&[][..], key_proxy::Proxy::overlays);
        let config = configuration(launcher, mcp, rules, overlays)?;
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let password = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let mut command = launcher.command();
        for (index, overlay) in overlays.iter().enumerate() {
            let (token, url) = proxy_env(index);
            command
                .env(token, &overlay.token)
                .env(url, &overlay.base_url);
        }
        command
            .args(["serve", "--hostname=127.0.0.1", "--port=0"])
            .env("OPENCODE_SERVER_USERNAME", "opencode")
            .env("OPENCODE_PASSWORD", &password)
            .env("OPENCODE_SERVER_PASSWORD", &password)
            .env("OPENCODE_CONFIG_CONTENT", config)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        command.process_group(0);

        let child = command.spawn()?;
        if background {
            super::super::run_in_background(&child);
        }
        let mut process = Process::new(child);
        let mut stdout = BufReader::new(process.child.stdout.take().expect("piped stdout"));
        let ready = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(cancelled()),
            _ = process.child.wait() => Err(stopped().into()),
            ready = time::timeout(Duration::from_secs(45), ready(&mut stdout)) => {
                match ready {
                    Ok(result) => result,
                    Err(_) => Err(Notice::new("OpenCode did not start in time.").into()),
                }
            },
        };
        let api = ready.and_then(|port| Api::new(port, password, &launcher.cwd));
        match api {
            Ok(api) => {
                process.stdout = Some(tokio::spawn(async move {
                    let _ = io::copy(&mut stdout, &mut io::sink()).await;
                }));
                Ok(Self {
                    api,
                    process,
                    _proxy: proxy,
                })
            }
            Err(error) => {
                process.close().await;
                Err(error)
            }
        }
    }

    pub(super) async fn monitor<T>(&mut self, work: impl Future<Output = Result<T>>) -> Result<T> {
        tokio::select! {
            biased;
            _ = self.process.child.wait() => Err(stopped().into()),
            result = work => result,
        }
    }

    pub(super) async fn exit_error<T>(
        &mut self,
        result: Result<T>,
        cancel: &CancellationToken,
    ) -> Result<T> {
        if result.is_ok() {
            return result;
        }
        // A dying server can break its connections just before exiting.
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(cancelled()),
            _ = self.process.child.wait() => Err(stopped().into()),
            _ = time::sleep(Duration::from_millis(300)) => result,
        }
    }

    pub(super) async fn close(self) {
        self.process.close().await;
    }
}

struct Process {
    child: Child,
    #[cfg(unix)]
    group: Option<i32>,
    stdout: Option<JoinHandle<()>>,
}

impl Process {
    fn new(child: Child) -> Self {
        Self {
            #[cfg(unix)]
            group: child.id().and_then(|id| i32::try_from(id).ok()),
            child,
            stdout: None,
        }
    }

    #[cfg(unix)]
    fn signal_group(&self, signal: i32) {
        if let Some(group) = self.group {
            // The child was started in its own group. Tool processes can
            // outlive the group leader.
            unsafe { libc::kill(-group, signal) };
        }
    }

    async fn close(mut self) {
        #[cfg(unix)]
        self.signal_group(libc::SIGTERM);
        #[cfg(windows)]
        let _ = self.child.start_kill();
        let _ = time::timeout(Duration::from_millis(1200), self.child.wait()).await;
        #[cfg(unix)]
        self.signal_group(libc::SIGKILL);
        #[cfg(unix)]
        {
            self.group = None;
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        if let Some(stdout) = self.stdout.take() {
            stdout.abort();
        }
        #[cfg(unix)]
        self.signal_group(libc::SIGKILL);
        // Launcher also sets kill_on_drop for the child itself.
    }
}

async fn ready(stdout: &mut BufReader<ChildStdout>) -> Result<u16> {
    static COLOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[0-9;]*m").unwrap());
    static LISTENING: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(opencode )?server listening on http://127\.0\.0\.1:([0-9]{1,5})/?\r?\n$")
            .unwrap()
    });
    let mut line = Vec::new();
    let mut long_line = false;
    loop {
        let buffer = stdout.fill_buf().await?;
        if buffer.is_empty() {
            return Err(stopped().into());
        }
        let end = buffer.iter().position(|byte| *byte == b'\n');
        let used = end.map_or(buffer.len(), |end| end + 1);
        long_line |= line.len() + used > 4096;
        if !long_line {
            line.extend_from_slice(&buffer[..used]);
        }
        stdout.consume(used);
        if end.is_none() {
            continue;
        }
        let decoded = String::from_utf8_lossy(&line);
        let plain = COLOR.replace_all(&decoded, "");
        if let Some(parts) = LISTENING.captures(&plain) {
            if parts.get(1).is_some() {
                return Err(outdated().into());
            }
            if let Ok(port) = parts[2].parse::<u16>() {
                return Ok(port);
            }
        }
        line.clear();
        long_line = false;
    }
}

#[derive(Clone)]
pub(super) struct Api {
    http: Client,
    origin: String,
    password: String,
    directory: String,
}

impl Api {
    pub(super) fn new(port: u16, password: String, cwd: &Path) -> Result<Self> {
        let http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .http1_only()
            .pool_max_idle_per_host(0)
            .build()
            .map_err(|_| anyhow!("Could not start the OpenCode connection."))?;
        Ok(Self {
            http,
            origin: format!("http://127.0.0.1:{port}"),
            password,
            directory: cwd.to_string_lossy().into_owned(),
        })
    }

    async fn request(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Response> {
        let stream = path == "/api/event";
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.origin))
            .basic_auth("opencode", Some(&self.password))
            .header(
                header::ACCEPT,
                if stream {
                    "text/event-stream"
                } else {
                    "application/json"
                },
            );
        let resource = path.trim_start_matches("/api/").split(['/', '?']).next();
        if matches!(resource, Some("model" | "agent" | "provider" | "location")) {
            request = request.query(&[("location[directory]", &self.directory)]);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request
            .send()
            .await
            .map_err(|_| anyhow!("Could not communicate with OpenCode."))?;
        let kind = content_type(&response);
        if (stream && response.status() == StatusCode::OK && kind != "text/event-stream")
            || kind == "text/html"
        {
            return Err(outdated().into());
        }
        Ok(response)
    }

    async fn json(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
        parse_json(self.request(method, path, body).await?).await
    }

    pub(super) async fn get(&self, path: &str) -> Result<Value> {
        self.json(Method::GET, path, None).await
    }

    pub(super) async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        self.json(Method::POST, path, Some(body)).await
    }

    pub(super) async fn patch(&self, path: &str, body: &Value) -> Result<Value> {
        self.json(Method::PATCH, path, Some(body)).await
    }

    pub(super) async fn delete(&self, path: &str) -> Result<Value> {
        self.json(Method::DELETE, path, None).await
    }

    pub(super) async fn events(&self) -> Result<Events> {
        let response = self.request(Method::GET, "/api/event", None).await?;
        if response.status() != StatusCode::OK {
            parse_json(response).await?;
            return Err(anyhow!("Invalid response from OpenCode."));
        }
        Ok(Events {
            response,
            buffer: Vec::new(),
            offset: 0,
        })
    }
}

fn content_type(response: &Response) -> String {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

async fn parse_json(response: Response) -> Result<Value> {
    static JSON_TYPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bjson\b").unwrap());
    let status = response.status();
    let json_type = JSON_TYPE.is_match(&content_type(&response));
    let bytes = response
        .bytes()
        .await
        .map_err(|_| anyhow!("Could not read the OpenCode response."))?;
    let text = String::from_utf8_lossy(&bytes);
    let parsed = json_type
        .then(|| serde_json::from_str::<Value>(&text).ok())
        .flatten();
    if !status.is_success() {
        return Err(Notice::from_response(status, &parsed.unwrap_or_default()).into());
    }
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    parsed.ok_or_else(|| anyhow!("Invalid response from OpenCode."))
}

pub(super) struct Events {
    response: Response,
    buffer: Vec<u8>,
    offset: usize,
}

impl Events {
    pub(super) async fn next(&mut self) -> Result<Value> {
        let mut scanned = self.offset;
        loop {
            while let Some(end) = self.buffer[scanned..]
                .iter()
                .position(|byte| *byte == b'\n')
            {
                let end = scanned + end;
                let start = self.offset;
                self.offset = end + 1;
                if let Some(data) = self.buffer[start..end].strip_prefix(b"data:") {
                    let data = String::from_utf8_lossy(data);
                    return serde_json::from_str(&data)
                        .map_err(|_| anyhow!("OpenCode sent an invalid event."));
                }
                scanned = self.offset;
            }
            self.buffer.drain(..self.offset);
            self.offset = 0;
            scanned = self.buffer.len();
            let chunk = self
                .response
                .chunk()
                .await
                .map_err(|_| anyhow!("OpenCode disconnected before the turn finished."))?
                .ok_or_else(|| anyhow!("OpenCode disconnected before the turn finished."))?;
            self.buffer.extend_from_slice(&chunk);
        }
    }
}
