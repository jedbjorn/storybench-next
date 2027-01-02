//! Public Chat API tests. The tiny external executables are shared with the
//! frozen JavaScript and native desktop HTTP runs in test/client-parity.
#![cfg(unix)]

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use std::{env, fs};

use serde_json::{Value, json};
use storybench_chat::{Chat, Host};
use storybench_store::Store;
use tempfile::TempDir;

const CLIENT: &str = include_str!("../../../test/client-parity/fake-client.cjs");

fn node_executable() -> PathBuf {
    let node = env::var_os("STORYBENCH_TEST_NODE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            env::split_paths(&env::var_os("PATH").unwrap_or_default())
                .map(|dir| dir.join("node"))
                .find(|file| file.is_absolute() && storybench_core::executable(file))
                .expect("Install Node.js on PATH or set STORYBENCH_TEST_NODE to its absolute path")
        });
    assert!(
        node.is_absolute() && storybench_core::executable(&node),
        "STORYBENCH_TEST_NODE must name an absolute executable"
    );
    node
}

struct NoDesktopHooks;

#[async_trait::async_trait]
impl Host for NoDesktopHooks {
    async fn call(&self, op: &str, _: Value) -> anyhow::Result<Value> {
        anyhow::bail!("A catalog must not call a desktop hook: {op}")
    }
}

struct Fixture {
    temp: TempDir,
    chat: Chat,
}

impl Fixture {
    fn new(providers: &[&str]) -> Self {
        let tests = Path::new(env!("CARGO_TARGET_TMPDIR"));
        fs::create_dir_all(tests).unwrap();
        let temp = tempfile::Builder::new()
            .prefix("sbqa-rust-")
            .tempdir_in(tests)
            .unwrap();
        let root = temp.path().canonicalize().unwrap();
        let bin = root.join("bin");
        let home = root.join("home");
        let scratch = root.join("tmp");
        let wire = root.join("wire");
        for path in [&bin, &home, &scratch, &wire] {
            fs::create_dir(path).unwrap();
        }
        if !providers.is_empty() {
            symlink(node_executable(), bin.join("node")).unwrap();
            // Extensionless client names must retain the .cjs fixture format
            // even when the checkout surrounding Cargo's target uses modules.
            fs::write(bin.join("package.json"), r#"{"type":"commonjs"}"#).unwrap();
            for provider in providers {
                let file = bin.join(provider);
                // Only the private bin is on the child's PATH. This shebang
                // works when the Cargo target directory has spaces or a long path.
                fs::write(&file, format!("#!/usr/bin/env node\n{CLIENT}")).unwrap();
                fs::set_permissions(file, fs::Permissions::from_mode(0o700)).unwrap();
            }
        }
        // Pass a complete allowlist to Chat. No PATH lookup can reach a real
        // client and no provider keys or host profile paths are inherited.
        let env: HashMap<String, String> = [
            ("PATH", bin),
            ("HOME", home.clone()),
            ("TMPDIR", scratch),
            ("SBQA_WIRE", wire),
            ("CODEX_HOME", home.join(".codex")),
            ("CLAUDE_CONFIG_DIR", home.join(".claude")),
            ("XDG_CONFIG_HOME", home.join("config")),
            ("XDG_DATA_HOME", home.join("data")),
            ("XDG_CACHE_HOME", home.join("cache")),
            ("XDG_STATE_HOME", home.join("state")),
        ]
        .into_iter()
        .map(|(key, path)| (key.to_owned(), path.to_str().unwrap().to_owned()))
        .collect();
        let store = Store::new(root.join("library")).unwrap();
        let chat = Chat::with_env(store, home, Arc::new(NoDesktopHooks), env);
        Self { temp, chat }
    }

    async fn catalog(&self, provider: &str) -> anyhow::Result<Value> {
        tokio::time::timeout(
            Duration::from_secs(30),
            self.chat.action(
                "library",
                json!({"action": "catalog", "provider": provider}),
            ),
        )
        .await
        .expect("Catalog request timed out")
    }

    fn trace(&self, provider: &str) -> Vec<Value> {
        let file = self
            .temp
            .path()
            .join("wire")
            .join(format!("{provider}.jsonl"));
        fs::read_to_string(file)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.chat.close();
    }
}

#[tokio::test]
async fn empty_fixture_path_never_uses_an_installed_client() {
    let fixture = Fixture::new(&[]);
    let read = fixture
        .chat
        .action("library", json!({"action": "read"}))
        .await
        .unwrap();
    assert_eq!(read["toolPermissions"], "allow");
    let providers = read["providers"].as_array().unwrap();
    assert_eq!(providers.len(), 3);
    for id in ["codex", "claude", "opencode"] {
        let provider = providers.iter().find(|row| row["id"] == id).unwrap();
        assert!(provider.get("executable").is_none());
        let error = fixture.catalog(id).await.unwrap_err();
        assert!(error.to_string().contains("CLI not found"), "{error}");
    }
}

#[tokio::test]
async fn synthetic_native_catalogs_preserve_model_ids_variants_and_discovery_only_wire() {
    let fixture = Fixture::new(&["codex", "claude", "opencode"]);
    let (codex, claude, opencode) = tokio::join!(
        fixture.catalog("codex"),
        fixture.catalog("claude"),
        fixture.catalog("opencode")
    );
    for (provider, catalog, version, models) in [
        (
            "codex",
            codex,
            "1.2.3",
            json!(["fixture-codex", "alternate"]),
        ),
        ("claude", claude, "2.1.12", json!(["fixture-claude"])),
        ("opencode", opencode, "2.1.0", json!(["fixture/test"])),
    ] {
        let catalog = catalog.unwrap();
        assert_eq!(catalog["version"], version, "{provider}: {catalog}");
        assert_eq!(
            catalog["executable"],
            json!(
                fixture
                    .temp
                    .path()
                    .canonicalize()
                    .unwrap()
                    .join("bin")
                    .join(provider)
            )
        );
        assert!(catalog.get("signInRequired").is_none(), "{catalog}");
        let ids = catalog["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|model| &model["id"])
            .collect::<Vec<_>>();
        assert_eq!(json!(ids), models, "{provider}: {catalog}");
        assert_eq!(catalog["models"][0]["efforts"], json!(["low"]));
        let trace = fixture.trace(provider);
        assert!(
            trace.iter().all(|row| row["kind"] != "failure"),
            "{trace:?}"
        );
        match provider {
            "codex" => {
                let methods: Vec<_> = trace
                    .iter()
                    .filter_map(|row| row["data"]["method"].as_str())
                    .collect();
                assert_eq!(
                    methods
                        .iter()
                        .filter(|&&method| method == "model/list")
                        .count(),
                    2
                );
                assert!(
                    !methods
                        .iter()
                        .any(|method| method.starts_with("thread/") || method.starts_with("turn/"))
                );
            }
            "claude" => {
                let frames: Vec<_> = trace.iter().filter(|row| row["kind"] == "in").collect();
                assert_eq!(frames.len(), 1);
                assert_eq!(frames[0]["data"]["request"]["subtype"], "initialize");
                assert!(trace.iter().any(|row| {
                    row["data"]["args"]
                        .as_array()
                        .is_some_and(|args| args.contains(&json!("--no-session-persistence")))
                }));
            }
            "opencode" => {
                let requests: Vec<_> = trace.iter().filter(|row| row["kind"] == "http").collect();
                assert!(
                    requests
                        .iter()
                        .any(|row| row["data"]["path"] == "/api/model")
                );
                assert!(
                    requests
                        .iter()
                        .any(|row| row["data"]["path"] == "/api/model/default")
                );
                assert!(requests.iter().all(|row| row["data"]["method"] == "GET"));
            }
            _ => unreachable!(),
        }
    }
}
