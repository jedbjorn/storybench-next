use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::path::PathBuf;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

struct Request {
    stream: TcpStream,
    target: String,
    method: String,
    headers: HashMap<String, String>,
    #[cfg(unix)]
    body: Value,
}

impl Request {
    async fn receive(listener: &TcpListener) -> Self {
        let (stream, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let mut request_line = line.split_whitespace();
        let method = request_line.next().unwrap().to_owned();
        let target = request_line.next().unwrap().to_owned();
        let mut headers = HashMap::new();
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if line.trim().is_empty() {
                break;
            }
            let (key, value) = line.split_once(':').unwrap();
            headers.insert(key.to_ascii_lowercase(), value.trim().to_owned());
        }
        let length = headers
            .get("content-length")
            .map(|length| length.parse().unwrap())
            .unwrap_or(0);
        let mut bytes = vec![0; length];
        reader.read_exact(&mut bytes).await.unwrap();
        Self {
            stream: reader.into_inner(),
            target,
            method,
            headers,
            #[cfg(unix)]
            body: if length == 0 {
                Value::Null
            } else {
                serde_json::from_slice(&bytes).unwrap()
            },
        }
    }

    fn expect(&self, method: &str, path: &str) {
        assert_eq!(self.method, method);
        assert_eq!(self.target, path);
    }

    #[cfg(unix)]
    async fn reply(self, body: Value) {
        self.respond("200 OK", "application/json", &body.to_string())
            .await;
    }

    async fn respond(mut self, status: &str, kind: &str, body: &str) {
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        self.stream.write_all(response.as_bytes()).await.unwrap();
    }

    async fn events(mut self) -> TcpStream {
        self.expect("GET", "/api/event");
        assert_eq!(self.headers["accept"], "text/event-stream");
        self.stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: heartbeat\r\n\r\n")
            .await
            .unwrap();
        self.stream
    }
}

#[cfg(unix)]
async fn event(stream: &mut TcpStream, kind: &str, props: Value) {
    let line = format!("data: {}\r\n\r\n", json!({ "type": kind, "data": props }));
    stream.write_all(line.as_bytes()).await.unwrap();
}

fn launcher(cwd: &Path) -> Launcher {
    Launcher {
        executable: PathBuf::from("fixture"),
        cwd: cwd.to_owned(),
        env: HashMap::new(),
    }
}

#[test]
fn config_preserves_wildcards_and_the_existing_mcp_format() {
    let mut launcher = launcher(Path::new("Example library/Draft"));
    let mcp = json!({ "command": "storybench", "args": ["mcp"], "env": { "TEST": "1" } });
    let config = |value: Value, native: bool, ask: bool| {
        let mut launcher = launcher.clone();
        launcher
            .env
            .insert("OPENCODE_CONFIG_CONTENT".into(), value.to_string());
        serde_json::from_str::<Value>(
            &configuration(&launcher, &mcp, &LaunchRules::new(true, ask, native), &[]).unwrap(),
        )
        .unwrap()
    };
    let legacy = config(
        json!({
            "permission": {"bash": "ask", "task": "allow", "*": "allow"},
            "mcp": {"timeout": 30000, "other": {"enabled": false}},
            "server": {"hostname": "0.0.0.0"},
            "plugins": ["user-plugin"]
        }),
        false,
        false,
    );
    let order: Vec<_> = legacy["permission"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(order, ["bash", "*", "question", "task", "automation_*"]);
    assert_eq!(legacy["mcp"]["other"], json!({ "enabled": false }));
    assert_eq!(legacy["mcp"]["storybench"]["timeout"], 3600000);
    assert_eq!(legacy["mcp"]["storybench"]["environment"], mcp["env"]);
    assert_eq!(legacy["plugins"], json!(["user-plugin"]));
    assert!(legacy.get("server").is_none());

    let native = config(
        json!({
            "permissions": [
                {"action": "subagent", "resource": "*", "effect": "allow"},
                {"action": "*", "resource": "*", "effect": "allow"}
            ],
            "mcp": {"timeout": 30000}
        }),
        true,
        true,
    );
    assert_eq!(native["mcp"]["timeout"], 30000);
    assert_eq!(native["mcp"]["servers"]["storybench"]["disabled"], false);
    assert_eq!(
        native["mcp"]["servers"]["storybench"]["command"],
        json!(["storybench", "mcp"])
    );
    let denied: Vec<_> = native["permissions"]
        .rows()
        .iter()
        .skip(1)
        .map(|rule| rule["action"].s())
        .collect();
    assert_eq!(native["permissions"][0]["effect"], "allow");
    assert!(denied.contains(&"shell") && denied.contains(&"automation_*"));
    assert!(!denied.contains(&"question") && !denied.contains(&"bash"));

    launcher
        .env
        .insert("OPENCODE_CONFIG_CONTENT".into(), r#""private""#.into());
    let error = configuration(
        &launcher,
        &Value::Null,
        &LaunchRules::new(false, false, false),
        &[],
    )
    .unwrap_err();
    assert!(error.to_string().contains("Expected JSON"));
    assert!(!error.to_string().contains("private"));
}

const FLASH: &str = "deepseek-v4.1-flash:latest";

#[test]
fn managed_ollama_cloud_adds_flash_without_switching_the_default() -> Result<()> {
    let launcher = launcher(Path::new("Example library/Draft"));
    let overlay = crate::key_proxy::Overlay {
        provider: "ollama-cloud".into(),
        token: "temporary-stand-in".into(),
        base_url: "http://127.0.0.1:12345/0".into(),
        models: vec![],
    };
    let config = configuration(
        &launcher,
        &Value::Null,
        &LaunchRules::new(false, true, false),
        &[overlay],
    )?;
    assert!(!config.contains("temporary-stand-in"));
    assert_eq!(
        serde_json::from_str::<Value>(&config)?,
        json!({"providers":{"ollama-cloud":{
            "settings":{"apiKey":"{env:STORYBENCH_OPENCODE_PROXY_TOKEN_0}",
                        "baseURL":"{env:STORYBENCH_OPENCODE_PROXY_URL_0}"},
            "models":{(FLASH):{}}
        }}})
    );
    assert!(launcher.env.is_empty());
    Ok(())
}

#[test]
fn managed_settings_keep_native_and_legacy_models_and_permissions() -> Result<()> {
    let mut launcher = launcher(Path::new("Example library/Draft"));
    let model = json!({"name":"Existing title", "variants":{"quick":{"reasoning":false}}});
    let source = json!({
        "model": format!("office/{FLASH}"),
        "permission":{"*":"allow"},
        "provider":{"office":{"npm":"@ai-sdk/openai-compatible",
            "models":{(FLASH):model}, "options":{"timeout":12000,"baseURL":"http://localhost:1"}}},
        "providers":{
            "ollama-cloud":{"models":{(FLASH):model},"settings":{"timeout":24000}},
            "untouched":{"name":"Personal"}
        }
    });
    launcher
        .env
        .insert("OPENCODE_CONFIG_CONTENT".into(), source.to_string());
    let overlays = ["office", "ollama-cloud", "local"].map(|provider| crate::key_proxy::Overlay {
        provider: provider.into(),
        token: "temporary-stand-in".into(),
        base_url: "http://127.0.0.1:12345".into(),
        models: vec![FLASH.into()],
    });
    let config = configuration(
        &launcher,
        &Value::Null,
        &LaunchRules::new(false, true, false),
        &overlays,
    )?;
    let updated: Value = serde_json::from_str(&config)?;
    let mut expected = source.clone();
    expected["providers"]["local"] = json!({
        "package":"@opencode/ai/providers/openai-compatible", "models":{(FLASH):{}}
    });
    for (i, (kind, provider, field)) in [
        ("provider", "office", "options"),
        ("providers", "ollama-cloud", "settings"),
        ("providers", "local", "settings"),
    ]
    .into_iter()
    .enumerate()
    {
        expected[kind][provider][field]["apiKey"] =
            json!(format!("{{env:STORYBENCH_OPENCODE_PROXY_TOKEN_{i}}}"));
        expected[kind][provider][field]["baseURL"] =
            json!(format!("{{env:STORYBENCH_OPENCODE_PROXY_URL_{i}}}"));
    }
    assert_eq!(updated, expected);
    assert_eq!(launcher.env["OPENCODE_CONFIG_CONTENT"], source.to_string());
    Ok(())
}

#[test]
fn selector_retains_native_defaults_and_checks_automatic_accounts() {
    let selected = model_choice("fixture/nested/model", "quick").unwrap();
    assert_eq!(
        selected,
        json!({ "providerID": "fixture", "id": "nested/model", "variant": "quick" })
    );
    assert_eq!(
        model_choice("fixture/nested/model", "").unwrap(),
        json!({
            "providerID": "fixture", "id": "nested/model"
        })
    );
    assert!(model_choice("invalid model/x", "").is_err());
    assert!(model_choice("", "").unwrap().is_null());
    let list = json!([
        {
            "id": "nested/model", "providerID": "fixture", "type": "chat",
            "modelID": "external", "headers": {"api-key": "private"},
            "variants": [{"id": "quick", "settings": {"private": true}}, {"id": ""}],
            "experimental": {"defaultVariant": "quick"}
        },
        {"id": "nested/model", "providerID": "fixture", "name": "Duplicate"},
        {"id": "second", "providerID": "fixture", "modelID": "external"},
        {"id": "disabled", "providerID": "fixture", "enabled": false},
        {"id": "old", "providerID": "fixture", "status": "deprecated"},
        {"id": "voice", "providerID": "fixture", "type": "speech"}
    ]);
    let result = catalog(&list, selected.clone()).unwrap();
    assert_eq!(
        result.models,
        vec![
            json!({"id": "fixture/nested/model", "name": "nested/model", "efforts": ["quick"],
            "default": true, "defaultEffort": "quick"}),
            json!({"id": "fixture/second", "name": "second", "efforts": []})
        ]
    );
    assert!(
        result
            .check_automatic(&selected, "fixture/nested/model")
            .is_ok()
    );
    let result = catalog(&list, json!({ "providerID": "different", "id": "other" })).unwrap();
    assert!(
        result
            .check_automatic(&selected, "fixture/nested/model")
            .is_err()
    );
    assert!(identifier("../other").is_err());
}

#[tokio::test]
async fn api_streams_fragments_and_sanitizes_errors() {
    time::timeout(Duration::from_secs(5), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = Api::new(
            listener.local_addr().unwrap().port(),
            "fixture".into(),
            Path::new("Test space"),
        )
        .unwrap();
        let server = async {
            let request = Request::receive(&listener).await;
            let expected = STANDARD.encode("opencode:fixture");
            assert_eq!(
                request.headers["authorization"],
                format!("Basic {expected}")
            );
            let mut stream = request.events().await;
            stream.write_all(b"da").await.unwrap();
            stream
                .write_all(b"ta: {\"type\":\"server.connected\"}\n\n")
                .await
                .unwrap();
            let line = "data: {\"type\":\"text\",\"data\":\"❄\"}\r\n";
            let split = line.find('❄').unwrap() + 1;
            stream.write_all(&line.as_bytes()[..split]).await.unwrap();
            time::sleep(Duration::from_millis(5)).await;
            stream.write_all(&line.as_bytes()[split..]).await.unwrap();
            stream
                .write_all(b"data: invalid private provider data\n")
                .await
                .unwrap();
            let request = Request::receive(&listener).await;
            let url = url::Url::parse(&format!("http://127.0.0.1{}", request.target)).unwrap();
            assert_eq!(url.path(), "/api/model/default");
            assert_eq!(
                url.query_pairs().next().unwrap(),
                ("location[directory]".into(), "Test space".into())
            );
            request
                .respond(
                    "409 Conflict",
                    "application/problem+json",
                    r#"{"_tag":"ConflictError","message":"private"}"#,
                )
                .await;
            Request::receive(&listener)
                .await
                .respond("200 OK", "text/html", "<html>private")
                .await;
        };
        let client = async {
            let mut events = api.events().await.unwrap();
            assert_eq!(events.next().await.unwrap()["type"], "server.connected");
            assert_eq!(events.next().await.unwrap()["data"], "❄");
            assert_eq!(
                events.next().await.unwrap_err().to_string(),
                "OpenCode sent an invalid event."
            );
            let error = api.get("/api/model/default").await.unwrap_err();
            assert_eq!(Notice::status(&error), Some(409));
            assert!(error.to_string().contains("HTTP 409 ConflictError"));
            assert!(!error.to_string().contains("private"));
            assert_eq!(
                api.get("/api/model").await.unwrap_err().to_string(),
                outdated().to_string()
            );
        };
        tokio::join!(server, client);
    })
    .await
    .unwrap();
}

#[cfg(unix)]
mod native {
    use super::*;
    use std::{os::unix::fs::PermissionsExt, sync::Arc};
    use tempfile::TempDir;

    // Same opt-in as the native CLI fixture. No inherited settings, accounts
    // or plugins. This exercises the configuration parser in OpenCode itself.
    #[tokio::test]
    #[ignore = "optional offline OpenCode 2 discovery with STORYBENCH_TEST_OPENCODE"]
    async fn installed_cli_discovers_managed_flash_in_an_empty_home() -> Result<()> {
        let Some(executable) = std::env::var_os("STORYBENCH_TEST_OPENCODE") else {
            return Ok(());
        };
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        crate::vault::action(
            home,
            json!({
                "provider":"ollama-cloud",
                "baseUrl":format!("http://{}/v1", upstream.local_addr()?),
                "key":"storybench-only-fixture-key"
            }),
        )?;
        let mut launcher = launcher(home);
        launcher.executable = executable.into();
        for (name, value) in [
            ("HOME", home.to_owned()),
            ("USERPROFILE", home.to_owned()),
            ("TMPDIR", home.to_owned()),
            ("XDG_DATA_HOME", home.join("data")),
            ("XDG_CONFIG_HOME", home.join("config")),
            ("XDG_CACHE_HOME", home.join("cache")),
            ("XDG_STATE_HOME", home.join("state")),
        ] {
            launcher
                .env
                .insert(name.into(), value.to_string_lossy().into());
        }
        launcher.env.insert("PATH".into(), "/usr/bin:/bin".into());
        for flag in [
            "OPENCODE_DISABLE_MODELS_FETCH",
            "OPENCODE_DISABLE_DEFAULT_PLUGINS",
            "OPENCODE_DISABLE_AUTOUPDATE",
            "OPENCODE_DISABLE_EXTERNAL_SKILLS",
            "OPENCODE_DISABLE_CLAUDE_CODE",
            "OPENCODE_DISABLE_LSP_DOWNLOAD",
        ] {
            launcher.env.insert(flag.into(), "1".into());
        }
        let discover = || async {
            let catalog = tokio::select! {
                result = launcher.catalog("opencode", Duration::from_secs(60)) => result,
                _ = upstream.accept() => anyhow::bail!("Offline discovery contacted a provider."),
            };
            assert_eq!(catalog["error"], Value::Null);
            Ok::<_, anyhow::Error>(catalog["models"].clone())
        };
        let id = format!("ollama-cloud/{FLASH}");
        let models = discover().await?;
        assert_eq!(
            models
                .rows()
                .iter()
                .filter(|model| model["id"] == id)
                .count(),
            1
        );
        // The user can also have a custom provider in an on-disk profile.
        // A managed key alone should keep its models and default selection.
        let file = home.join("config/opencode/opencode.json");
        std::fs::create_dir_all(file.parent().unwrap())?;
        let office = format!("office/{FLASH}");
        let profile = json!({
            "model":office,
            "providers":{
                "office":{"package":"@opencode/ai/providers/openai-compatible",
                          "models":{(FLASH):{"name":"Office title"}}},
                "ollama-cloud":{"models":{(FLASH):{"name":"Existing title"}}}
            }
        })
        .to_string();
        std::fs::write(&file, &profile)?;
        crate::vault::action(
            home,
            json!({
                "provider":"office",
                "baseUrl":format!("http://{}/v1", upstream.local_addr()?),
                "key":"storybench-office-fixture-key"
            }),
        )?;
        let models = discover().await?;
        for (target, title, preferred) in [
            (id, "Existing title", false),
            (office, "Office title", true),
        ] {
            let model = models.rows().iter().find(|m| m["id"] == target).unwrap();
            assert_eq!(model["name"], title);
            assert_eq!(model["default"].yes(), preferred);
        }
        assert_eq!(std::fs::read_to_string(file)?, profile);
        Ok(())
    }

    struct Mock {
        dir: TempDir,
        listener: TcpListener,
        launcher: Launcher,
    }

    impl Mock {
        async fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let cwd = dir.path().join("Test project");
            std::fs::create_dir(&cwd).unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut launcher = launcher(&cwd);
            launcher.executable = dir.path().join("fixture");
            launcher.env = HashMap::from([
                ("HOME".to_owned(), dir.path().to_string_lossy().into_owned()),
                (
                    "TMPDIR".to_owned(),
                    dir.path().to_string_lossy().into_owned(),
                ),
                ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
                ("OPENCODE_PASSWORD".to_owned(), "existing".to_owned()),
                ("OPENCODE_SERVER_PASSWORD".to_owned(), "existing".to_owned()),
                (
                    "MOCK_PORT".to_owned(),
                    listener.local_addr().unwrap().port().to_string(),
                ),
            ]);
            std::fs::write(
                &launcher.executable,
                r#"#!/bin/sh
[ "$#" = 3 ] && [ "$1" = serve ] && [ "$2" = --hostname=127.0.0.1 ] && [ "$3" = --port=0 ] || exit 1
[ "$OPENCODE_SERVER_USERNAME" = opencode ] && [ "$OPENCODE_PASSWORD" = "$OPENCODE_SERVER_PASSWORD" ] || exit 1
[ -n "$OPENCODE_PASSWORD" ] && [ "$OPENCODE_PASSWORD" != existing ] || exit 1
printf '%s' "$OPENCODE_PASSWORD" > password
printf '%s' "$OPENCODE_CONFIG_CONTENT" > configuration
if [ -n "$STORYBENCH_OPENCODE_PROXY_URL_0" ]; then
    [ -n "$STORYBENCH_OPENCODE_PROXY_TOKEN_0" ] || exit 1
    env | grep -q 'storybench-only-fixture-key' && exit 1
    printf '%s' "$STORYBENCH_OPENCODE_PROXY_URL_0" > endpoint
fi
printf '\033[1m%sserver listening on http://127.0.0.1:%s/\033[0m\r\n' "$MOCK_PREFIX" "$MOCK_PORT"
exec /bin/sleep 30
"#,
            )
            .unwrap();
            std::fs::set_permissions(&launcher.executable, std::fs::Permissions::from_mode(0o700))
                .unwrap();
            Self {
                dir,
                listener,
                launcher,
            }
        }

        async fn next(&self) -> Request {
            let request = Request::receive(&self.listener).await;
            let password = std::fs::read_to_string(self.launcher.cwd.join("password")).unwrap();
            let expected = STANDARD.encode(format!("opencode:{password}"));
            assert_eq!(
                request.headers["authorization"],
                format!("Basic {expected}")
            );
            request
        }

        fn session(&self, id: &str) -> Value {
            json!({ "data": { "id": id, "location": { "directory": self.launcher.cwd } } })
        }

        fn call(&self, allow: bool, resume: bool) -> (Call, Arc<crate::Run>) {
            struct Host;
            #[async_trait::async_trait]
            impl crate::Host for Host {
                async fn call(&self, _: &str, _: Value) -> Result<Value> {
                    panic!("the OpenCode fixture does not call host services");
                }
            }
            let store = storybench_store::Store::new(self.dir.path()).unwrap();
            let chat = crate::Chat::with_env(
                store,
                self.dir.path().into(),
                Arc::new(Host),
                self.launcher.env.clone(),
            );
            let mut state = crate::Run::new(
                "fixture-turn".into(),
                "fixture-chat".into(),
                "fixture",
                self.launcher.cwd.clone(),
                "opencode",
            );
            state.allow_tools = allow;
            if resume {
                state.live.get_mut().session = "ses_fixture".into();
            }
            let active = Arc::new(state);
            let mut call = chat.lead_call(
                &active,
                &json!({
                    "executable": self.launcher.executable,
                    "cwd": self.launcher.cwd,
                    "model": "fixture/test",
                    "mcp": { "command": "storybench", "args": ["mcp"], "env": {} },
                }),
                "Review it".to_owned(),
                false,
            );
            call.launcher = self.launcher.clone();
            (call, active)
        }

        async fn subscribe(&self) -> TcpStream {
            let mut stream = self.next().await.events().await;
            event(&mut stream, "server.connected", json!({})).await;
            stream
        }

        async fn catalog(&self, default: &str, updated: bool) {
            let mut stream = self.subscribe().await;
            let model = json!({
                "providerID": "fixture",
                "id": "test",
                "headers": {"secret": "private"},
                "variants": [{"id": "high", "settings": {"private": true}}]
            });
            let first = self.next().await;
            assert!(
                first
                    .target
                    .starts_with("/api/model?location%5Bdirectory%5D=")
            );
            first.reply(json!({ "data": [] })).await;
            if updated {
                event(&mut stream, "model.updated", json!({})).await;
            } else {
                // Without an update event OpenCode's catalog can still settle.
                for _ in 0..2 {
                    let request = self.next().await;
                    assert!(request.target.starts_with("/api/model?"));
                    request.reply(json!({ "data": [model] })).await;
                }
            }
            for _ in 0..2 {
                let request = self.next().await;
                if request.target.starts_with("/api/model?") {
                    request.reply(json!({ "data": [model] })).await;
                } else {
                    assert!(request.target.starts_with("/api/model/default?"));
                    request
                        .reply(json!({ "data": { "providerID": default, "id": "test" } }))
                        .await;
                }
            }
        }
    }

    async fn session_event(stream: &mut TcpStream, kind: &str, mut props: Value) {
        props["sessionID"] = json!("ses_fixture");
        event(stream, kind, props).await;
    }

    #[tokio::test]
    async fn managed_turn_uses_login_home_and_revokes_proxy_on_cancel() -> Result<()> {
        time::timeout(Duration::from_secs(8), async {
            let mock = Mock::new().await;
            let (mut call, _) = mock.call(true, false);
            call.chat
                .opencode_keys(json!({
                    "provider":"ollama-cloud", "baseUrl":"http://127.0.0.1:1/v1",
                    "key":"storybench-only-fixture-key"
                }))
                .await?;
            call.model = format!("ollama-cloud/{FLASH}");
            let stop = call.cancel.clone();
            let fixture = async {
                let request = mock.next().await;
                request.expect("POST", "/api/session");
                assert_eq!(request.body["model"]["id"], FLASH);
                let dir = &mock.launcher.cwd;
                let contents = std::fs::read_to_string(dir.join("configuration")).unwrap();
                let config: Value = serde_json::from_str(&contents).unwrap();
                assert_eq!(
                    config["providers"]["ollama-cloud"]["models"][FLASH],
                    json!({})
                );
                let endpoint = std::fs::read_to_string(dir.join("endpoint")).unwrap();
                let url = url::Url::parse(&endpoint).unwrap();
                assert_eq!(url.host_str(), Some("127.0.0.1"));
                let address = (std::net::Ipv4Addr::LOCALHOST, url.port().unwrap());
                drop(TcpStream::connect(address).await.unwrap());
                stop.cancel();
                address
            };
            let (result, address) = tokio::join!(run(call), fixture);
            assert_eq!(storybench_core::status(&result.unwrap_err()), 499);
            while TcpStream::connect(address).await.is_ok() {
                tokio::task::yield_now().await;
            }
            assert!(!mock.launcher.cwd.join(".local").exists());
            Ok(())
        })
        .await?
    }

    async fn prompt(mock: &Mock) -> TcpStream {
        let request = mock.next().await;
        request.expect("POST", "/api/session");
        assert_eq!(
            request.body["model"],
            json!({ "providerID": "fixture", "id": "test" })
        );
        assert_eq!(request.body["permissions"][0]["action"], "subagent");
        request.reply(mock.session("ses_fixture")).await;
        let stream = mock.subscribe().await;
        let request = mock.next().await;
        request.expect("POST", "/api/session/ses_fixture/prompt");
        assert_eq!(request.body, json!({ "text": "Review it" }));
        request
            .reply(json!({ "data": { "id": "inbox_prompt" } }))
            .await;
        stream
    }

    #[tokio::test]
    async fn private_model_listing_waits_for_catalogs_and_reports_old_servers() {
        time::timeout(Duration::from_secs(10), async {
            let mut mock = Mock::new().await;
            for updated in [true, false] {
                let (result, ()) = tokio::join!(models(&mock.launcher), mock.catalog("fixture", updated));
                assert_eq!(result.unwrap(), json!({
                    "models": [{ "id": "fixture/test", "name": "test", "efforts": ["high"], "default": true }]
                }));
                let configuration = std::fs::read_to_string(mock.launcher.cwd.join("configuration")).unwrap();
                assert_eq!(serde_json::from_str::<Value>(&configuration).unwrap(), json!({
                    "permission": { "question": "deny" }
                }));
            }
            mock.launcher.env.insert("MOCK_PREFIX".into(), "opencode ".into());
            let result = models(&mock.launcher).await.unwrap();
            assert_eq!(result["error"], outdated().to_string());
        }).await.unwrap();
    }

    #[tokio::test]
    async fn automatic_selection_and_resume_check_the_production() {
        time::timeout(Duration::from_secs(10), async {
            let mock = Mock::new().await;
            let (mut call, _) = mock.call(true, true);
            call.automatic = true;
            let (result, ()) = tokio::join!(run(call), mock.catalog("other", true));
            assert!(
                result
                    .unwrap_err()
                    .to_string()
                    .contains("different models or providers")
            );
            assert!(
                time::timeout(Duration::from_millis(20), mock.listener.accept())
                    .await
                    .is_err()
            );

            let (call, _) = mock.call(true, true);
            let fixture = async {
                let request = mock.next().await;
                request.expect("GET", "/api/session/ses_fixture");
                request.reply(json!({
                    "data": { "id": "ses_fixture", "location": { "directory": mock.dir.path() } }
                })).await;
            };
            let (result, ()) = tokio::join!(run(call), fixture);
            let message = result.unwrap_err().to_string();
            assert!(message.contains("different project"));
            assert!(!message.contains(mock.dir.path().to_str().unwrap()));
            assert!(
                time::timeout(Duration::from_millis(20), mock.listener.accept())
                    .await
                    .is_err()
            );
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn stale_idle_does_not_finish_the_turn_and_prompt_failure_interrupts() {
        time::timeout(Duration::from_secs(10), async {
            let mock = Mock::new().await;
            let (call, active) = mock.call(true, false);
            let fixture = async {
                let mut stream = prompt(&mock).await;
                session_event(&mut stream, "session.idle", json!({})).await;
                let request = mock.next().await;
                request.expect("GET", "/api/session/ses_fixture");
                request
                    .reply(json!({ "data": { "time": { "idle": 0 }, "outcome": "failed" } }))
                    .await;
                session_event(
                    &mut stream,
                    "session.text.ended",
                    json!({
                        "assistantMessageID": "final", "ordinal": 0, "text": "Full answer."
                    }),
                )
                .await;
                session_event(&mut stream, "session.idle", json!({})).await;
                let request = mock.next().await;
                request.expect("GET", "/api/session/ses_fixture");
                request
                    .reply(json!({ "data": {
                    "time": { "idle": super::ms() + 1 }, "outcome": "succeeded"
                } }))
                    .await;
            };
            let (result, ()) = tokio::join!(run(call), fixture);
            result.unwrap();
            assert_eq!(active.live.lock().reply, "Full answer.");

            let (call, _) = mock.call(true, false);
            let fixture = async {
                let request = mock.next().await;
                request.expect("POST", "/api/session");
                request.reply(mock.session("ses_fixture")).await;
                let _stream = mock.subscribe().await;
                let request = mock.next().await;
                request.expect("POST", "/api/session/ses_fixture/prompt");
                request
                    .respond(
                        "409 Conflict",
                        "application/json",
                        r#"{"_tag":"ConflictError","message":"private"}"#,
                    )
                    .await;
                let request = mock.next().await;
                request.expect("POST", "/api/session/ses_fixture/interrupt");
                request.reply(json!({ "interrupted": true })).await;
            };
            let (result, ()) = tokio::join!(run(call), fixture);
            let message = result.unwrap_err().to_string();
            assert!(message.contains("HTTP 409 ConflictError"));
            assert!(!message.contains("private"));
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn early_stream_end_and_provider_failure_interrupt_without_exposing_details() {
        time::timeout(Duration::from_secs(10), async {
            for provider_error in [false, true] {
                let mock = Mock::new().await;
                let (call, active) = mock.call(true, false);
                let fixture = async {
                    let mut stream = prompt(&mock).await;
                    session_event(
                        &mut stream,
                        "session.text.delta",
                        json!({
                            "assistantMessageID": "partial", "ordinal": 0, "delta": "Review"
                        }),
                    )
                    .await;
                    if provider_error {
                        session_event(
                            &mut stream,
                            "session.execution.failed",
                            json!({
                                "error": { "type": "ProviderAuthError", "response": "private" }
                            }),
                        )
                        .await;
                    }
                    drop(stream);
                    let request = mock.next().await;
                    request.expect("POST", "/api/session/ses_fixture/interrupt");
                    request.reply(json!({ "interrupted": true })).await;
                };
                let (result, ()) = tokio::join!(run(call), fixture);
                let error = result.unwrap_err().to_string();
                if provider_error {
                    assert!(error.contains("ProviderAuthError"));
                } else {
                    assert!(error.contains("disconnected before the turn finished"));
                }
                assert!(!error.contains("private"));
                assert_eq!(active.live.lock().reply, "Review");
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn permission_forms_retry_and_usage_follow_the_session_stream() {
        time::timeout(Duration::from_secs(10), async {
            let mock = Mock::new().await;
            let (call, active) = mock.call(true, false);
            let fixture = async {
                let mut stream = prompt(&mock).await;
                session_event(&mut stream, "session.execution.started", json!({})).await;
                session_event(&mut stream, "session.text.delta", json!({
                    "assistantMessageID": "partial", "ordinal": 0, "delta": "❄😀"
                })).await;
                session_event(&mut stream, "session.step.failed", json!({
                    "assistantMessageID": "partial",
                    "tokens": { "input": 10, "output": 5, "reasoning": 3, "cache": { "read": 10, "write": 2 } }
                })).await;
                session_event(&mut stream, "session.retry.scheduled", json!({})).await;
                event(&mut stream, "session.created", json!({
                    "sessionID": "ses_child", "parentID": "ses_fixture"
                })).await;
                let permission = json!({
                    "sessionID": "ses_child", "id": "read_draft", "action": "read", "resources": ["draft"]
                });
                event(&mut stream, "permission.asked", permission.clone()).await;
                event(&mut stream, "permission.asked", permission).await;
                let request = mock.next().await;
                request.expect("POST", "/api/session/ses_child/permission/read_draft/reply");
                assert_eq!(request.body, json!({ "decision": "once" }));
                request.respond("404 Not Found", "application/json", r#"{"_tag":"PermissionNotFoundError"}"#).await;

                event(&mut stream, "form.created", json!({ "form": {
                    "sessionID": "ses_fixture", "id": "external", "title": "External",
                    "fields": [{ "key": "sign-in", "type": "external", "url": "https://example.com" }]
                }})).await;
                let request = mock.next().await;
                request.expect("DELETE", "/api/session/ses_fixture/form/external?message=The%20user%20skipped%20this%20question.");
                request.respond("204 No Content", "application/json", "").await;

                event(&mut stream, "form.created", json!({ "form": {
                    "sessionID": "ses_fixture", "id": "trimmed", "title": "Format",
                    "fields": [{
                        "key": "format", "description": "Choose a format", "type": "string",
                        "options": [{"label": " Video ", "value": "video"}], "custom": false
                    }]
                }})).await;
                let pending = wait_for_request(&active).await;
                assert_eq!(pending["choices"][0]["label"], "Video");
                active.answer(&json!({
                    "action": "answer", "turn": active.id, "request": pending["id"],
                    "answers": ["Video"]
                })).unwrap();
                let request = mock.next().await;
                request.expect("DELETE", "/api/session/ses_fixture/form/trimmed?message=The%20user%20skipped%20this%20question.");
                request.respond("204 No Content", "application/json", "").await;

                event(&mut stream, "form.created", json!({ "form": {
                    "sessionID": "ses_fixture", "id": "choices", "title": "Format",
                    "fields": [{
                        "key": "formats", "description": "Choose formats", "type": "multiselect",
                        "options": [{"label": "Video", "value": "mp4"}], "custom": true,
                        "minItems": 2, "maxItems": 2
                    }]
                }})).await;
                let pending = wait_for_request(&active).await;
                assert_eq!(pending["prompt"], "Choose formats (choose 2)");
                active.answer(&json!({
                    "action": "answer", "turn": active.id, "request": pending["id"],
                    "answers": ["Video", "Slides"]
                })).unwrap();
                let request = mock.next().await;
                request.expect("POST", "/api/session/ses_fixture/form/choices/reply");
                assert_eq!(request.body, json!({"answer": {"formats": ["mp4", "Slides"]}}));
                request.respond("400 Bad Request", "application/json", r#"{"_tag":"FormInvalidAnswerError"}"#).await;
                let request = mock.next().await;
                request.expect("DELETE", "/api/session/ses_fixture/form/choices?message=The%20user%20skipped%20this%20question.");
                request.respond("409 Conflict", "application/json", "{}").await;

                session_event(&mut stream, "session.step.started", json!({
                    "assistantMessageID": "final", "model": {"providerID": "fixture", "id": "actual"}
                })).await;
                session_event(&mut stream, "session.reasoning.delta", json!({"delta": "private"})).await;
                session_event(&mut stream, "session.text.delta", json!({
                    "assistantMessageID": "final", "ordinal": 0, "delta": "Full"
                })).await;
                session_event(&mut stream, "session.text.ended", json!({
                    "assistantMessageID": "final", "ordinal": 0, "text": "Full answer."
                })).await;
                session_event(&mut stream, "session.text.ended", json!({
                    "assistantMessageID": "final", "ordinal": 0, "text": "Full"
                })).await;
                session_event(&mut stream, "session.step.ended", json!({
                    "assistantMessageID": "final",
                    "tokens": { "input": 20, "output": 7, "reasoning": 2, "cache": { "read": 15, "write": 0 } }
                })).await;
                session_event(&mut stream, "session.usage.updated", json!({ "tokens": { "input": 999999 } })).await;
                session_event(&mut stream, "session.execution.succeeded", json!({})).await;
            };
            let (result, ()) = tokio::join!(run(call), fixture);
            assert!(result.unwrap().is_null());
            let state = active.live.lock();
            assert_eq!(state.reply, "Full answer.");
            assert_eq!(state.session, "ses_fixture");
            assert_eq!(state.usage, json!({
                "models": ["fixture/test", "fixture/actual"],
                "input": 57, "directInput": 30, "uncachedInput": 32, "cachedInput": 25,
                "cacheWrite": 2, "output": 17, "reasoning": 5, "total": 74, "complete": true,
            }));
        }).await.unwrap();
    }

    async fn wait_for_request(active: &crate::Run) -> Value {
        loop {
            if let Some(item) = active
                .live
                .lock()
                .pending
                .front()
                .map(|request| request.item.clone())
            {
                return item;
            }
            time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test]
    async fn cancel_interrupts_a_resumed_turn_awaiting_approval() {
        time::timeout(Duration::from_secs(10), async {
            let mock = Mock::new().await;
            let (call, active) = mock.call(false, true);
            let fixture = async {
                let request = mock.next().await;
                request.expect("GET", "/api/session/ses_fixture");
                request.reply(mock.session("ses_fixture")).await;
                let request = mock.next().await;
                request.expect("PATCH", "/api/session/ses_fixture");
                assert_eq!(request.body["permissions"][0]["action"], "subagent");
                request
                    .respond("204 No Content", "application/json", "")
                    .await;
                let request = mock.next().await;
                request.expect("POST", "/api/session/ses_fixture/model");
                assert!(request.body["model"].get("variant").is_none());
                request
                    .respond("204 No Content", "application/json", "")
                    .await;
                let mut stream = mock.subscribe().await;
                let request = mock.next().await;
                request.expect("POST", "/api/session/ses_fixture/prompt");
                request
                    .reply(json!({ "data": { "id": "inbox_prompt" } }))
                    .await;
                session_event(
                    &mut stream,
                    "session.step.ended",
                    json!({
                        "assistantMessageID": "partial", "tokens": {"input": 12, "output": 3}
                    }),
                )
                .await;
                session_event(
                    &mut stream,
                    "permission.asked",
                    json!({
                        "id": "confirm", "action": "edit", "resources": ["draft"]
                    }),
                )
                .await;
                let pending = wait_for_request(&active).await;
                assert!(pending["title"].s().contains("edit"));
                active.cancel.cancel();
                let request = mock.next().await;
                request.expect("POST", "/api/session/ses_fixture/interrupt");
                request.reply(json!({ "interrupted": true })).await;
            };
            let (result, ()) = tokio::join!(run(call), fixture);
            assert_eq!(storybench_core::status(&result.unwrap_err()), 499);
            let state = active.live.lock();
            assert_eq!(state.usage["complete"], false);
            assert!(state.pending.is_empty());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn steering_waits_for_delivery_even_when_the_turn_is_ending() {
        time::timeout(Duration::from_secs(10), async {
            for mode in ["early-delivery", "wakes-session", "refused"] {
                let mock = Mock::new().await;
                let (call, active) = mock.call(true, false);
                active
                    .live
                    .lock()
                    .steers
                    .push(json!({ "id": "local_steer", "prompt": "Make it shorter" }));
                let fixture = async {
                    let mut stream = prompt(&mock).await;
                    session_event(&mut stream, "session.execution.started", json!({})).await;
                    let request = mock.next().await;
                    request.expect("POST", "/api/session/ses_fixture/prompt");
                    assert_eq!(
                        request.body,
                        json!({"text": "Make it shorter", "delivery": "steer"})
                    );
                    if mode == "early-delivery" {
                        session_event(
                            &mut stream,
                            "session.inbox.delivered",
                            json!({ "inboxID": "remote" }),
                        )
                        .await;
                    } else {
                        session_event(&mut stream, "session.execution.succeeded", json!({})).await;
                        time::sleep(Duration::from_millis(25)).await;
                        assert!(active.live.lock().steers[0].get("at").is_none());
                    }
                    if mode == "refused" {
                        request
                            .respond("409 Conflict", "application/json", "{}")
                            .await;
                        // The first completion can finish this turn as soon as the send fails.
                        return;
                    }
                    request.reply(json!({ "data": { "id": "remote" } })).await;
                    if mode == "wakes-session" {
                        session_event(&mut stream, "session.execution.started", json!({})).await;
                        session_event(
                            &mut stream,
                            "session.inbox.delivered",
                            json!({ "inboxID": "remote" }),
                        )
                        .await;
                    }
                    session_event(
                        &mut stream,
                        "session.text.ended",
                        json!({
                            "assistantMessageID": "final", "ordinal": 0, "text": "Short answer."
                        }),
                    )
                    .await;
                    session_event(&mut stream, "session.execution.succeeded", json!({})).await;
                };
                let (result, ()) = tokio::join!(run(call), fixture);
                result.unwrap();
                let state = active.live.lock();
                assert_eq!(
                    state.steers[0].get("at").is_some(),
                    mode != "refused",
                    "{mode}"
                );
                if mode != "refused" {
                    assert_eq!(state.reply, "Short answer.", "{mode}");
                }
            }
        })
        .await
        .unwrap();
    }
}
