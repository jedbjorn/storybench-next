use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use serde_json::{Value, json};
use storybench_core::{Result, directory, error, root_path, sha256, write_json};

use crate::agents::{PLUGINS, canonical_path_spelling, native_plugin};

#[path = "plugins/catalog.rs"]
mod catalog;
#[path = "plugins/client.rs"]
mod client;
#[path = "plugins/process.rs"]
mod process;
#[path = "plugins/production.rs"]
mod production;

pub(crate) use production::WHISPER_ARGS;
pub use production::prepare_production;

use catalog::{file_hash, read, replace_guide, source_version, stat, write_new};

const MARKET: &str = "storybench-native";
const LEGACY_MARKET: &str = "storybench-local";
const LEGACY_PLUGINS: [&str; 2] = ["video-pipeline", "presentation-pipeline"];
const CLIENTS: [&str; 3] = ["codex", "claude", "opencode"];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Status,
    Install,
    Remove,
    Refresh,
}

pub async fn host(op: &str, data: Value) -> Result<Value> {
    let clients = data["clients"].as_array().cloned().unwrap_or_default();
    let (action, providers) = match op {
        "plugin-setup" => setup_input(&data["data"])?,
        "refresh-plugins" => (
            Action::Refresh,
            clients
                .iter()
                .filter_map(|client| client["id"].as_str())
                .collect(),
        ),
        _ => return Err(error(400, "Unknown plugin operation.")),
    };
    let root = data["root"]
        .as_str()
        .map_or_else(|| root_path(None), PathBuf::from);
    let home = data["home"]
        .as_str()
        .map(PathBuf::from)
        .or_else(env::home_dir)
        .ok_or_else(|| error(400, "Could not locate the user home directory."))?;
    let mut ctx = Context::new(
        root,
        home,
        storybench_chat::agent_env(),
        PLUGINS.map(|name| native_plugin(name).ok()),
    );
    let result = run_setup(&mut ctx, &clients, action, &providers).await?;
    if action == Action::Refresh {
        Ok(refresh_warnings(&result))
    } else {
        Ok(result)
    }
}

fn setup_input(data: &Value) -> Result<(Action, Vec<&str>)> {
    fn invalid() -> anyhow::Error {
        error(400, "Invalid plugin setup request.")
    }
    let input = data.as_object().ok_or_else(invalid)?;
    if input
        .keys()
        .any(|key| !matches!(key.as_str(), "action" | "providers" | "download"))
        || input
            .get("download")
            .is_some_and(|value| !value.is_boolean())
    {
        return Err(invalid());
    }
    let action = match data["action"].as_str() {
        Some("status") => Action::Status,
        Some("install") => Action::Install,
        Some("remove") => Action::Remove,
        _ => return Err(invalid()),
    };
    let providers = match input.get("providers") {
        None => Vec::new(),
        Some(value) => {
            let array = value
                .as_array()
                .filter(|array| array.len() <= CLIENTS.len())
                .ok_or_else(invalid)?;
            array
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .filter(|id| CLIENTS.contains(id))
                        .ok_or_else(invalid)
                })
                .collect::<Result<_>>()?
        }
    };
    Ok((action, providers))
}

fn refresh_warnings(result: &Value) -> Value {
    if let Some(error) = result["error"].as_str() {
        return json!([error]);
    }
    json!(
        result["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|client| {
                Some(format!(
                    "{} — {}",
                    client["name"].as_str()?,
                    client["error"].as_str()?
                ))
            })
            .collect::<Vec<_>>()
    )
}

struct Context {
    root: PathBuf,
    home: PathBuf,
    env: HashMap<String, String>,
    base: PathBuf,
    packages: [Option<PathBuf>; 2],
    versions: [Option<String>; 2],
}

impl Context {
    fn new(
        root: PathBuf,
        home: PathBuf,
        mut env: HashMap<String, String>,
        packages: [Option<PathBuf>; 2],
    ) -> Self {
        env.insert("HOME".to_owned(), home.to_string_lossy().into_owned());
        let base = home.join(".local").join("share").join("storybench-next");
        Self {
            root,
            home,
            env,
            base,
            packages,
            versions: Default::default(),
        }
    }

    fn package(&self, name: &str) -> Option<&Path> {
        PLUGINS
            .iter()
            .position(|candidate| *candidate == name)
            .and_then(|index| self.packages[index].as_deref())
    }

    fn version(&self, name: &str) -> Option<&str> {
        PLUGINS
            .iter()
            .position(|candidate| *candidate == name)
            .and_then(|index| self.versions[index].as_deref())
    }

    fn read_versions(&mut self) -> Result<()> {
        self.versions = Default::default();
        for (index, name) in PLUGINS.iter().copied().enumerate() {
            let package = self.package(name).ok_or_else(|| {
                error(400, format!("Incomplete bundled Storybench plugin: {name}"))
            })?;
            self.versions[index] = Some(source_version(package, name)?);
        }
        Ok(())
    }

    fn setup_location(&self, create: bool) -> Result<()> {
        let mut path = self.home.clone();
        for part in [".local", "share", "storybench-next"] {
            path = if create {
                directory(&path, part)?
            } else {
                path.join(part)
            };
            check(stat(&path)?.is_none_or(|info| info.is_dir()), || {
                format!(
                    "Preserving an unexpected plugin setup directory at {}",
                    path.display()
                )
            })?;
        }
        Ok(())
    }
}

struct Change;
static BUSY: AtomicBool = AtomicBool::new(false);

impl Change {
    fn enter() -> Result<Self> {
        if BUSY.swap(true, Ordering::AcqRel) {
            return Err(error(409, "Plugin setup is already in progress."));
        }
        Ok(Self)
    }
}

impl Drop for Change {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

async fn run_setup(
    ctx: &mut Context,
    clients: &[Value],
    action: Action,
    providers: &[&str],
) -> Result<Value> {
    let changing = action != Action::Status;
    let _change = if changing {
        check(!providers.is_empty(), || {
            "Select at least one client.".to_owned()
        })?;
        Some(Change::enter()?)
    } else {
        None
    };
    let package_error = ctx.read_versions().err();
    let create = action == Action::Install
        && package_error.is_none()
        && clients
            .iter()
            .any(|client| available(client) && selected(client, providers));
    let location_error = ctx.setup_location(create).err();
    let mut results = Vec::new();
    for client in clients {
        let mut row = json!({
            "id": client["id"], "name": client["name"], "available": available(client),
            "installed": false, "versions": "", "updateAvailable": false, "managed": false,
            "detail": "CLI not detected."
        });
        if available(client) && location_error.is_none() {
            if changing
                && (package_error.is_none() || action == Action::Remove)
                && selected(client, providers)
                && let Err(cause) = apply(ctx, client, action).await
            {
                row["error"] = json!(cause.to_string());
            }
            if action != Action::Refresh {
                match apply(ctx, client, Action::Status).await {
                    Ok(value) => row
                        .as_object_mut()
                        .expect("provider status")
                        .extend(value.as_object().expect("provider status").clone()),
                    Err(cause) => {
                        if row["error"].is_null() {
                            row["error"] = json!(cause.to_string());
                        }
                        row["detail"] = json!("Could not inspect plugins.");
                    }
                }
            }
        }
        results.push(row);
    }
    let ready = ctx.versions.iter().all(Option::is_some);
    let source = if ready {
        ctx.package(PLUGINS[0]).and_then(Path::parent)
    } else {
        None
    };
    let mut result = json!({"ready": ready, "source": source, "providers": results});
    if let Some(cause) = location_error.or(package_error) {
        result["error"] = json!(cause.to_string());
    }
    Ok(result)
}

fn available(client: &Value) -> bool {
    client["executable"]
        .as_str()
        .is_some_and(|path| !path.is_empty())
}

fn selected(client: &Value, providers: &[&str]) -> bool {
    client["id"]
        .as_str()
        .is_some_and(|id| providers.contains(&id))
}

async fn apply(ctx: &Context, provider: &Value, action: Action) -> Result<Value> {
    if provider["id"] == "opencode" {
        return opencode(ctx, action, &canonical_path_spelling(&ctx.root));
    }
    client::native(ctx, provider, action).await
}

pub(super) fn check(condition: bool, message: impl FnOnce() -> String) -> Result<()> {
    if !condition {
        return Err(error(400, message()));
    }
    Ok(())
}

pub(super) fn version_label(index: usize, version: &str) -> String {
    format!("{} {version}", if index == 0 { "Video" } else { "Slides" })
}

pub(super) struct Record {
    file: PathBuf,
    state: Value,
}

impl Record {
    fn load(ctx: &Context, id: &str, scope: &str) -> Result<Self> {
        let file = ctx.base.join(format!("{id}-{}.json", sha256(scope)));
        let mut state = read(&file)?;
        if state.is_null() || state == false || state == "" || state == 0 {
            state = json!({"owned": {}});
        }
        check(state["owned"].is_object(), || {
            format!(
                "Preserving an invalid plugin installation record at {}",
                file.display()
            )
        })?;
        Ok(Self { file, state })
    }

    fn save(&self) -> Result<()> {
        write_json(&self.file, &self.state)
    }

    fn owned(&self, name: &str) -> &Value {
        &self.state["owned"][name]
    }

    fn set(&mut self, name: &str, value: Value) -> Result<()> {
        self.state["owned"][name] = value;
        self.save()
    }

    fn remove(&mut self, name: &str) -> Result<()> {
        self.state["owned"]
            .as_object_mut()
            .expect("validated ownership record")
            .shift_remove(name);
        self.save()
    }
}

fn opencode(ctx: &Context, action: Action, scope: &str) -> Result<Value> {
    let mut record = Record::load(ctx, "opencode", scope)?;
    let mut versions = Vec::new();
    let mut update_available = false;
    let mut custom = false;
    for (index, name) in PLUGINS.iter().copied().enumerate() {
        let mut target = ctx.root.clone();
        for part in [".opencode", "skills", name] {
            target = if action == Action::Install {
                directory(&target, part)?
            } else {
                target.join(part)
            };
            check(stat(&target)?.is_none_or(|info| info.is_dir()), || {
                format!(
                    "Preserving an unexpected skill directory at {}",
                    target.display()
                )
            })?;
        }
        let file = target.join("SKILL.md");
        let source = ctx
            .package(name)
            .ok_or_else(|| error(400, format!("Incomplete bundled Storybench plugin: {name}")))?
            .join("SKILL.md");
        let saved = record.owned(name).as_str().filter(|hash| !hash.is_empty());
        let bundled = file_hash(&source)?;
        let current = file_hash(&file)?;
        if let Some(saved) = saved
            && current.as_deref() == Some(saved)
            && bundled.as_deref() != Some(saved)
        {
            update_available = true;
            if matches!(action, Action::Install | Action::Refresh) {
                let bytes = fs::read(&source)?;
                replace_guide(&file, &bytes)?;
                record.set(name, json!(sha256(&bytes)))?;
            }
        }
        if action == Action::Install && stat(&file)?.is_none() {
            write_new(&file, &fs::read(&source)?)?;
            record.set(name, json!(file_hash(&file)?))?;
        }
        if action == Action::Remove
            && record
                .owned(name)
                .as_str()
                .is_some_and(|hash| !hash.is_empty())
        {
            if current.as_deref() == record.owned(name).as_str() {
                fs::remove_file(&file)?;
            }
            record.remove(name)?;
        }
        if stat(&file)?.is_some() {
            let expected = record
                .owned(name)
                .as_str()
                .filter(|hash| !hash.is_empty())
                .or(bundled.as_deref());
            if let Some(hash) = file_hash(&file)?.filter(|hash| Some(hash.as_str()) == expected) {
                versions.push(version_label(index, &hash[..10]));
            } else {
                custom = true;
            }
        }
    }
    let installed = versions.len() == PLUGINS.len();
    let detail = if custom {
        "Existing custom skills were preserved."
    } else if installed {
        "Both skills are available in this library."
    } else {
        "Library skills are not both installed."
    };
    Ok(json!({
        "installed": installed, "versions": versions.join(" · "), "updateAvailable": update_available,
        "managed": PLUGINS.iter().any(|name| record.owned(name).as_str().is_some_and(|hash| !hash.is_empty())),
        "detail": detail
    }))
}

#[cfg(test)]
#[path = "plugins/tests.rs"]
mod tests;

#[test]
fn opencode_recognizes_original_windows_records_for_refresh_and_removal() -> Result<()> {
    for (canonical, digest) in [
        (
            r"\\?\C:\Users\Søren\Library",
            "f03c6711f84587713fb8f73c453ded02d63eeb74ea381b2328ad20bc744e2f29",
        ),
        (
            r"\\?\UNC\studio\share\Library",
            "c9163630f0995158c1032d5d5a9f5a1df958f81f6a5d13f4b86413b11a805bcb",
        ),
    ] {
        // Keep the Windows identity independent of the host's temporary filesystem.
        let scope = crate::agents::windows_path_spelling(canonical);
        let temp = tempfile::tempdir()?;
        let packages = PLUGINS.map(|name| Some(temp.path().join("plugins").join(name)));
        let ctx = Context::new(
            temp.path().join("library"),
            temp.path().join("home"),
            HashMap::new(),
            packages,
        );
        fs::create_dir_all(&ctx.base)?;
        let record = ctx.base.join(format!("opencode-{digest}.json"));
        let guide = ctx.root.join(".opencode/skills/storybench-video/SKILL.md");
        fs::create_dir_all(guide.parent().unwrap())?;
        fs::write(&guide, "previous")?;
        write_json(
            &record,
            &json!({"owned": {"storybench-video": sha256("previous")}}),
        )?;
        for package in ctx.packages.iter().flatten() {
            fs::create_dir_all(package)?;
            fs::write(package.join("SKILL.md"), "updated")?;
        }
        let status = opencode(&ctx, Action::Status, &scope)?;
        assert_eq!(status["managed"], true);
        assert_eq!(status["updateAvailable"], true);
        opencode(&ctx, Action::Refresh, &scope)?;
        assert_eq!(fs::read_to_string(&guide)?, "updated");
        assert_eq!(read(&record)?["owned"][PLUGINS[0]], sha256("updated"));
        opencode(&ctx, Action::Remove, &scope)?;
        assert!(!guide.exists());
        assert_eq!(read(&record)?["owned"], json!({}));
        assert_eq!(fs::read_dir(&ctx.base)?.count(), 1);
    }
    Ok(())
}
