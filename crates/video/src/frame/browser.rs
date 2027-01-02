use std::collections::HashSet;
use std::process::Stdio;
use std::sync::{Arc, Weak};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use storybench_core::{Result, chromium_executable, error};
use storybench_store::Store;
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio::process::Child;
use tokio::sync::{Mutex, oneshot};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};
use url::Url;

use super::{hosts::PreviewHost, media::command, rows};

const WAIT: Duration = Duration::from_secs(10);
const CAPTURE: &str = include_str!("deck-capture.js");
static PREVIEWS: Mutex<Weak<Browser>> = Mutex::const_new(Weak::new());

struct Browser {
    endpoint: String,
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

struct BrowserProcess {
    child: Child,
    _profile: TempDir,
}

impl BrowserProcess {
    fn kill(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            // The launched session owns this process group, including renderers.
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            }
        }
        let _ = self.child.start_kill();
    }

    async fn terminate(&mut self) {
        self.kill();
        let _ = self.child.wait().await;
    }
}

impl Drop for BrowserProcess {
    fn drop(&mut self) {
        self.kill();
    }
}

impl Browser {
    async fn launch() -> Result<Self> {
        let executable = chromium_executable()
            .ok_or_else(|| error(400, "Install Chromium to review interactive slide decks."))?;
        let profile = tempfile::Builder::new()
            .prefix("storybench-chromium-")
            .tempdir()?;
        let mut profile_arg = std::ffi::OsString::from("--user-data-dir=");
        profile_arg.push(profile.path());
        let mut chromium = command(executable);
        chromium
            .args([
                "--headless",
                "--no-sandbox",
                "--disable-background-networking",
                "--disable-background-timer-throttling",
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
                "--disable-component-update",
                "--disable-breakpad",
                "--disable-crash-reporter",
                "--disable-sync",
                "--disable-extensions",
                "--disable-edgeupdater",
                "--disable-updater-scheduler",
                "--edge-skip-compat-layer-relaunch",
                "--no-service-autorun",
                "--password-store=basic",
                "--use-mock-keychain",
                "--force-color-profile=srgb",
                "--hide-scrollbars",
                "--mute-audio",
                "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
                "--disable-default-apps",
                "--disable-client-side-phishing-detection",
                "--no-first-run",
                "--no-default-browser-check",
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0",
                "about:blank",
            ])
            .arg(profile_arg)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        chromium.process_group(0);
        let active_port = profile.path().join("DevToolsActivePort");
        let mut process = BrowserProcess {
            child: chromium.spawn()?,
            _profile: profile,
        };
        let endpoint = timeout(WAIT, async {
            loop {
                if let Ok(contents) = tokio::fs::read_to_string(&active_port).await {
                    let mut lines = contents.lines();
                    if let (Some(port), Some(path)) = (lines.next(), lines.next())
                        && let Ok(port) = port.parse::<u16>()
                        && path.starts_with("/devtools/browser/")
                    {
                        return Ok(format!("ws://127.0.0.1:{port}{path}"));
                    }
                }
                if process.child.try_wait()?.is_some() {
                    return Err(error(400, "Chromium exited before starting deck capture."));
                }
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
        let endpoint = match endpoint {
            Ok(Ok(endpoint)) => endpoint,
            Ok(Err(failure)) => {
                process.terminate().await;
                return Err(failure);
            }
            Err(_) => {
                process.terminate().await;
                return Err(error(400, "Chromium did not start in time."));
            }
        };
        let (stop, closed) = oneshot::channel();
        let close_endpoint = endpoint.clone();
        let task = tokio::spawn(async move {
            tokio::select! {
                _ = process.child.wait() => {}
                _ = closed => {
                    let _ = timeout(Duration::from_secs(2), async {
                        if let Ok((mut socket, _)) = connect_async(&close_endpoint).await {
                            let _ = socket.send(Message::Text(
                                json!({"id": 1, "method": "Browser.close"}).to_string().into()
                            )).await;
                        }
                        let _ = process.child.wait().await;
                    }).await;
                    process.terminate().await;
                }
            }
        });
        Ok(Self {
            endpoint,
            stop,
            task,
        })
    }

    async fn close(self) {
        let _ = self.stop.send(());
        let _ = self.task.await;
    }
}

async fn browser(preview: bool) -> Result<Arc<Browser>> {
    if !preview {
        return Ok(Arc::new(Browser::launch().await?));
    }
    let mut existing = PREVIEWS.lock().await;
    if let Some(browser) = existing.upgrade() {
        return Ok(browser);
    }
    let browser = Arc::new(Browser::launch().await?);
    *existing = Arc::downgrade(&browser);
    Ok(browser)
}

struct Cdp {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next_id: u64,
    session: Option<String>,
    lifecycle: HashSet<(String, String, String)>,
    url: String,
    origin: url::Origin,
    thumbnail: bool,
}

impl Cdp {
    async fn connect(endpoint: &str, url: &str, thumbnail: bool) -> Result<Self> {
        let (socket, _) = timeout(WAIT, connect_async(endpoint)).await??;
        Ok(Self {
            socket,
            next_id: 0,
            session: None,
            lifecycle: HashSet::new(),
            url: url.to_owned(),
            origin: Url::parse(url)?.origin(),
            thumbnail,
        })
    }

    async fn send(&mut self, method: &str, params: Value, in_page: bool) -> Result<u64> {
        self.next_id += 1;
        let mut message = json!({"id": self.next_id, "method": method, "params": params});
        if in_page {
            message["sessionId"] = json!(self.session);
        }
        self.socket
            .send(Message::Text(message.to_string().into()))
            .await?;
        Ok(self.next_id)
    }

    async fn receive(&mut self) -> Result<Value> {
        while let Some(message) = self.socket.next().await {
            match message? {
                Message::Text(text) => return Ok(serde_json::from_str(&text)?),
                Message::Close(_) => break,
                _ => {}
            }
        }
        Err(error(400, "Chromium closed during deck capture."))
    }

    async fn event(&mut self, message: &Value) -> Result<()> {
        let params = &message["params"];
        match message["method"].as_str() {
            Some("Fetch.requestPaused") => {
                let url = params["request"]["url"].as_str().unwrap_or_default();
                let resource = params["resourceType"].as_str().unwrap_or_default();
                let allowed = Url::parse(url).is_ok_and(|url| url.origin() == self.origin)
                    && (resource != "Document" || url == self.url)
                    && !(self.thumbnail && resource == "Media");
                let request = &params["requestId"];
                if allowed {
                    self.send("Fetch.continueRequest", json!({"requestId": request}), true)
                        .await?;
                } else {
                    self.send(
                        "Fetch.failRequest",
                        json!({
                            "requestId": request, "errorReason": "BlockedByClient",
                        }),
                        true,
                    )
                    .await?;
                }
            }
            Some("Page.lifecycleEvent") => {
                if let (Some(name @ ("load" | "DOMContentLoaded")), Some(frame), Some(loader)) = (
                    params["name"].as_str(),
                    params["frameId"].as_str(),
                    params["loaderId"].as_str(),
                ) {
                    self.lifecycle
                        .insert((name.to_owned(), frame.to_owned(), loader.to_owned()));
                }
            }
            _ => {}
        }
        Ok(())
    }

    async fn rpc(&mut self, method: &str, params: Value, in_page: bool) -> Result<Value> {
        timeout(WAIT, async {
            let id = self.send(method, params, in_page).await?;
            loop {
                let message = self.receive().await?;
                if message["id"].as_u64() == Some(id) {
                    if let Some(failure) = message["error"]["message"].as_str() {
                        return Err(error(400, format!("Chromium {method}: {failure}")));
                    }
                    return Ok(message["result"].clone());
                }
                self.event(&message).await?;
            }
        })
        .await
        .map_err(|_| error(400, format!("Chromium timed out during {method}.")))?
    }

    async fn page(&mut self, method: &str, params: Value) -> Result<Value> {
        self.rpc(method, params, true).await
    }

    async fn evaluate(&mut self, expression: &str) -> Result<Value> {
        let result = self
            .page(
                "Runtime.evaluate",
                json!({
                    "expression": expression, "awaitPromise": true, "returnByValue": true,
                }),
            )
            .await?;
        if let Some(details) = result.get("exceptionDetails") {
            let description = details["exception"]["description"]
                .as_str()
                .or_else(|| details["text"].as_str())
                .unwrap_or("Deck capture failed.");
            let message = description.lines().next().unwrap_or(description);
            return Err(error(
                400,
                message.strip_prefix("Error: ").unwrap_or(message),
            ));
        }
        Ok(result["result"]["value"].clone())
    }

    async fn screenshot(&mut self, note: Option<&Value>) -> Result<Vec<u8>> {
        let context = self
            .rpc(
                "Target.createBrowserContext",
                json!({"disposeOnDetach": true}),
                false,
            )
            .await?;
        let context = cdp_id(&context, "browserContextId")?;
        let target = self
            .rpc(
                "Target.createTarget",
                json!({
                    "url": "about:blank", "browserContextId": context,
                }),
                false,
            )
            .await?;
        let attached = self
            .rpc(
                "Target.attachToTarget",
                json!({
                    "targetId": cdp_id(&target, "targetId")?, "flatten": true,
                }),
                false,
            )
            .await?;
        self.session = Some(cdp_id(&attached, "sessionId")?.to_owned());
        self.page("Page.enable", json!({})).await?;
        self.page("Page.setLifecycleEventsEnabled", json!({"enabled": true}))
            .await?;
        self.page("Network.setBypassServiceWorker", json!({"bypass": true}))
            .await?;
        self.page(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": 1366, "height": 768, "mobile": false,
                "deviceScaleFactor": if self.thumbnail { 0.5 } else { 1.0 },
            }),
        )
        .await?;
        self.page("Fetch.enable", json!({"patterns": [{"urlPattern": "*"}]}))
            .await?;
        let nav = self.page("Page.navigate", json!({"url": self.url})).await?;
        if let Some(failure) = nav["errorText"].as_str() {
            return Err(error(400, format!("Could not open deck: {failure}")));
        }
        let name = if self.thumbnail {
            "load"
        } else {
            "DOMContentLoaded"
        };
        let ready = (
            name.to_owned(),
            cdp_id(&nav, "frameId")?.to_owned(),
            cdp_id(&nav, "loaderId")?.to_owned(),
        );
        timeout(WAIT, async {
            while !self.lifecycle.contains(&ready) {
                let event = self.receive().await?;
                self.event(&event).await?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await
        .map_err(|_| error(400, "The slide deck did not load in time."))??;

        let input = serde_json::to_string(&note)?;
        let has_video = self.evaluate(&format!("({CAPTURE})({input})")).await? == true;
        if has_video {
            self.evaluate(r#"new Promise((resolve) => {
              const tick = () => {
                const video = [...document.querySelectorAll('.slide.is-active video')]
                  .find(v => v.getClientRects().length && getComputedStyle(v).visibility === 'visible')
                if (video?.readyState >= 1) {
                  window.__storybenchCaptureVideo = video
                  resolve(true)
                } else {
                  requestAnimationFrame(tick)
                }
              }
              tick()
            })"#).await?;
            let time = note
                .and_then(|note| note.get("time"))
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or(json!(0));
            self.evaluate(&format!(r#"(async (target) => {{
              const video = window.__storybenchCaptureVideo
              const alreadyReady = video.readyState >= 2 && !video.seeking && video.currentTime === target
              const presented = alreadyReady || typeof video.requestVideoFrameCallback !== 'function'
                ? Promise.resolve()
                : new Promise(resolve => video.requestVideoFrameCallback(resolve))
              if (!alreadyReady) video.currentTime = target
              await new Promise((resolve) => {{
                const tick = () => {{
                  if (video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - target) < 0.1)
                    resolve(true)
                  else requestAnimationFrame(tick)
                }}
                tick()
              }})
              // An offscreen video may never submit a frame to the compositor.
              await Promise.race([presented, new Promise(resolve => setTimeout(resolve, 250))])

              // Freeze the decoded frame on the same element so screenshots
              // include it even when the browser composites video separately.
              const still = document.createElement('canvas')
              still.width = video.videoWidth
              still.height = video.videoHeight
              still.getContext('2d').drawImage(video, 0, 0)
              video.poster = still.toDataURL()
              video.srcObject = new MediaStream()
              const preview = new Image()
              preview.src = video.poster
              await preview.decode()
            }})({time})"#)).await?;
        }
        self.evaluate(
            r#"(async () => {
          await document.fonts.ready
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })()"#,
        )
        .await?;
        let result = self
            .page(
                "Page.captureScreenshot",
                json!({"format": "png", "fromSurface": true}),
            )
            .await?;
        Ok(STANDARD.decode(cdp_id(&result, "data")?)?)
    }
}

fn cdp_id<'a>(message: &'a Value, field: &str) -> Result<&'a str> {
    message[field]
        .as_str()
        .ok_or_else(|| error(400, format!("Chromium did not return {field}.")))
}

pub(super) async fn deck_frame(
    store: &Store,
    project: &str,
    draft: &Value,
    note: Option<&Value>,
) -> Result<Vec<u8>> {
    let host = PreviewHost::start(store.clone(), None).await?;
    let id = draft["id"].as_str().unwrap_or_default();
    let url = host.open_deck(project, id).await?;
    let browser = browser(note.is_none()).await?;
    let screenshot = async {
        let mut cdp = Cdp::connect(&browser.endpoint, &url, note.is_none()).await?;
        if note.is_none() {
            timeout(WAIT, cdp.screenshot(note))
                .await
                .map_err(|_| error(400, "The deck preview did not finish in time."))?
        } else {
            cdp.screenshot(note).await
        }
        // The dedicated connection's drop disposes its browser context.
    }
    .await;
    if let Some(browser) = Arc::into_inner(browser) {
        browser.close().await;
    }
    let screenshot = screenshot?;
    let current = store.get(project)?;
    let valid = rows(&current["files"]).iter().any(|file| {
        file["id"] == id
            && file.get("changedAt") == draft.get("changedAt")
            && !(note.is_none() && file["retired"].as_bool() == Some(true))
    });
    if !valid {
        return Err(error(400, "Deck changed during capture."));
    }
    Ok(screenshot)
}
