use super::*;

use serde_json::json;
use tempfile::TempDir;

static MUTATION_TEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Fixture {
    _temp: TempDir,
    ctx: Context,
    #[cfg(unix)]
    profile: PathBuf,
    clients: Vec<Value>,
}

impl Fixture {
    fn new(id: &str) -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix("storybench plugin's α ")
            .tempdir()?;
        let root = temp.path().join("library");
        let home = temp.path().join("account");
        let profile = home.join("profile");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&profile)?;
        let executable = temp.path().join("fixture-cli");
        let packages = PLUGINS.map(|name| Some(temp.path().join("bundled").join(name)));
        for source in packages.iter().flatten() {
            for file in [
                "SKILL.md",
                "skills/setup/SKILL.md",
                "delegation.md",
                "LICENSE",
                "NOTICE",
                ".mcp.json",
            ] {
                put(&source.join(file), file)?;
            }
        }
        let env = HashMap::from([
            ("PATH".to_owned(), env::var("PATH")?),
            (
                "CODEX_HOME".to_owned(),
                profile.to_string_lossy().into_owned(),
            ),
            (
                "CLAUDE_CONFIG_DIR".to_owned(),
                profile.to_string_lossy().into_owned(),
            ),
            ("FIXTURE_CLIENT".to_owned(), id.to_owned()),
            (
                "FIXTURE_PROFILE".to_owned(),
                profile.to_string_lossy().into_owned(),
            ),
        ]);
        let ctx = Context::new(root, home, env, packages);
        let clients = vec![json!({"id": id, "name": id, "executable": executable})];
        Ok(Self {
            _temp: temp,
            ctx,
            #[cfg(unix)]
            profile,
            clients,
        })
    }

    async fn run(&mut self, action: Action) -> Result<Value> {
        let providers = [self.clients[0]["id"].as_str().unwrap()];
        run_setup(&mut self.ctx, &self.clients, action, &providers).await
    }

    fn guide(&self, name: &str) -> PathBuf {
        self.ctx
            .root
            .join(".opencode/skills")
            .join(name)
            .join("SKILL.md")
    }
}

fn put(path: &Path, text: &str) -> Result<()> {
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, text)?;
    Ok(())
}

#[test]
fn plugin_input_matches_the_existing_public_actions() {
    assert!(
        setup_input(&json!({"action": "install", "providers": ["opencode"], "download": true}))
            .is_ok()
    );
    for input in [
        json!({"action": "refresh"}),
        json!({"action": "install", "providers": ["unknown"]}),
        json!({"action": "install", "providers": null}),
        json!({"action": "install", "download": null}),
        json!({"action": "install", "command": "execute"}),
    ] {
        assert!(setup_input(&input).is_err());
    }
}

#[tokio::test]
async fn opencode_upgrades_repairs_and_preserves_owned_and_independent_guides() -> Result<()> {
    let _guard = MUTATION_TEST.lock().await;
    let mut fixture = Fixture::new("opencode")?;
    let [video, slides] = PLUGINS.map(|name| fixture.guide(name));
    let before = fixture.run(Action::Status).await?;
    assert_eq!(before["ready"], true);
    assert_eq!(before["providers"][0]["installed"], false);
    assert!(!fixture.ctx.base.exists());
    fs::create_dir_all(&fixture.ctx.base)?;
    put(&video, "earlier guide")?;
    let scope = fixture.ctx.root.to_string_lossy();
    let record = Record::load(&fixture.ctx, "opencode", &scope)?;
    write_json(
        &record.file,
        &json!({"owned": {PLUGINS[0]: sha256("earlier guide")}}),
    )?;

    assert_eq!(
        fixture.run(Action::Status).await?["providers"][0]["updateAvailable"],
        true
    );
    let installed = fixture.run(Action::Install).await?;
    assert_eq!(installed["providers"][0]["installed"], true);
    assert_eq!(fs::read_to_string(&video)?, "SKILL.md");
    fs::remove_file(&video)?;
    put(&slides, "custom")?;
    put(
        &fixture.ctx.package(PLUGINS[0]).unwrap().join("SKILL.md"),
        "new bundled guide",
    )?;

    assert_eq!(
        refresh_warnings(&fixture.run(Action::Refresh).await?),
        json!([])
    );
    assert!(!video.exists());
    assert_eq!(
        fixture.run(Action::Install).await?["providers"][0]["installed"],
        false
    );
    assert_eq!(fs::read_to_string(&video)?, "new bundled guide");
    let removed = fixture.run(Action::Remove).await?;
    assert_eq!(removed["providers"][0]["managed"], false);
    assert!(!video.exists());
    assert_eq!(fs::read_to_string(&slides)?, "custom");
    Ok(())
}

#[cfg(unix)]
mod unix {
    use super::*;
    use crate::plugins::catalog::{inventory, source_version};
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn executable(file: &Path, content: &str) -> Result<()> {
        put(file, content)?;
        fs::set_permissions(file, fs::Permissions::from_mode(0o700))?;
        Ok(())
    }

    const CLI_FIXTURE: &str = r#"#!/usr/bin/env python3
from pathlib import Path
import json
import os
import shutil
import sys

profile = Path(os.environ["FIXTURE_PROFILE"])
state = profile / "fixture.json"
data = json.loads(state.read_text()) if state.exists() else {"markets": {}, "plugins": {}}
markets, plugins = data["markets"], data["plugins"]
client = os.environ["FIXTURE_CLIENT"]
args = sys.argv[1:]
assert args.pop(0) == "plugin"
op = args.pop(0)
if op == "marketplace":
    action = args.pop(0)
    if action == "list":
        rows = list(markets.values())
        print(json.dumps({"marketplaces": rows} if client == "codex" else rows))
    elif action == "add":
        origin = Path(args[0])
        name = "storybench-native"
        assert origin.is_dir()
        markets[name] = {"name": name, "root" if client == "codex" else "path": str(origin)}
    elif action == "remove":
        markets.pop(args[0])
elif op == "list":
    rows = list(plugins.values())
    if client == "codex":
        assert args[0] == "--marketplace"
        rows = [row for row in rows if row["pluginId"].endswith("@" + args[1])]
    print(json.dumps({"installed": rows} if client == "codex" else rows))
elif op in ("add", "install", "update"):
    key = args[0]
    if os.environ.get("FAIL_PLUGIN") == key:
        sys.exit(1)
    name, market = key.split("@", 1)
    origin = markets[market]
    package = Path(origin.get("root") or origin["path"]) / name
    version = json.loads((package / ".claude-plugin/plugin.json").read_text())["version"]
    target = profile / "plugins/cache" / market / name / version
    shutil.copytree(package, target, dirs_exist_ok=True)
    plugins[key] = {"id": key, "pluginId": key, "enabled": True, "scope": "user", "version": version}
elif op in ("remove", "uninstall"):
    plugins.pop(args[0])
else:
    raise ValueError(op)
state.write_text(json.dumps(data))
"#;

    fn populate_legacy(fixture: &Fixture, id: &str) -> Result<Value> {
        let catalog = fixture.ctx.base.join("marketplace").join(id);
        put(&catalog.join("legacy.json"), "legacy catalog")?;
        let mut marker = catalog.as_os_str().to_owned();
        marker.push(".sha256");
        put(
            Path::new(&marker),
            &sha256(serde_json::to_vec(&inventory(&catalog)?)?),
        )?;
        let version = "1.0.0-sb.012345abcdef";
        let mut legacy = Record::load(&fixture.ctx, id, &fixture.profile.to_string_lossy())?;
        legacy.state["market"] = json!(true);
        let mut plugins = json!({});
        for name in LEGACY_PLUGINS {
            let folder = fixture
                .profile
                .join("plugins/cache")
                .join(LEGACY_MARKET)
                .join(name)
                .join(version);
            put(&folder.join("SKILL.md"), "legacy guide")?;
            legacy.set(
                name,
                json!({"version": version, "files": inventory(&folder)?}),
            )?;
            if name == LEGACY_PLUGINS[1] {
                put(&folder.join("SKILL.md"), "customized legacy guide")?;
            }
            let key = format!("{name}@{LEGACY_MARKET}");
            plugins[&key] = json!({"id": key, "pluginId": key, "enabled": true, "scope": "user", "version": version});
        }
        plugins["personal@personal"] = json!({"id": "personal@personal", "pluginId": "personal@personal", "enabled": true, "scope": "user", "version": version});
        Ok(json!({
            "markets": {LEGACY_MARKET: {"name": LEGACY_MARKET, "path": catalog}},
            "plugins": plugins
        }))
    }

    #[tokio::test]
    async fn native_migration_repair_refresh_and_removal_match_cli_ownership() -> Result<()> {
        let _guard = MUTATION_TEST.lock().await;
        for id in ["codex", "claude"] {
            let mut fixture = Fixture::new(id)?;
            executable(
                Path::new(fixture.clients[0]["executable"].as_str().unwrap()),
                CLI_FIXTURE,
            )?;
            let state_path = fixture.profile.join("fixture.json");
            write_json(&state_path, &populate_legacy(&fixture, id)?)?;
            let [video, slides] = PLUGINS.map(|name| format!("{name}@{MARKET}"));
            let [old_video, old_slides] =
                LEGACY_PLUGINS.map(|name| format!("{name}@{LEGACY_MARKET}"));
            fixture
                .ctx
                .env
                .insert("FAIL_PLUGIN".to_owned(), slides.clone());
            assert!(fixture.run(Action::Install).await?["providers"][0]["error"].is_string());
            let state = read(&state_path)?;
            assert_eq!(state["plugins"][&old_video]["enabled"], true);
            assert_eq!(state["plugins"][&old_slides]["enabled"], true);
            fixture.ctx.env.remove("FAIL_PLUGIN");

            let status = fixture.run(Action::Install).await?["providers"][0].clone();
            assert_eq!(status["installed"], true, "{status}");
            assert_eq!(status["managed"], true, "{status}");
            let state = read(&state_path)?;
            assert!(state["plugins"][old_video].is_null());
            assert_eq!(state["plugins"][&old_slides]["enabled"], true);
            assert_eq!(state["plugins"]["personal@personal"]["enabled"], true);
            let video_version = state["plugins"][&video]["version"].as_str().unwrap();
            let cache = fixture
                .profile
                .join("plugins/cache")
                .join(MARKET)
                .join(PLUGINS[0])
                .join(video_version);
            assert!(cache.join("resources/steps/setup/SKILL.md").is_file());
            assert!(!cache.join(".mcp.json").exists());
            fs::remove_file(cache.join("resources/steps/setup/SKILL.md"))?;
            assert_eq!(
                fixture.run(Action::Status).await?["providers"][0]["installed"],
                false
            );
            assert_eq!(
                fixture.run(Action::Install).await?["providers"][0]["installed"],
                true
            );

            let mut disabled = read(&state_path)?;
            let slides_version = disabled["plugins"][&slides]["version"].clone();
            disabled["plugins"][&slides]["enabled"] = json!(false);
            write_json(&state_path, &disabled)?;
            for name in PLUGINS {
                put(
                    &fixture.ctx.package(name).unwrap().join("SKILL.md"),
                    "updated bundled guide",
                )?;
            }
            assert_eq!(
                refresh_warnings(&fixture.run(Action::Refresh).await?),
                json!([])
            );
            let refreshed = read(&state_path)?;
            let version = refreshed["plugins"][&video]["version"].as_str().unwrap();
            assert_ne!(version, video_version);
            assert_eq!(refreshed["plugins"][&slides]["version"], slides_version);
            assert_eq!(refreshed["plugins"][&slides]["enabled"], false);
            let guide = fixture
                .profile
                .join("plugins/cache")
                .join(MARKET)
                .join(PLUGINS[0])
                .join(version)
                .join("skills")
                .join(PLUGINS[0])
                .join("SKILL.md");
            put(&guide, "locally edited")?;
            assert!(fixture.run(Action::Remove).await?["providers"][0]["error"].is_string());
            assert_eq!(fs::read_to_string(&guide)?, "locally edited");
            put(&guide, "updated bundled guide")?;
            let removed = fixture.run(Action::Remove).await?;
            assert_eq!(removed["providers"][0]["managed"], false, "{removed}");
            let state = read(&state_path)?;
            assert_eq!(state["plugins"][old_slides]["enabled"], true);
            assert_eq!(state["plugins"]["personal@personal"]["enabled"], true);
        }
        Ok(())
    }

    #[test]
    fn catalog_version_ignores_extra_source_files_and_rejects_resource_links() -> Result<()> {
        let fixture = Fixture::new("codex")?;
        let source = fixture.ctx.package(PLUGINS[0]).unwrap();
        let before = source_version(source, PLUGINS[0])?;
        put(
            &source.join(".mcp.json"),
            "this belongs to an external installation",
        )?;
        assert_eq!(source_version(source, PLUGINS[0])?, before);
        symlink(source.join("LICENSE"), source.join("skills/linked"))?;
        assert!(source_version(source, PLUGINS[0]).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn production_checks_use_cpu_whisper_and_disposable_working_directories() -> Result<()> {
        let fixture = Fixture::new("opencode")?;
        let tools = fixture.ctx.package(PLUGINS[0]).unwrap().parent().unwrap();
        fs::create_dir_all(fixture.ctx.home.join("bin"))?;
        let bin = fixture.ctx.home.join("bin");
        let log = fixture.ctx.home.join("calls");
        let script = r#"#!/bin/sh
[ "$UV_NO_PROJECT" = 1 ] && [ "$PWD" != "$PATH" ] || exit 1
echo "$PWD $0 $*" >> "$CALLS"
if [ "$FAIL" = "1" ]; then echo "FAILED fixture"; exit 1; fi
"#;
        for name in ["python3", "uv"] {
            executable(&bin.join(name), script)?;
        }
        let mut env = HashMap::from([
            ("PATH".to_owned(), bin.to_string_lossy().into_owned()),
            ("CALLS".to_owned(), log.to_string_lossy().into_owned()),
        ]);
        assert!(
            prepare_production(Some(tools), env.clone(), |_| {})
                .await
                .unwrap_err()
                .to_string()
                .contains("transcribe.py")
        );
        put(&tools.join(PLUGINS[0]).join("tools/transcribe.py"), "")?;
        let mut progress = Vec::new();
        prepare_production(Some(tools), env.clone(), |line| {
            progress.push(line.to_owned())
        })
        .await?;
        assert_eq!(progress.len(), 4);
        let calls = fs::read_to_string(log)?;
        assert!(calls.contains("deck.py check --deep"));
        assert!(calls.contains("uv run --python 3.12 --with faster-whisper python -c"));
        assert!(
            calls.contains(r#"WhisperModel("large-v3-turbo", device="cpu", compute_type="int8""#)
        );
        assert!(calls.contains("channel.py check --deep"));
        let work = calls.split_once(" ").unwrap().0;
        assert!(!Path::new(work).exists());
        env.insert("FAIL".to_owned(), "1".to_owned());
        let failure = prepare_production(Some(tools), env, |_| {})
            .await
            .unwrap_err()
            .to_string();
        assert!(failure.contains("Video tools failed. FAILED fixture"));
        Ok(())
    }
}
