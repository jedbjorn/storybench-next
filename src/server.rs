//! One loopback desktop instance and its two isolated preview origins.
mod changes;
mod get;
mod http;
mod instance;
mod keys;
mod post;
mod uploads;

use std::{net::Ipv4Addr, path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Result, anyhow};
use axum::{Router, extract::DefaultBodyLimit};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use parking_lot::Mutex;
use serde_json::Value;
use storybench_chat::{Chat, Host};
use storybench_core::{error, open_local};
use storybench_store::Store;
use storybench_video::frame::PreviewHosts;
use tokio::{net::TcpListener, task::JoinSet};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};

use crate::{admin, agents, canva::Canva, plugins, postures, updates};
pub use instance::probe;

struct DesktopHost {
    store: Store,
    home: PathBuf,
    canva: Canva,
}

#[async_trait::async_trait]
impl Host for DesktopHost {
    async fn call(&self, op: &str, mut data: Value) -> Result<Value> {
        match op {
            "plugin-setup" | "refresh-plugins" => {
                data["root"] = serde_json::to_value(&self.store.root)?;
                data["home"] = serde_json::to_value(&self.home)?;
                plugins::host(op, data).await
            }
            "canva-for-turn" | "canva" | "canva-end-turn" => self.canva.host(op, data).await,
            "admin-handoff" => admin::admin_handoff(&data["project"], &data["surface"]),
            "posture-context" | "record-observation" | "observations" | "compact-observations" => {
                let store = self.store.clone();
                let op = op.to_owned();
                blocking(move || postures::host(&store, &op, data)).await
            }
            _ => Err(anyhow!("Unknown chat host operation: {op}")),
        }
    }
}

#[derive(Default)]
struct Activity {
    writes: usize,
    updating: bool,
}

struct App {
    root: PathBuf,
    store: Store,
    clients: Value,
    canva: Canva,
    chat: Chat,
    previews: PreviewHosts,
    url: String,
    activity: Mutex<Activity>,
    shutdown: CancellationToken,
}

// A reader can outlive the HTTP handler (for instance during a disconnected
// upload). Count it until both the store operation and the response are done.
struct Write(Arc<App>);
impl Drop for Write {
    fn drop(&mut self) {
        self.0.activity.lock().writes -= 1;
    }
}

impl App {
    fn writing(self: &Arc<Self>, message: &str) -> Result<Arc<Write>> {
        let mut state = self.activity.lock();
        if state.updating {
            return Err(error(409, message));
        }
        state.writes += 1;
        Ok(Arc::new(Write(self.clone())))
    }

    async fn sweep(self: &Arc<Self>) {
        self.chat.remember_outputs(false).await;
        let app = self.clone();
        let result = blocking(move || {
            let ready = {
                let state = app.activity.lock();
                state.writes == 0 && !state.updating && app.chat.can_purge()
            };
            let mut purged = false;
            let mut purge = |ids: &[String]| {
                admin::purge_inbox(&app.store, ids)?;
                app.chat.purge_projects(ids)?;
                purged = true;
                Ok(())
            };
            let plan = app.store.cleanup_with_purge(
                true,
                Some("automatic"),
                if ready { Some(&mut purge) } else { None },
            )?;
            if purged {
                app.store.catalog("")?;
            }
            Ok(plan)
        })
        .await;
        match result {
            Ok(plan) => warnings("Cleanup skipped", &plan["warnings"]),
            Err(err) => eprintln!("Cleanup skipped: {err}"),
        }
    }
}

fn warnings(prefix: &str, values: &Value) {
    for value in rows(values) {
        eprintln!("{prefix}: {}", string(value));
    }
}

fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await?
}

fn desktop_home() -> Option<PathBuf> {
    // Match the Windows profile override used by Node's os.homedir().
    #[cfg(windows)]
    if let Some(profile) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
        return Some(profile.into());
    }
    dirs::home_dir()
}

pub async fn serve(
    root: PathBuf,
    port: u16,
    open: bool,
    stdin_shutdown: bool,
    share: bool,
) -> Result<()> {
    if !share && (open || stdin_shutdown) && port != 0 && probe(&root, port).await? == "open" {
        announce(&format!("http://127.0.0.1:{port}"), &root, true, open);
        return Ok(());
    }

    let home = desktop_home().ok_or_else(|| anyhow!("Could not find home directory."))?;
    let store = Store::new(&root)?;
    let clients = agents::connections(&root)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let addr = listener.local_addr()?;
    let url = format!("http://{addr}");
    let canva = Canva::with_home(store.clone(), home.clone());
    let host = DesktopHost {
        store: store.clone(),
        home: home.clone(),
        canva: canva.clone(),
    };
    let chat = Chat::new(store.clone(), home, Arc::new(host));
    chat.connect(addr.port());
    let previews = match PreviewHosts::start(store.clone(), &url).await {
        Ok(previews) => previews,
        Err(err) => {
            chat.close();
            store.close();
            return Err(err);
        }
    };
    let app = Arc::new(App {
        root,
        store,
        clients,
        chat,
        canva,
        previews,
        url,
        activity: Default::default(),
        shutdown: CancellationToken::new(),
    });
    let refresh = updates::managed_installation() || (cfg!(windows) && stdin_shutdown);
    let result = run(
        listener,
        app.clone(),
        open,
        refresh,
        share,
        stop_signal(stdin_shutdown),
    )
    .await;
    app.chat.close();
    app.previews.close();
    app.store.close();
    result
}

fn announce(url: &str, root: &std::path::Path, reuse: bool, open: bool) {
    println!("Storybench • {url}\nLibrary • {}", root.display());
    if !reuse {
        println!("Press Ctrl+C to quit");
    }
    if open && open_local(url).is_err() {
        eprintln!("Open {url} in your browser.");
    }
}

pub(crate) async fn stop_signal(stdin_shutdown: bool) -> Result<()> {
    // A Tokio stdin read can keep the blocking pool alive after a tray update.
    // A detached reader ends with its owning process even if the pipe stays open.
    let (tx, rx) = tokio::sync::oneshot::channel();
    if stdin_shutdown {
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
            let _ = tx.send(());
        });
    }
    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{SignalKind, signal};
        signal(SignalKind::terminate())?.recv().await;
        Ok::<(), std::io::Error>(())
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<std::io::Result<()>>();
    tokio::select! {
        r = tokio::signal::ctrl_c() => r?,
        r = terminate => r?,
        _ = rx, if stdin_shutdown => (),
    }
    Ok(())
}

async fn run(
    listener: TcpListener,
    app: Arc<App>,
    open: bool,
    refresh: bool,
    share: bool,
    stop: impl Future<Output = Result<()>>,
) -> Result<()> {
    let router = desktop_router(app.clone());
    // The startup sweep includes synchronous library reads. Keep accepting
    // desktop probes even while the task doing those reads is blocked.
    let mut server = AbortOnDropHandle::new(tokio::spawn(listen(
        listener,
        router.clone(),
        app.shutdown.clone(),
    )));
    let result = tokio::select! {
        result = &mut server => return result?,
        result = stop => result,
        result = maintain(&app, router, open, refresh, share) => result,
    };
    app.shutdown.cancel();
    result.and(server.await?)
}

async fn maintain(
    app: &Arc<App>,
    router: Router,
    open: bool,
    refresh: bool,
    share: bool,
) -> Result<()> {
    let _tailnet = if share {
        Some(
            crate::tailnet::listen(
                &app.url,
                &app.previews.deck_origin,
                &app.previews.html_origin,
                router,
            )
            .await?,
        )
    } else {
        None
    };
    if refresh {
        warnings("Plugin refresh skipped", &app.chat.refresh_plugins().await);
    }
    app.sweep().await;
    announce(&app.url, &app.root, false, open);
    loop {
        tokio::time::sleep(Duration::from_secs(3600)).await;
        app.sweep().await;
    }
}

fn desktop_router(app: Arc<App>) -> Router {
    Router::new()
        .fallback(http::handle)
        .with_state(app)
        .layer(DefaultBodyLimit::disable())
}

#[cfg(test)]
pub(crate) fn tailnet_test_router(
    store: Store,
    home: PathBuf,
    previews: PreviewHosts,
    url: String,
) -> Router {
    let canva = Canva::with_home(store.clone(), home.clone());
    let host = Arc::new(DesktopHost {
        store: store.clone(),
        home: home.clone(),
        canva: canva.clone(),
    });
    desktop_router(test_app(store, home, previews, url, canva, host))
}

#[cfg(test)]
fn test_app(
    store: Store,
    home: PathBuf,
    previews: PreviewHosts,
    url: String,
    canva: Canva,
    host: Arc<dyn Host>,
) -> Arc<App> {
    Arc::new(App {
        root: store.root.clone(),
        clients: Value::Null,
        chat: Chat::with_env(store.clone(), home, host, Default::default()),
        store,
        canva,
        previews,
        url,
        activity: Default::default(),
        shutdown: CancellationToken::new(),
    })
}

pub(crate) fn http1() -> hyper::server::conn::http1::Builder {
    let mut http = hyper::server::conn::http1::Builder::new();
    http.max_buf_size(65536).max_headers(2000);
    http
}

async fn listen(listener: TcpListener, router: Router, shutdown: CancellationToken) -> Result<()> {
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = tasks.join_next(), if !tasks.is_empty() => (),
            accepted = listener.accept() => {
                let (stream,_) = match accepted {
                    Ok(connection) => connection,
                    Err(err) if matches!(err.kind(),std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::Interrupted) => continue,
                    Err(err) => return Err(err.into()),
                };
                let service = TowerToHyperService::new(router.clone());
                let shutdown = shutdown.clone();
                tasks.spawn(async move {
                    let connection = http1().serve_connection(TokioIo::new(stream),service);
                    tokio::pin!(connection);
                    tokio::select! {
                        _ = &mut connection => (),
                        _ = shutdown.cancelled() => {
                            connection.as_mut().graceful_shutdown();
                            let _ = connection.await;
                        }
                    }
                });
            }
        }
    }
    // On installation, flush the last HTTP response before the updater takes over.
    drop(listener);
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        while tasks.join_next().await.is_some() {}
    })
    .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, Bytes},
        routing::post,
    };

    #[test]
    fn desktop_home_respects_process_profile() -> Result<()> {
        use std::{env, process::Command};

        let temp = tempfile::tempdir()?;
        let profile = temp.path().join("Windows profile 🎞");
        let home = temp.path().join("HOME");
        std::fs::create_dir(&profile)?;
        std::fs::create_dir(&home)?;

        #[cfg(windows)]
        let profiles = [
            Some(profile.as_os_str()),
            Some(std::ffi::OsStr::new("")),
            None,
        ];
        #[cfg(not(windows))]
        let profiles = [Some(profile.as_os_str())];

        for value in profiles {
            let mut child = Command::new(env::current_exe()?);
            child
                .args([
                    "--exact",
                    "server::tests::desktop_home_in_child",
                    "--ignored",
                ])
                .env("HOME", &home)
                .env_remove("STORYBENCH_ROOT");
            match value {
                Some(profile) => child.env("USERPROFILE", profile),
                None => child.env_remove("USERPROFILE"),
            };
            let output = child.output()?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "USERPROFILE={value:?}\n{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        Ok(())
    }

    #[test]
    #[ignore = "run in a child process by desktop_home_respects_process_profile"]
    fn desktop_home_in_child() {
        let variable = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let profile = std::env::var_os(variable).filter(|value| !value.is_empty());
        if let Some(profile) = profile.map(PathBuf::from) {
            assert_eq!(desktop_home().as_deref(), Some(profile.as_path()));
            // Both the CLI and MCP resolve their default library this way.
            assert_eq!(storybench_core::root_path(None), profile.join("Storybench"));
        } else {
            assert_eq!(desktop_home(), dirs::home_dir());
        }
    }

    #[tokio::test]
    async fn desktop_probe_and_shutdown_work_during_plugin_refresh() -> Result<()> {
        struct Refresh(tokio::sync::Notify);

        #[async_trait::async_trait]
        impl Host for Refresh {
            async fn call(&self, op: &str, _: Value) -> Result<Value> {
                assert_eq!(op, "refresh-plugins");
                self.0.notify_one();
                std::future::pending().await
            }
        }

        let temp = tempfile::tempdir()?;
        let home = temp.path().to_owned();
        let store = Store::new(home.join("Library"))?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let addr = listener.local_addr()?;
        let url = format!("http://{addr}");
        let previews = PreviewHosts::start(store.clone(), &url).await?;
        let canva = Canva::with_home(store.clone(), home.clone());
        let refresh = Arc::new(Refresh(Default::default()));
        let app = test_app(store, home, previews, url, canva, refresh.clone());
        let stop = async {
            refresh.0.notified().await;
            assert_eq!(probe(&app.root, addr.port()).await?, "open");
            Ok(())
        };
        tokio::time::timeout(
            Duration::from_secs(5),
            run(listener, app.clone(), false, true, false, stop),
        )
        .await??;
        assert!(!app.chat.busy());
        assert_eq!(probe(&app.root, addr.port()).await?, "start");
        app.chat.close();
        app.previews.close();
        app.store.close();
        Ok(())
    }

    #[tokio::test]
    async fn desktop_transport_handles_large_chunked_bodies_and_flushes_on_install() -> Result<()> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let url = format!("http://{}", listener.local_addr()?);
        let shutdown = CancellationToken::new();
        let finish = shutdown.clone();
        let router = Router::new()
            .route(
                "/upload",
                post(|body: Body| async move {
                    let mut reader = uploads::reader(body);
                    let mut bytes = vec![];
                    let size =
                        blocking(move || Ok(std::io::copy(&mut reader, &mut std::io::sink())?))
                            .await
                            .unwrap();
                    bytes.extend_from_slice(&size.to_be_bytes());
                    bytes
                }),
            )
            .route(
                "/finish",
                post(move || async move {
                    finish.cancel();
                    "installed"
                }),
            );
        let task = tokio::spawn(listen(listener, router, shutdown));
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()?;
        let chunk = Bytes::from(vec![0; 1024 * 1024]);
        let chunks =
            futures_util::stream::iter((0..8).map(move |_| Ok::<_, std::io::Error>(chunk.clone())));
        let size = client
            .post(format!("{url}/upload"))
            .header("X-Test", "a".repeat(48 * 1024))
            .body(reqwest::Body::wrap_stream(chunks))
            .send()
            .await?
            .error_for_status()?
            .bytes()
            .await?;
        assert_eq!(size.as_ref(), (8u64 * 1024 * 1024).to_be_bytes());
        let reply = client
            .post(format!("{url}/finish"))
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?;
        assert_eq!(reply, "installed");
        tokio::time::timeout(Duration::from_secs(5), task).await???;
        Ok(())
    }
}
