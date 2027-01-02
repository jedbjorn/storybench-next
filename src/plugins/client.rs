use std::{
    ffi::{OsStr, OsString},
    fs,
    path::{Component, Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

use regex::Regex;
use serde_json::{Value, json};
use storybench_core::{Result, directory, error};

use super::{
    Action, Context, LEGACY_MARKET, LEGACY_PLUGINS, MARKET, Record,
    catalog::{catalog_intact, copy_tree, ensure_catalog, inventory, stat},
    check,
    process::execute,
    version_label,
};
use crate::agents::PLUGINS;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Health {
    Changed,
    Missing,
    Intact,
}

struct Row {
    key: String,
    enabled: bool,
    scope: Option<String>,
    version: Value,
}

struct Cli<'a> {
    ctx: &'a Context,
    id: &'a str,
    name: &'a str,
    executable: &'a OsStr,
}

impl Cli<'_> {
    fn codex(&self) -> bool {
        self.id == "codex"
    }

    async fn run(&self, args: &[&str]) -> Result<Vec<u8>> {
        let argv = std::iter::once("plugin")
            .chain(args.iter().copied())
            .map(OsString::from)
            .collect::<Vec<_>>();
        let output = execute(
            self.executable,
            &argv,
            &self.ctx.home,
            &self.ctx.env,
            Duration::from_secs(20),
            4 * 1024 * 1024,
        )
        .await;
        match output {
            Ok(output) if output.status.success() => Ok(output.stdout),
            _ => {
                let operation = if args.first() == Some(&"marketplace") {
                    2
                } else {
                    1
                };
                Err(error(
                    400,
                    format!(
                        "Could not run {} plugin {}. Check the CLI in Terminal.",
                        self.id,
                        args.iter()
                            .take(operation)
                            .copied()
                            .collect::<Vec<_>>()
                            .join(" ")
                    ),
                ))
            }
        }
    }

    fn status_error(&self) -> anyhow::Error {
        error(
            400,
            format!(
                "Could not read {} plugin status. Check the installed CLI version.",
                self.name
            ),
        )
    }

    async fn json(&self, args: &[&str]) -> Result<Value> {
        let mut args = args.to_vec();
        args.push("--json");
        let output = self.run(&args).await?;
        serde_json::from_slice(&output).map_err(|_| self.status_error())
    }

    async fn marketplaces(&self) -> Result<Vec<Value>> {
        let mut data = self.json(&["marketplace", "list"]).await?;
        if self.codex() {
            data = data["marketplaces"].take();
        }
        data.as_array_mut()
            .map(std::mem::take)
            .ok_or_else(|| self.status_error())
    }

    async fn list(&self, market: &str) -> Result<Vec<Row>> {
        // Unfiltered Codex lists can contact its online catalog.
        let mut data = if self.codex() {
            self.json(&["list", "--marketplace", market]).await?["installed"].take()
        } else {
            self.json(&["list"]).await?
        };
        let rows = data.as_array_mut().ok_or_else(|| self.status_error())?;
        let key = if self.codex() { "pluginId" } else { "id" };
        Ok(rows
            .iter_mut()
            .filter_map(|row| {
                Some(Row {
                    key: row[key].as_str()?.to_owned(),
                    enabled: row["enabled"] == true,
                    scope: row["scope"].as_str().map(str::to_owned),
                    version: row["version"].take(),
                })
            })
            .collect())
    }

    fn user(&self, row: &Row) -> bool {
        self.codex() || row.scope.as_deref() == Some("user")
    }

    async fn add_plugin(&self, key: &str, existing: bool) -> Result<()> {
        if self.codex() {
            self.run(&["add", key]).await?;
        } else {
            let action = if existing { "update" } else { "install" };
            self.run(&[action, key, "--scope", "user"]).await?;
        }
        Ok(())
    }

    async fn remove_plugin(&self, key: &str) -> Result<()> {
        if self.codex() {
            self.run(&["remove", key]).await?;
        } else {
            self.run(&["uninstall", key, "--scope", "user", "--keep-data"])
                .await?;
        }
        Ok(())
    }

    async fn remove_market(&self, market: &str) -> Result<()> {
        let mut args = vec!["marketplace", "remove", market];
        if !self.codex() {
            args.extend(["--scope", "user"]);
        }
        self.run(&args).await?;
        Ok(())
    }
}

fn key(name: &str, market: &str) -> String {
    format!("{name}@{market}")
}

fn installed<'a>(rows: &'a [Row], name: &str, market: &str) -> Option<&'a Row> {
    let key = key(name, market);
    rows.iter().find(|row| row.key == key)
}

fn normalize_path(path: &Path) -> Result<PathBuf> {
    let mut resolved = PathBuf::new();
    for component in std::path::absolute(path)?.components() {
        match component {
            Component::ParentDir if resolved.file_name().is_some() => {
                resolved.pop();
            }
            Component::ParentDir | Component::CurDir => {}
            _ => resolved.push(component.as_os_str()),
        }
    }
    Ok(resolved)
}

fn registered_catalog(entry: &Value, catalog: &Path) -> bool {
    let root = entry["root"].as_str().filter(|root| !root.is_empty());
    let Some(location) = root.or_else(|| entry["path"].as_str()) else {
        return false;
    };
    let (Ok(location), Ok(catalog)) =
        (normalize_path(Path::new(location)), normalize_path(catalog))
    else {
        return false;
    };
    if cfg!(windows) {
        location.to_string_lossy().to_lowercase() == catalog.to_string_lossy().to_lowercase()
    } else {
        location == catalog
    }
}

fn cached_path(
    profile: &Path,
    market: &str,
    name: &str,
    version: &str,
    restore: bool,
) -> Result<PathBuf> {
    static VERSION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-9]+\.[0-9]+\.[0-9]+-sb\.[a-f0-9]{12}$").unwrap());
    check(VERSION.is_match(version), || {
        "Unknown managed plugin version.".to_owned()
    })?;
    if restore {
        fs::create_dir_all(profile)?;
    }
    let mut target = profile.to_owned();
    for part in ["plugins", "cache", market, name] {
        target = if restore {
            directory(&target, part)?
        } else {
            target.join(part)
        };
        check(stat(&target)?.is_none_or(|info| info.is_dir()), || {
            format!("Preserving an unexpected plugin path: {}", target.display())
        })?;
    }
    target.push(version);
    check(stat(&target)?.is_none_or(|info| info.is_dir()), || {
        format!("Preserving an unexpected plugin path: {}", target.display())
    })?;
    Ok(target)
}

fn cache_status(
    profile: &Path,
    market: &str,
    name: &str,
    saved: &Value,
    row: Option<&Row>,
) -> Result<Health> {
    if row.is_some_and(|row| row.version != saved["version"]) {
        return Ok(Health::Changed);
    }
    let target = cached_path(
        profile,
        market,
        name,
        saved["version"].as_str().unwrap_or_default(),
        false,
    )?;
    let files = if stat(&target)?.is_some() {
        inventory(&target)?
    } else {
        Default::default()
    };
    let expected = saved["files"]
        .as_object()
        .ok_or_else(|| error(400, "Invalid managed plugin inventory."))?;
    if files
        .iter()
        .any(|(path, hash)| expected.get(path) != Some(hash))
    {
        return Ok(Health::Changed);
    }
    Ok(if files.len() == expected.len() {
        Health::Intact
    } else {
        Health::Missing
    })
}

async fn retire_legacy(
    cli: &Cli<'_>,
    scope: &str,
    profile: &Path,
    entry: Option<&Value>,
) -> Result<()> {
    let catalog = cli.ctx.base.join("marketplace").join(cli.id);
    if !entry.is_some_and(|entry| registered_catalog(entry, &catalog)) {
        return Ok(());
    }
    let Ok(mut legacy) = Record::load(cli.ctx, cli.id, scope) else {
        return Ok(());
    };
    if legacy.state["market"] != true || !catalog_intact(&catalog).unwrap_or(false) {
        return Ok(());
    }
    let rows = cli.list(LEGACY_MARKET).await?;
    for name in LEGACY_PLUGINS {
        let saved = legacy.owned(name);
        let row = installed(&rows, name, LEGACY_MARKET);
        if !saved.is_null()
            && row.is_some_and(|row| row.enabled && cli.user(row))
            && cache_status(profile, LEGACY_MARKET, name, saved, row).ok() == Some(Health::Intact)
        {
            cli.remove_plugin(&key(name, LEGACY_MARKET)).await?;
            legacy.remove(name)?;
        }
    }
    if legacy.state["owned"]
        .as_object()
        .is_some_and(|owned| !owned.is_empty())
        || has_market_plugins(&cli.list(LEGACY_MARKET).await?, LEGACY_MARKET)
    {
        return Ok(());
    }
    cli.remove_market(LEGACY_MARKET).await?;
    legacy.state["market"] = json!(false);
    legacy.save()
}

fn has_market_plugins(rows: &[Row], market: &str) -> bool {
    let suffix = format!("@{market}");
    rows.iter().any(|row| row.key.ends_with(&suffix))
}

pub(super) async fn native(ctx: &Context, provider: &Value, action: Action) -> Result<Value> {
    let cli = Cli {
        ctx,
        id: provider["id"].as_str().unwrap_or_default(),
        name: provider["name"].as_str().unwrap_or_default(),
        executable: OsStr::new(provider["executable"].as_str().unwrap_or_default()),
    };
    let catalog = ctx
        .base
        .join("marketplace")
        .join(format!("{}-native", cli.id));
    let (variable, fallback) = if cli.codex() {
        ("CODEX_HOME", ".codex")
    } else {
        ("CLAUDE_CONFIG_DIR", ".claude")
    };
    let scope = ctx
        .env
        .get(variable)
        .filter(|path| !path.is_empty())
        .cloned()
        .unwrap_or_else(|| ctx.home.join(fallback).to_string_lossy().into_owned());
    let profile = normalize_path(&ctx.home.join(&scope))?;
    let mut record = Record::load(ctx, &format!("{}-native", cli.id), &scope)?;
    let managed = record.state["market"] == true;
    let refresh = action == Action::Refresh;
    let stale = |name| {
        !record.owned(name).is_null() && record.owned(name)["version"].as_str() != ctx.version(name)
    };
    if refresh && (!managed || !PLUGINS.into_iter().any(stale)) {
        return Ok(Value::Null);
    }

    let markets = cli.marketplaces().await?;
    let entry = markets.iter().find(|row| row["name"] == MARKET);
    if refresh && entry.is_none() {
        return Ok(Value::Null);
    }
    let legacy = markets.iter().find(|row| row["name"] == LEGACY_MARKET);
    let rows = if entry.is_some() {
        cli.list(MARKET).await?
    } else {
        Vec::new()
    };
    let ours = |name| installed(&rows, name, MARKET);
    let mut health = [None; PLUGINS.len()];
    for (index, name) in PLUGINS.into_iter().enumerate() {
        if !record.owned(name).is_null() {
            health[index] = Some(cache_status(
                &profile,
                MARKET,
                name,
                record.owned(name),
                ours(name),
            )?);
        }
    }

    if action == Action::Status {
        let enabled = PLUGINS
            .into_iter()
            .all(|name| ours(name).is_some_and(|row| row.enabled));
        let changed = health.contains(&Some(Health::Changed));
        let missing = health.contains(&Some(Health::Missing));
        let versions = PLUGINS
            .into_iter()
            .enumerate()
            .filter_map(|(index, name)| {
                let version = ours(name)?
                    .version
                    .as_str()
                    .filter(|version| !version.is_empty())?;
                Some(version_label(index, version))
            })
            .collect::<Vec<_>>()
            .join(" · ");
        let detail = if changed {
            "Plugin files changed. Local edits will be preserved."
        } else if missing {
            "Reinstall to restore missing managed files."
        } else if enabled && legacy.is_some() {
            "Both Storybench plugins are enabled. Older plugins were preserved."
        } else if enabled {
            "Both Storybench plugins are enabled."
        } else {
            "Storybench video and slide plugins are available to install."
        };
        return Ok(json!({
            "installed": enabled && !changed && !missing, "versions": versions,
            "updateAvailable": PLUGINS.into_iter().any(|name| ctx.version(name).is_some() && ours(name).is_some() && stale(name)),
            "managed": managed, "detail": detail
        }));
    }
    if action == Action::Remove && !managed {
        return Ok(Value::Null);
    }
    // Claude may keep a cache record after the user-scope declaration is removed.
    let cached = !cli.codex() && record.state["market"] == false && action == Action::Install;
    if let Some(entry) = entry {
        check(
            (managed || cached) && registered_catalog(entry, &catalog),
            || format!("Preserving an existing marketplace named {MARKET}."),
        )?;
    }
    if action == Action::Install || refresh {
        let targets = PLUGINS
            .into_iter()
            .enumerate()
            .filter(|(index, name)| {
                !refresh
                    || (stale(name)
                        && ours(name).is_some_and(|row| row.enabled && cli.user(row))
                        && health[*index] == Some(Health::Intact))
            })
            .collect::<Vec<_>>();
        if targets.is_empty() {
            return Ok(Value::Null);
        }
        ensure_catalog(ctx, &catalog)?;
        if entry.is_none() || cached {
            cli.run(&["marketplace", "add", &catalog.to_string_lossy()])
                .await?;
            record.state["market"] = json!(true);
            record.save()?;
        }
        for (index, name) in targets {
            let saved = record.owned(name);
            let existing = ours(name);
            if health[index] == Some(Health::Changed)
                || existing.is_some_and(|row| saved.is_null() || !row.enabled || !cli.user(row))
            {
                continue;
            }
            let version = ctx.version(name).expect("bundled plugin was checked");
            let same_version = saved["version"] == version;
            let source = catalog.join(name);
            let files = inventory(&source)?;
            let restore = same_version && health[index] == Some(Health::Missing);
            let target = cached_path(&profile, MARKET, name, version, restore)?;
            if restore {
                copy_tree(&source, &target, false)?;
            }
            check(
                stat(&target)?.is_none() || inventory(&target)? == files,
                || {
                    format!(
                        "Preserving locally edited plugin files in {}",
                        target.display()
                    )
                },
            )?;
            if existing.is_some() && same_version {
                continue;
            }
            let key = key(name, MARKET);
            cli.add_plugin(&key, existing.is_some()).await?;
            let saved = json!({"version": version, "files": files});
            if refresh {
                let rows = cli.list(MARKET).await?;
                let row = installed(&rows, name, MARKET);
                check(
                    row.is_some_and(|row| row.enabled && cli.user(row))
                        && cache_status(&profile, MARKET, name, &saved, row)? == Health::Intact,
                    || format!("Could not verify the updated plugin {key}"),
                )?;
            }
            record.set(name, saved)?;
        }
        if !refresh {
            let rows = cli.list(MARKET).await?;
            let mut verified = true;
            for name in PLUGINS {
                let saved = record.owned(name);
                let row = installed(&rows, name, MARKET);
                if saved.is_null()
                    || !row.is_some_and(|row| row.enabled && cli.user(row))
                    || cache_status(&profile, MARKET, name, saved, row)? != Health::Intact
                {
                    verified = false;
                    break;
                }
            }
            if verified {
                retire_legacy(&cli, &scope, &profile, legacy).await?;
            }
        }
        return Ok(Value::Null);
    }

    check(!health.contains(&Some(Health::Changed)), || {
        let changed = PLUGINS
            .into_iter()
            .enumerate()
            .filter(|(index, _)| health[*index] == Some(Health::Changed))
            .map(|(_, name)| key(name, MARKET))
            .collect::<Vec<_>>()
            .join(", ");
        format!("Preserving locally edited plugins. Check {changed}.")
    })?;
    for name in PLUGINS {
        if record.owned(name).is_null() {
            continue;
        }
        if let Some(row) = ours(name) {
            let key = key(name, MARKET);
            check(
                cli.user(row) && row.version == record.owned(name)["version"],
                || format!("Preserving a changed plugin. Review {key} in your CLI."),
            )?;
            cli.remove_plugin(&key).await?;
        }
        record.remove(name)?;
    }
    if entry.is_some() {
        check(
            !has_market_plugins(&cli.list(MARKET).await?, MARKET),
            || "Preserving other plugins in this marketplace.".to_owned(),
        )?;
        cli.remove_market(MARKET).await?;
    }
    record.state["market"] = json!(false);
    record.save()?;
    Ok(Value::Null)
}
