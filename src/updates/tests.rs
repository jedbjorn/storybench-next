use std::{
    collections::HashMap,
    fs,
    io::Write,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
#[cfg(unix)]
use std::{path::Path, process::Command};

use ed25519_dalek::{Signer, SigningKey};
use flate2::{Compression, write::GzEncoder};
use serde_json::Map;
use tempfile::{TempDir, tempdir};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::Notify,
    task::JoinHandle,
};

use super::{
    desktop::{Environment, Platform},
    *,
};
use tokio::io::AsyncBufReadExt;

const CURRENT: &str = "v4.0.0";
const NEXT: &str = "v4.0.1";
const PLUGINS: &str = "plugins-v4.0.0.2";
#[cfg(unix)]
const TEST_LINUX: &str = "Storybench-Linux-x64.tar.gz";
const TEST_MAC: &str = "Storybench-macOS.dmg";
const TEST_WINDOWS: &str = "Storybench-Setup-x64.exe";
const TEST_SOURCE: &str = "Storybench-source.tar.gz";

const MINIMAL: [(&str, &str); 10] = [
    ("storybench-video/SKILL.md", "video guide"),
    ("storybench-video/delegation.md", "video delegation"),
    ("storybench-video/skills/setup/SKILL.md", "video setup"),
    ("storybench-video/tools/channel.py", "print('channel')"),
    ("storybench-video/tools/guide file.py", "print('guide')"),
    ("storybench-slides/SKILL.md", "slides guide"),
    ("storybench-slides/delegation.md", "slides delegation"),
    ("storybench-slides/skills/setup/SKILL.md", "slides setup"),
    ("storybench-slides/tools/deck.py", "print('deck')"),
    (
        "storybench-slides/tools-a.md",
        "sort before tools/deck.py lexically",
    ),
];

#[derive(Default, Clone)]
struct Reply {
    body: Vec<u8>,
    status: u16,
    gate: Option<Arc<Gate>>,
}

#[derive(Default)]
struct Gate {
    arrived: Notify,
    release: Notify,
}

type Routes = Arc<Mutex<HashMap<String, Reply>>>;
type Requests = Arc<Mutex<Vec<(String, Vec<String>)>>>;

struct LocalReleases {
    origin: String,
    routes: Routes,
    requests: Requests,
    server: JoinHandle<()>,
}

impl LocalReleases {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let routes: Routes = Arc::default();
        let requests: Requests = Arc::default();
        let server = {
            let routes = routes.clone();
            let requests = requests.clone();
            tokio::spawn(async move {
                while let Ok((socket, _)) = listener.accept().await {
                    let routes = routes.clone();
                    let requests = requests.clone();
                    tokio::spawn(async move {
                        let mut socket = BufReader::new(socket);
                        let mut request = String::new();
                        socket.read_line(&mut request).await.unwrap();
                        let Some(path) = request.split_whitespace().nth(1).map(str::to_owned)
                        else {
                            return;
                        };
                        let mut headers = Vec::new();
                        loop {
                            let mut header = String::new();
                            if socket.read_line(&mut header).await.unwrap() == 0 || header == "\r\n"
                            {
                                break;
                            }
                            headers.push(header.trim_end().to_owned());
                        }
                        requests.lock().push((path.clone(), headers));
                        let reply = routes.lock().get(&path).cloned().unwrap_or(Reply {
                            status: 404,
                            ..Default::default()
                        });
                        if let Some(gate) = reply.gate {
                            gate.arrived.notify_one();
                            gate.release.notified().await;
                        }
                        let head = format!(
                            "HTTP/1.1 {} Test\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                            reply.status,
                            reply.body.len()
                        );
                        let _ = socket.write_all(head.as_bytes()).await;
                        let _ = socket.write_all(&reply.body).await;
                    });
                }
            })
        };
        Self {
            origin,
            routes,
            requests,
            server,
        }
    }

    fn set(&self, path: &str, body: impl Into<Vec<u8>>) {
        self.routes.lock().insert(
            path.into(),
            Reply {
                body: body.into(),
                status: 200,
                gate: None,
            },
        );
    }

    fn delay(&self, path: &str) -> Arc<Gate> {
        let gate = Arc::new(Gate::default());
        self.routes.lock().get_mut(path).unwrap().gate = Some(gate.clone());
        gate
    }

    fn client(&self) -> Client {
        Client {
            http: reqwest::Client::builder().no_proxy().build().unwrap(),
            index: format!("{}/index", self.origin),
            releases: self.origin.clone(),
        }
    }
}

impl Drop for LocalReleases {
    fn drop(&mut self) {
        self.server.abort();
    }
}

struct Fixture {
    local: LocalReleases,
    home: TempDir,
    signing: SigningKey,
}

impl Fixture {
    async fn new() -> Self {
        let home = tempdir().unwrap();
        fs::create_dir(home.path().join("scratch")).unwrap();
        Self {
            local: LocalReleases::new().await,
            home,
            signing: SigningKey::from_bytes(&rand::random()),
        }
    }

    fn environment(&self, platform: Platform) -> Environment {
        let home = self.home.path().to_owned();
        let mut resources = home.join("app");
        let mut tray = None;
        match platform {
            Platform::Mac => {
                resources = home.join("Storybench Next.app/Contents/Resources");
                fs::create_dir_all(resources.join("scripts")).unwrap();
                fs::write(resources.join("scripts/install-macos.sh"), b"").unwrap();
            }
            Platform::Windows => tray = Some(778),
            _ => (),
        }
        fs::create_dir_all(&resources).unwrap();
        Environment {
            platform,
            resources,
            temporary: home.join("scratch"),
            home,
            tray,
        }
    }

    fn updater(&self, environment: Environment) -> Updater {
        self.updater_with_key(environment, self.signing.verifying_key())
    }

    fn updater_with_key(&self, environment: Environment, key: VerifyingKey) -> Updater {
        fixture_updater(environment, key, self.local.client())
    }

    fn plugin_manifest(&self, bytes: &[u8]) -> Value {
        json!({
            "kind": "plugins", "repository": REPOSITORY, "version": PLUGINS, "app": "4.0.0",
            "assets": { bundle::ASSET: storybench_core::sha256(bytes) },
        })
    }

    fn app_manifest(&self, asset: &str, bytes: &[u8]) -> Value {
        json!({
            "repository": REPOSITORY, "version": NEXT,
            "assets": { asset: storybench_core::sha256(bytes) },
        })
    }

    fn envelope(&self, payload: &Value) -> Vec<u8> {
        let manifest = payload.to_string();
        wire(&json!({
            "signature": STANDARD.encode(self.signing.sign(manifest.as_bytes()).to_bytes()),
            "manifest": manifest,
        }))
    }

    #[cfg(unix)]
    fn linux_environment(&self) -> Environment {
        let environment = self.environment(Platform::Linux);
        let installed = environment.home.join(".local/share/storybench-next");
        fs::create_dir_all(&installed).unwrap();
        std::os::unix::fs::symlink(&environment.resources, installed.join("current")).unwrap();
        fs::write(environment.resources.join(".storybench-release"), "fixture").unwrap();
        environment
    }
}

fn fixture_updater(environment: Environment, key: VerifyingKey, client: Client) -> Updater {
    let plugins = Arc::new(PluginResolver::new(
        environment.resources.clone(),
        environment
            .home
            .join(".local/share/storybench-next/plugins"),
        &CURRENT[1..],
    ));
    Updater::new(CURRENT.into(), key, client, environment, plugins)
}

fn wire(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).unwrap()
}

fn download_path(version: &str, name: &str) -> String {
    format!("/download/{version}/{name}")
}

fn listing(tag: &str, names: &[&str]) -> Value {
    json!({ "tag_name": tag, "assets": names.iter().map(|name| json!({"name": name})).collect::<Vec<_>>() })
}

fn check() -> Value {
    json!({ "action": "check" })
}

fn install() -> Value {
    json!({ "action": "install", "confirm": true, "version": NEXT })
}

fn install_plugins() -> Value {
    json!({ "action": "install-plugins", "confirm": true, "version": PLUGINS })
}

fn failed(result: Result<Value>, message: &str) {
    let error = result.unwrap_err().to_string();
    assert!(error.contains(message), "expected {message:?} in {error:?}");
}

fn encoded_files() -> Map<String, Value> {
    MINIMAL
        .iter()
        .map(|(path, data)| (path.to_string(), json!(STANDARD.encode(data))))
        .collect()
}

fn packed_plugins(files: Map<String, Value>, version: &str, format: Value) -> Vec<u8> {
    let mut gzip = GzEncoder::new(Vec::new(), Compression::default());
    gzip.write_all(&wire(
        &json!({ "version": version, "format": format, "files": files }),
    ))
    .unwrap();
    gzip.finish().unwrap()
}

#[test]
fn channels_and_plugin_high_water_follow_shipped_tags() {
    let list = [
        json!({ "tag_name": "v4.0.0-alpha.10", "prerelease": true }),
        json!({ "tag_name": "v4.0.0" }),
        json!({ "tag_name": "v4.0.01" }),
        json!({ "tag_name": "v4.00.1" }),
        json!({ "tag_name": "v4.0.1-beta.0" }),
        json!({ "tag_name": "v4.0.2-alpha.1", "prerelease": false }),
        json!({ "tag_name": "v6.0.0", "prerelease": true }),
        json!({ "tag_name": "v7.0.0", "draft": true }),
        json!({ "tag_name": "v8.0.0/relative" }),
        json!({ "tag_name": "v123456789.0.0" }),
        json!({ "tag_name": "v4.1.0" }),
        json!({ "tag_name": "v4.10.0" }),
    ];
    assert_eq!(latest_release(&list[..1], "v4.0.0-alpha.9"), Some(&list[0]));
    assert_eq!(latest_release(&list[..2], "v4.0.0-alpha.9"), Some(&list[1]));
    assert_eq!(latest_release(&list[..9], CURRENT), None);
    assert_eq!(latest_release(&list, CURRENT), Some(&list[11]));
    let list = [
        json!({ "tag_name": "plugins-v4.0.0.1" }),
        json!({ "tag_name": PLUGINS }),
        json!({ "tag_name": "plugins-v4.0.0.3", "prerelease": true }),
        json!({ "tag_name": "plugins-v4.0.0.4", "draft": true }),
        json!({ "tag_name": "plugins-v4.0.0.05" }),
        json!({ "tag_name": "plugins-v4.0.1.8" }),
        json!({ "tag_name": "plugins-v4.0.0.0" }),
        json!({ "tag_name": "plugins-v4.0.0.1000000" }),
    ];
    assert_eq!(latest_plugins(&list, "4.0.0", None, 2), Some(&list[1]));
    assert_eq!(latest_plugins(&list, "4.0.0", None, 3), None);
    assert_eq!(latest_plugins(&list, "4.0.0", Some(PLUGINS), 2), None);
    assert_eq!(latest_plugins(&list, "4.0.1", None, 0), Some(&list[5]));
}

#[tokio::test]
async fn platform_offers_use_only_fixed_assets_and_unavailable_installers_show_links() {
    let fixture = Fixture::new().await;
    for (platform, asset, windows) in [
        (Platform::Mac, TEST_MAC, false),
        (Platform::Windows, TEST_WINDOWS, true),
    ] {
        fixture.local.set(
            "/index",
            wire(&json!([listing(NEXT, &[APP_MANIFEST, asset])])),
        );
        fixture.local.set(
            &download_path(NEXT, APP_MANIFEST),
            fixture.envelope(&fixture.app_manifest(asset, b"fixture")),
        );
        let updater = fixture.updater(fixture.environment(platform));
        let status = updater.action(&check(), || false).await.unwrap();
        assert_eq!(status["ready"], true);
        assert_eq!(status["windows"], windows);
        assert_eq!(
            status["url"],
            format!("{}/tag/{NEXT}", fixture.local.origin)
        );

        let mut environment = fixture.environment(platform);
        environment.tray = None;
        if !windows {
            fs::remove_file(environment.resources.join("scripts/install-macos.sh")).unwrap();
        }
        let status = fixture
            .updater(environment)
            .action(&check(), || false)
            .await
            .unwrap();
        assert_eq!(status["ready"], false);
        assert_eq!(status["version"], NEXT);
    }
    fixture.local.set(
        "/index",
        wire(&json!([listing(NEXT, &[APP_MANIFEST, TEST_SOURCE])])),
    );
    let updater = fixture.updater(fixture.environment(Platform::Linux));
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["ready"],
        false
    );
    failed(updater.action(&install(), || false).await, "confirm");
    assert_eq!(
        fixture
            .local
            .requests
            .lock()
            .iter()
            .filter(|(path, _)| path != "/index")
            .count(),
        2
    );
    assert!(fixture.local.requests.lock().iter().all(|(_, headers)| {
        headers
            .iter()
            .any(|header| header.eq_ignore_ascii_case("user-agent: Storybench-Desktop"))
    }));
}

#[cfg(unix)]
#[tokio::test]
async fn managed_unix_keeps_manual_release_link_for_legacy_archive() {
    let fixture = Fixture::new().await;
    fixture.local.set(
        "/index",
        wire(&json!([listing(
            NEXT,
            &[APP_MANIFEST, TEST_SOURCE, TEST_WINDOWS]
        )])),
    );

    let release_url = format!("{}/tag/{NEXT}", fixture.local.origin);
    for environment in [
        fixture.linux_environment(),
        fixture.environment(Platform::Mac),
    ] {
        assert!(environment.installer().is_some());
        let updater = fixture.updater(environment);
        let status = updater.action(&check(), || false).await.unwrap();
        assert_eq!(status["version"], NEXT);
        assert_eq!(status["url"], release_url);
        assert_eq!(status["ready"], false);
        failed(updater.action(&install(), || false).await, "confirm");
    }

    let requests = fixture.local.requests.lock();
    assert_eq!(requests.len(), 2);
    assert!(requests.iter().all(|(path, _)| path == "/index"));
}

#[tokio::test]
async fn invalid_app_and_plugin_manifests_do_not_create_offers() {
    let fixture = Fixture::new().await;
    fixture.local.set(
        "/index",
        wire(&json!([
            listing(NEXT, &[APP_MANIFEST, TEST_WINDOWS]),
            listing(PLUGINS, &[bundle::MANIFEST, bundle::ASSET]),
        ])),
    );
    let app_path = download_path(NEXT, APP_MANIFEST);
    let plugin_path = download_path(PLUGINS, bundle::MANIFEST);
    let app = fixture.app_manifest(TEST_WINDOWS, b"fixture");
    let plugins = fixture.plugin_manifest(b"fixture");
    let updater = fixture.updater(fixture.environment(Platform::Windows));

    fixture.local.set(&app_path, fixture.envelope(&app));
    fixture.local.set(&plugin_path, fixture.envelope(&plugins));
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["ready"],
        true
    );
    for (field, invalid) in [
        ("repository", json!("other/repo")),
        ("version", json!(CURRENT)),
        ("assets", json!({ TEST_MAC: "0".repeat(64) })),
        ("assets", json!({ TEST_WINDOWS: "A".repeat(64) })),
    ] {
        let mut wrong = app.clone();
        wrong[field] = invalid;
        fixture.local.set(&app_path, fixture.envelope(&wrong));
        failed(updater.action(&check(), || false).await, "update manifest");
        failed(updater.action(&install(), || false).await, "confirm");
    }
    let mut tampered: Value = serde_json::from_slice(&fixture.envelope(&app)).unwrap();
    tampered["manifest"] = json!(format!("{} ", tampered["manifest"].as_str().unwrap()));
    fixture.local.set(&app_path, wire(&tampered));
    failed(updater.action(&check(), || false).await, "update signature");
    failed(updater.action(&install(), || false).await, "confirm");

    fixture.local.set(&app_path, fixture.envelope(&app));
    for (field, invalid) in [
        ("kind", json!("app")),
        ("repository", json!("other/repo")),
        ("app", json!("4.0.1")),
        ("version", json!("plugins-v4.0.0.1")),
        ("assets", json!({ bundle::ASSET: "invalid" })),
    ] {
        let mut wrong = plugins.clone();
        wrong[field] = invalid;
        fixture.local.set(&plugin_path, fixture.envelope(&wrong));
        let status = updater.action(&check(), || false).await.unwrap();
        assert_eq!(status["ready"], true);
        assert!(
            status["plugins"]["error"]
                .as_str()
                .unwrap()
                .contains("plugin manifest")
        );
        failed(
            updater.action(&install_plugins(), || false).await,
            "confirm",
        );
    }
    fixture.local.set("/index", vec![b' '; INDEX_LIMIT + 1]);
    failed(updater.action(&check(), || false).await, "size limit");
    failed(updater.action(&install(), || false).await, "confirm");
}

#[tokio::test]
async fn concurrent_checks_share_a_request_and_installs_recheck_busy() {
    let fixture = Fixture::new().await;
    let asset = download_path(NEXT, TEST_WINDOWS);
    fixture.local.set(
        "/index",
        wire(&json!([listing(NEXT, &[APP_MANIFEST, TEST_WINDOWS])])),
    );
    fixture.local.set(
        &download_path(NEXT, APP_MANIFEST),
        fixture.envelope(&fixture.app_manifest(TEST_WINDOWS, b"fixture")),
    );
    fixture.local.set(&asset, b"fixture");
    let updater = fixture.updater(fixture.environment(Platform::Windows));

    let index = fixture.local.delay("/index");
    let first = tokio::spawn({
        let updater = updater.clone();
        async move { updater.action(&check(), || false).await }
    });
    index.arrived.notified().await;
    failed(updater.action(&install(), || false).await, "confirm");
    let request = check();
    let second = updater.action(&request, || false);
    tokio::pin!(second);
    assert!(futures_util::poll!(&mut second).is_pending());
    first.abort();
    index.release.notify_one();
    assert_eq!(second.await.unwrap()["ready"], true);
    assert_eq!(
        fixture
            .local
            .requests
            .lock()
            .iter()
            .filter(|(p, _)| p == "/index")
            .count(),
        1
    );
    failed(updater.action(&install(), || true).await, "active work");

    let download = fixture.local.delay(&asset);
    let busy = Arc::new(AtomicBool::new(false));
    let pending = tokio::spawn({
        let busy = busy.clone();
        let updater = updater.clone();
        async move {
            updater
                .action(&install(), || busy.load(Ordering::Acquire))
                .await
        }
    });
    download.arrived.notified().await;
    failed(
        updater.action(&check(), || false).await,
        "already in progress",
    );
    failed(
        updater.action(&install_plugins(), || false).await,
        "already in progress",
    );
    busy.store(true, Ordering::Release);
    download.release.notify_one();
    failed(pending.await.unwrap(), "active work");
    assert_eq!(
        fs::read_dir(fixture.home.path().join("scratch"))
            .unwrap()
            .count(),
        0
    );

    fixture.local.set(&asset, b"corrupt");
    failed(
        updater.action(&install(), || false).await,
        "checksum mismatch",
    );
    fixture.local.routes.lock().remove(&asset);
    failed(
        updater.action(&install(), || false).await,
        "GitHub returned 404",
    );
    fixture.local.routes.lock().remove("/index");
    failed(
        updater.action(&check(), || false).await,
        "GitHub returned 404",
    );
    failed(updater.action(&install(), || false).await, "confirm");
}

#[tokio::test]
async fn plugin_status_and_tool_path_share_selection_after_external_and_local_activation() {
    let fixture = tempdir().unwrap();
    let new_updater = || {
        fixture_updater(
            Environment {
                platform: Platform::Other,
                resources: fixture.path().join("app"),
                home: fixture.path().to_owned(),
                temporary: fixture.path().to_owned(),
                tray: None,
            },
            SigningKey::from_bytes(&rand::random()).verifying_key(),
            Client::new("http://127.0.0.1:0/index", "http://127.0.0.1:0"),
        )
    };
    let updater = new_updater();
    let home = updater.plugins.home();
    let first = "plugins-v4.0.0.1";
    let name = "storybench-video";
    let tool = "tools/channel.py";
    let path = format!("{name}/{tool}");
    bundle::install(
        &updater.plugins,
        &[(path.clone(), b"first".to_vec())],
        first,
    )
    .unwrap();
    assert_eq!(
        updater.plugins.root(name).join(tool),
        home.join(first).join(&path)
    );

    let second = [(path, b"second".to_vec())];
    let external = new_updater();
    bundle::install(&external.plugins, &second, PLUGINS).unwrap();
    assert_eq!(
        updater.check_plugins(&[]).await,
        json!({ "current": first })
    );
    assert_eq!(
        fs::read(updater.plugins.root(name).join(tool)).unwrap(),
        b"first"
    );

    let restarted = new_updater();
    assert_eq!(
        restarted.check_plugins(&[]).await,
        json!({ "current": PLUGINS })
    );
    assert_eq!(
        fs::read(restarted.plugins.root(name).join(tool)).unwrap(),
        b"second"
    );

    bundle::install(&updater.plugins, &second, PLUGINS).unwrap();
    assert_eq!(
        updater.check_plugins(&[]).await,
        json!({ "current": PLUGINS })
    );
    assert_eq!(updater.plugins.root(name), restarted.plugins.root(name));
}

#[tokio::test]
async fn plugin_install_repairs_same_revision_and_preserves_compatibility_records() {
    let fixture = Fixture::new().await;
    let artifact = download_path(PLUGINS, bundle::ASSET);
    let manifest = download_path(PLUGINS, bundle::MANIFEST);
    let bytes = packed_plugins(encoded_files(), PLUGINS, json!(1));
    fixture.local.set(
        "/index",
        wire(&json!([listing(
            PLUGINS,
            &[bundle::MANIFEST, bundle::ASSET]
        )])),
    );
    fixture.local.set(
        &manifest,
        fixture.envelope(&fixture.plugin_manifest(&bytes)),
    );
    fixture.local.set(&artifact, &bytes[..]);
    let environment = fixture.environment(Platform::Other);
    let resources = environment.resources.clone();
    let updater = fixture.updater(environment);
    let root = updater.plugins.home().to_owned();
    let name = "storybench-video";
    let tool_name = "tools/guide file.py";
    let bundled = resources.join("plugins").join(name);
    assert_eq!(updater.plugins.root(name), bundled);
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["plugins"]["ready"],
        true
    );
    let mut unconfirmed = install_plugins();
    unconfirmed["confirm"] = json!("true");
    failed(updater.action(&unconfirmed, || false).await, "confirm");
    unconfirmed["confirm"] = json!(true);
    unconfirmed["version"] = json!("plugins-v4.0.0.1");
    failed(updater.action(&unconfirmed, || false).await, "confirm");
    failed(
        updater.action(&install_plugins(), || true).await,
        "active work",
    );
    let download = fixture.local.delay(&artifact);
    let busy = Arc::new(AtomicBool::new(false));
    let pending = tokio::spawn({
        let updater = updater.clone();
        let busy = busy.clone();
        async move {
            updater
                .action(&install_plugins(), || busy.load(Ordering::Acquire))
                .await
        }
    });
    download.arrived.notified().await;
    busy.store(true, Ordering::Release);
    download.release.notify_one();
    failed(pending.await.unwrap(), "active work");
    assert!(!root.exists());

    fixture.local.set(&artifact, b"wrong");
    failed(
        updater.action(&install_plugins(), || false).await,
        "checksum mismatch",
    );
    fixture.local.set(&artifact, &bytes[..]);
    let first = "plugins-v4.0.0.1";
    let external = fixture.updater(fixture.environment(Platform::Other));
    bundle::install(
        &external.plugins,
        &bundle::read(&packed_plugins(encoded_files(), first, json!(1)), first).unwrap(),
        first,
    )
    .unwrap();
    let stale = root.join(".stage-old");
    fs::File::create(&stale)
        .unwrap()
        .set_times(
            fs::FileTimes::new()
                .set_modified(std::time::SystemTime::now() - Duration::from_secs(7200)),
        )
        .unwrap();
    assert_eq!(
        updater.action(&install_plugins(), || false).await.unwrap(),
        json!({"plugins": PLUGINS})
    );
    assert!(!stale.exists());
    assert!(root.join(first).is_dir());
    assert_eq!(bundle::high_water(&root, "4.0.0"), 2);
    failed(
        updater.action(&install_plugins(), || false).await,
        "confirm",
    );
    let tool = root.join(PLUGINS).join(name).join(tool_name);
    assert_eq!(fs::read_to_string(&tool).unwrap(), "print('guide')");
    fs::create_dir(tool.parent().unwrap().join("__pycache__")).unwrap();
    fs::write(tool.parent().unwrap().join(".DS_Store"), b"ignored").unwrap();
    assert_eq!(updater.plugins.root(name).join(tool_name), tool);
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["plugins"],
        json!({ "current": PLUGINS })
    );

    fs::write(&tool, b"damaged").unwrap();
    fixture.local.set(
        "/index",
        wire(&json!([listing(first, &[bundle::MANIFEST, bundle::ASSET])])),
    );
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["plugins"],
        json!({ "current": PLUGINS })
    );
    assert_eq!(updater.plugins.root(name).join(tool_name), tool);

    let updater = fixture.updater(fixture.environment(Platform::Other));
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["plugins"],
        json!({ "current": "bundled" })
    );
    assert_eq!(updater.plugins.root(name), bundled);
    fixture.local.set(
        "/index",
        wire(&json!([listing(
            PLUGINS,
            &[bundle::MANIFEST, bundle::ASSET]
        )])),
    );
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["plugins"]["ready"],
        true
    );
    updater.action(&install_plugins(), || false).await.unwrap();
    assert_eq!(fs::read_to_string(&tool).unwrap(), "print('guide')");
    assert_eq!(updater.plugins.root(name).join(tool_name), tool);
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["plugins"],
        json!({ "current": PLUGINS })
    );
    assert!(!root.join(first).exists());

    fs::write(resources.join(".git"), b"gitdir: elsewhere").unwrap();
    let updater = fixture.updater(fixture.environment(Platform::Other));
    let status = updater.action(&check(), || false).await.unwrap();
    assert_eq!(status["plugins"]["current"], "bundled");
    assert_eq!(status["plugins"]["ready"], false);
    assert_eq!(updater.plugins.root(name), bundled);
}

#[test]
fn plugin_bundle_rejects_unsafe_paths_and_decodes_node_base64() {
    for invalid in [
        "../escape.py",
        "storybench-video/../escape.py",
        "storybench-video/trailing.",
        "storybench-video/trailing ",
        "storybench-video//x",
        "storybench-video/./x",
        "storybench-video/tools/nul",
        "storybench-video/tools/COM1.py",
        "storybench-video/tools/__pycache__/kit.py",
        "storybench-video/tools/kit.pyc",
        "storybench-video/Tools/Channel.py",
        "storybench-video/.hidden",
        "storybench-video\\..\\x",
        "STORYBENCH-VIDEO/extra.py",
        "other-plugin/tool.py",
        "storybench-video",
        "/etc/passwd",
    ] {
        let mut files = encoded_files();
        files.insert(invalid.into(), json!("eA=="));
        let error = bundle::read(&packed_plugins(files, PLUGINS, json!(1)), PLUGINS).unwrap_err();
        assert!(
            error.to_string().contains("Invalid plugin bundle path"),
            "{invalid}"
        );
    }
    let mut files = encoded_files();
    files.shift_remove("storybench-slides/tools/deck.py");
    assert!(
        bundle::read(&packed_plugins(files, PLUGINS, json!(1)), PLUGINS)
            .unwrap_err()
            .to_string()
            .contains("Incomplete plugin bundle")
    );
    assert!(bundle::read(&packed_plugins(encoded_files(), PLUGINS, json!(2)), PLUGINS).is_err());
    assert!(
        bundle::read(
            &packed_plugins(encoded_files(), PLUGINS, json!(1)),
            "plugins-v4.0.0.3"
        )
        .is_err()
    );
    assert!(bundle::read(b"not gzip", PLUGINS).is_err());
    assert_eq!(decode_base64("_- 4a=ignored"), [255, 238, 26]);
    assert_eq!(decode_base64("YQ"), b"a");
    assert!(decode_base64("A").is_empty());
}

#[cfg(unix)]
fn linux_package(version: &str, directory: &str) -> Vec<u8> {
    let output = GzEncoder::new(Vec::new(), Compression::default());
    let mut tar = tar::Builder::new(output);
    let meta = wire(&json!({ "name": "storybench-next", "version": version }));
    let installer = b"set -eu\n[ \"$*\" = '--no-open' ]\n[ \"$STORYBENCH_STAGE_UPDATE\" = 1 ]\nprintf '%s\\n' \"$PWD\" > \"$HOME/updated\"\n";
    for (name, body) in [
        ("package.json", meta.as_slice()),
        ("install.sh", installer.as_slice()),
    ] {
        let mut header = tar::Header::new_gnu();
        header.set_size(body.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, Path::new(directory).join(name), body)
            .unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap()
}

#[cfg(unix)]
#[tokio::test]
async fn linux_stage_checks_package_identity_and_removes_extraction_on_exit() {
    let fixture = Fixture::new().await;
    let environment = fixture.linux_environment();
    let scratch = environment.temporary.clone();
    let updater = fixture.updater(environment);
    let version = "4.0.1";
    let asset = download_path(NEXT, TEST_LINUX);
    let manifest = download_path(NEXT, APP_MANIFEST);
    fixture.local.set(
        "/index",
        wire(&json!([listing(NEXT, &[APP_MANIFEST, TEST_LINUX])])),
    );
    let wrong = linux_package("4.1.1", "fixture");
    fixture.local.set(
        &manifest,
        fixture.envelope(&fixture.app_manifest(TEST_LINUX, &wrong)),
    );
    fixture.local.set(&asset, wrong);
    assert_eq!(
        updater.action(&check(), || false).await.unwrap()["ready"],
        true
    );
    failed(
        updater.action(&install(), || false).await,
        "Incorrect source release",
    );
    assert!(!fixture.home.path().join("updated").exists());
    assert_eq!(fs::read_dir(&scratch).unwrap().count(), 0);

    let bytes = linux_package(version, "fixture");
    fixture.local.set(
        &manifest,
        fixture.envelope(&fixture.app_manifest(TEST_LINUX, &bytes)),
    );
    fixture.local.set(&asset, bytes);
    updater.action(&check(), || false).await.unwrap();
    assert_eq!(
        updater.action(&install(), || false).await.unwrap(),
        json!({
            "installed": NEXT, "windows": false
        })
    );
    assert!(fixture.home.path().join("updated").is_file());
    assert_eq!(fs::read_dir(&scratch).unwrap().count(), 0);
    failed(updater.action(&install(), || false).await, "confirm");
}

#[cfg(unix)]
#[tokio::test]
async fn node_signers_and_legacy_plugin_resolver_interoperate_with_native_install() {
    let fixture = Fixture::new().await;
    let release_directory = fixture.home.path().join("release");
    let plugin_directory = fixture.home.path().join("plugin-release");
    let metadata = fixture.home.path().join("fixture-plugins.json");
    fs::create_dir(&release_directory).unwrap();
    fs::write(&metadata, wire(&json!(MINIMAL))).unwrap();
    let linux = linux_package("4.0.1", "");
    fs::write(release_directory.join(TEST_LINUX), &linux).unwrap();
    fs::write(release_directory.join(TEST_MAC), b"fixture signed DMG").unwrap();
    fs::write(
        release_directory.join(TEST_WINDOWS),
        b"fixture signed Setup",
    )
    .unwrap();
    fs::write(
        fixture.home.path().join("source.tar.gz"),
        b"fixture tagged source",
    )
    .unwrap();

    let repo = Path::new(file!())
        .canonicalize()
        .unwrap()
        .ancestors()
        .nth(3)
        .unwrap()
        .to_owned();
    let legacy_signer = fixture.home.path().join("legacy-signer.js");
    let original = Command::new("git")
        .current_dir(&repo)
        .args([
            "show",
            "c5abffbb47078b78bdf1b21f54b0803768b90a78:scripts/sign-update.js",
        ])
        .output()
        .unwrap();
    // A shallow checkout can still test the source-and-Windows signing path.
    if original.status.success() {
        fs::write(&legacy_signer, original.stdout).unwrap();
    } else {
        fs::copy(repo.join("scripts/sign-update.js"), &legacy_signer).unwrap();
    }
    let output = Command::new("node")
        .args(["--input-type=module", "-e", NODE_SIGNERS])
        .arg(&repo)
        .arg(fixture.home.path())
        .arg(KEY_SPKI)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    let encoded = fs::read(fixture.home.path().join("key.der")).unwrap();
    let key = VerifyingKey::from_bytes(encoded[12..].try_into().unwrap()).unwrap();
    let native_manifest = fs::read(release_directory.join(APP_MANIFEST)).unwrap();
    let legacy_manifest = fs::read(
        fixture
            .home
            .path()
            .join("legacy-release")
            .join(APP_MANIFEST),
    )
    .unwrap();
    let assets = |envelope: &[u8]| {
        let envelope: Value = serde_json::from_slice(envelope).unwrap();
        let body: Value =
            serde_json::from_str(verified_manifest(&envelope, &key).unwrap()).unwrap();
        assert_eq!(body["version"], NEXT);
        assert_eq!(body["repository"], REPOSITORY);
        body["assets"].clone()
    };
    let legacy_assets = assets(&legacy_manifest);
    let native_assets = assets(&native_manifest);
    assert_eq!(legacy_assets.as_object().unwrap().len(), 2);
    assert_eq!(native_assets.as_object().unwrap().len(), 4);
    for name in [TEST_SOURCE, TEST_WINDOWS, TEST_MAC, TEST_LINUX] {
        assert_eq!(
            native_assets[name],
            storybench_core::sha256(fs::read(release_directory.join(name)).unwrap())
        );
    }
    let legacy_source = if original.status.success() {
        TEST_SOURCE
    } else {
        "Storybench-source-v4.0.1.tar.gz"
    };
    assert_eq!(
        legacy_assets[legacy_source],
        storybench_core::sha256(b"fixture tagged source")
    );
    assert_eq!(legacy_assets[TEST_WINDOWS], native_assets[TEST_WINDOWS]);

    fixture.local.set(
        "/index",
        wire(&json!([
            listing(
                NEXT,
                &[
                    APP_MANIFEST,
                    TEST_MAC,
                    TEST_LINUX,
                    TEST_WINDOWS,
                    TEST_SOURCE
                ]
            ),
            listing(PLUGINS, &[bundle::MANIFEST, bundle::ASSET]),
        ])),
    );
    fixture
        .local
        .set(&download_path(NEXT, APP_MANIFEST), native_manifest);
    fixture.local.set(&download_path(NEXT, TEST_LINUX), linux);
    for file in [bundle::MANIFEST, bundle::ASSET] {
        fixture.local.set(
            &download_path(PLUGINS, file),
            fs::read(plugin_directory.join(file)).unwrap(),
        );
    }
    let environment = fixture.linux_environment();
    let app = environment.resources.clone();
    let updater = fixture.updater_with_key(environment, key);
    let result = updater.action(&check(), || false).await.unwrap();
    assert_eq!(result["ready"], true);
    assert_eq!(result["plugins"]["ready"], true);
    assert_eq!(
        updater.action(&install_plugins(), || false).await.unwrap()["plugins"],
        PLUGINS
    );
    assert_eq!(
        updater.action(&install(), || false).await.unwrap()["installed"],
        NEXT
    );
    assert_eq!(
        fs::read_dir(fixture.home.path().join("scratch"))
            .unwrap()
            .count(),
        0
    );
    let compatibility = Command::new("node")
        .args(["--input-type=module", "-e"])
        .arg(
            r#"
          import assert from 'node:assert/strict'
          import { pathToFileURL } from 'node:url'
          import { join } from 'node:path'
          const [fixture, app] = process.argv.slice(1)
          const { activePlugins, pluginHighWater } = await import(
            pathToFileURL(join(fixture, 'plugin-signer/lib/plugin-updates.js')).href
          )
          const record = activePlugins({ home: fixture, source: app, version: '4.0.0' })
          assert.equal(record.version, 'plugins-v4.0.0.2')
          assert.equal(pluginHighWater('4.0.0', { home: fixture }), 2)
        "#,
        )
        .arg(fixture.home.path())
        .arg(app)
        .output()
        .unwrap();
    assert!(
        compatibility.status.success(),
        "{}",
        String::from_utf8_lossy(&compatibility.stderr)
    );
}

#[cfg(unix)]
const NODE_SIGNERS: &str = r#"
  import assert from 'node:assert/strict'
  import childProcess from 'node:child_process'
  import { generateKeyPairSync } from 'node:crypto'
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  import { basename, join } from 'node:path'
  import { pathToFileURL } from 'node:url'

  const [repo, fixture, pinned] = process.argv.slice(1)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const key = join(fixture, 'key.pem')
  fs.writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  fs.writeFileSync(join(fixture, 'key.der'), spki)
  const files = Object.fromEntries(JSON.parse(fs.readFileSync(join(fixture, 'fixture-plugins.json'))))
  const commit = 'a'.repeat(40)
  let plugin = false

  // Keep the release scripts and their cryptography intact. Simulate only the
  // tagged Git objects so the fixture does not create commits, tags, or refs.
  childProcess.execFileSync = (command, args, options = {}) => {
    assert.equal(command, 'git')
    let output
    switch (args[0]) {
      case 'rev-parse':
        assert.ok(['HEAD', 'v4.0.1^{commit}'].includes(args[1]))
        output = commit + '\n'
        break
      case 'archive': {
        assert.equal(args[1], '--format=tar.gz')
        const target = args[2].slice('--output='.length)
        if (args.at(-1) === 'v4.0.1') {
          assert.equal(basename(target), 'Storybench-source.tar.gz')
        } else {
          assert.equal(args.at(-1), commit)
          assert.equal(basename(target), args.includes('--prefix=source/')
            ? 'Storybench-source.tar.gz' : 'Storybench-source-v4.0.1.tar.gz')
        }
        fs.copyFileSync(join(fixture, 'source.tar.gz'), target)
        output = ''
        break
      }
      case 'status':
        assert.ok(plugin)
        output = ''
        break
      case 'tag':
        assert.ok(plugin)
        output = 'plugins-v4.0.0.2\n'
        break
      case 'diff':
        assert.ok(plugin)
        assert.deepEqual(args.slice(-2), ['v4.0.0', 'HEAD'])
        output = 'plugins/storybench-video/tools/guide file.py\n'
        break
      case 'ls-tree':
        assert.ok(plugin)
        assert.deepEqual(args.slice(1), ['-rz', '--name-only', 'HEAD', 'plugins/'])
        output = Object.keys(files).map(path => 'plugins/' + path + '\0').join('')
        break
      case 'show':
        if (args[1] === commit + ':package.json') return JSON.stringify({ version: '4.0.1' })
        if (args[1] === commit + ':src/updates/managed.sh') return fs.readFileSync(join(repo, 'src/updates/managed.sh'), 'utf8')
        assert.ok(plugin)
        assert.ok(args[1].startsWith('HEAD:plugins/'))
        output = files[args[1].slice('HEAD:plugins/'.length)]
        assert.ok(output)
        break
      default:
        throw Error('Unexpected Git operation: ' + args[0])
    }
    return options.encoding ? output : Buffer.from(output)
  }
  syncBuiltinESMExports()

  async function signer(directory, version, script, output) {
    const root = join(fixture, directory)
    fs.mkdirSync(join(root, 'scripts'), { recursive: true })
    fs.mkdirSync(join(root, 'lib'))
    fs.writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', version }))
    fs.copyFileSync(join(repo, 'lib/plugin-updates.js'), join(root, 'lib/plugin-updates.js'))
    const upstream = fs.readFileSync(join(repo, 'lib/updates.js'), 'utf8')
    assert.ok(upstream.includes(pinned))
    fs.writeFileSync(join(root, 'lib/updates.js'), upstream.replace(pinned, spki.toString('base64')))
    const target = join(root, 'scripts', basename(script))
    fs.copyFileSync(script, target)
    process.argv = [process.execPath, target, output, key]
    await import(pathToFileURL(target))
  }

  const release = join(fixture, 'release')
  const legacy = join(fixture, 'legacy-release')
  fs.mkdirSync(legacy)
  fs.copyFileSync(join(release, 'Storybench-Setup-x64.exe'), join(legacy, 'Storybench-Setup-x64.exe'))
  await signer('legacy', '4.0.1', join(fixture, 'legacy-signer.js'), legacy)
  await signer('update-signer', '4.0.1', join(repo, 'scripts/sign-update.js'), release)
  plugin = true
  await signer('plugin-signer', '4.0.0', join(repo, 'scripts/sign-plugins.js'), join(fixture, 'plugin-release'))

  const { updateService } = await import(pathToFileURL(join(fixture, 'legacy/lib/updates.js')))
  for (const [platform, expected] of [['win32', 'Storybench-Setup-x64.exe'], ['darwin', 'Storybench-source.tar.gz']]) {
    const update = updateService({
      current: 'v4.0.0', key: publicKey, platform,
      plugins: () => null, highWater: () => 0,
      async get(url) {
        if (url.startsWith('https://api.github.com/')) return JSON.stringify([{
          tag_name: 'v4.0.1',
          assets: ['Storybench-update.json', expected].map(name => ({ name }))
        }])
        return fs.readFileSync(join(release, basename(url)))
      },
      install(bytes, version) {
        assert.deepEqual(bytes, fs.readFileSync(join(release, expected)))
        assert.equal(version, 'v4.0.1')
      },
    })
    assert.equal((await update({ action: 'check' })).ready, true)
    assert.equal((await update({ action: 'install', version: 'v4.0.1', confirm: true })).installed, 'v4.0.1')
  }
"#;
