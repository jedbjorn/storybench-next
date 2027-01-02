use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    path::Path,
    sync::LazyLock,
    time::{Duration, SystemTime},
};

use anyhow::{Context, Result, bail, ensure};
use flate2::read::MultiGzDecoder;
use regex::Regex;
use serde_json::{Value, json};
use tempfile::Builder;

use super::decode_base64;
use storybench_core::{PluginResolver, plugin_tree_hash};

pub(super) const ASSET: &str = "Storybench-plugins.json.gz";
pub(super) const MANIFEST: &str = "Storybench-plugins.json";

const REQUIRED: [(&str, [&str; 4]); 2] = [
    (
        "storybench-video",
        [
            "SKILL.md",
            "delegation.md",
            "skills/setup/SKILL.md",
            "tools/channel.py",
        ],
    ),
    (
        "storybench-slides",
        [
            "SKILL.md",
            "delegation.md",
            "skills/setup/SKILL.md",
            "tools/deck.py",
        ],
    ),
];

pub(super) fn tag(name: &str) -> Option<(&str, u64)> {
    static TAG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^plugins-v((?:0|[1-9][0-9]{0,7})\.(?:0|[1-9][0-9]{0,7})\.(?:0|[1-9][0-9]{0,7}))\.([1-9][0-9]{0,5})$")
            .expect("plugin tag pattern")
    });
    let groups = TAG.captures(name)?;
    Some((groups.get(1)?.as_str(), groups[2].parse().ok()?))
}

pub(super) fn high_water(base: &Path, app: &str) -> u64 {
    let Some(value) = read_record(base, "revisions.json").and_then(|record| record[app].as_f64())
    else {
        return 0;
    };
    if value > 0.0 && value <= 9_007_199_254_740_991.0 && value.fract() == 0.0 {
        return value as u64;
    }
    0
}

type Files = Vec<(String, Vec<u8>)>;

pub(super) fn read(bytes: &[u8], version: &str) -> Result<Files> {
    const EXPANDED_LIMIT: u64 = 64_000_000;
    let mut expanded = Vec::new();
    MultiGzDecoder::new(bytes)
        .take(EXPANDED_LIMIT + 1)
        .read_to_end(&mut expanded)
        .context("Could not read the plugin bundle.")?;
    ensure!(
        expanded.len() as u64 <= EXPANDED_LIMIT,
        "Could not read the plugin bundle."
    );
    let data: Value = serde_json::from_str(&String::from_utf8_lossy(&expanded))
        .context("Could not read the plugin bundle.")?;
    ensure!(
        data["format"].as_f64() == Some(1.0) && data["version"] == version,
        "Invalid plugin bundle."
    );

    let mut paths = HashSet::new();
    let mut files = Vec::new();
    match &data["files"] {
        Value::Object(entries) => {
            for (path, body) in entries {
                let mut parts = path.split('/');
                let plugin = parts.next().unwrap_or_default();
                if !REQUIRED.iter().any(|(name, _)| *name == plugin)
                    || parts.clone().next().is_none()
                    || !parts.all(valid_segment)
                    || !paths.insert(path.to_ascii_lowercase())
                    || !body.is_string()
                {
                    bail!(
                        "Invalid plugin bundle path: {}",
                        path.chars().take(200).collect::<String>()
                    );
                }
                files.push((
                    path.clone(),
                    decode_base64(body.as_str().expect("checked string")),
                ));
            }
        }
        // JSON arrays are objects in JavaScript. Their indices are invalid paths.
        Value::Array(entries) if !entries.is_empty() => bail!("Invalid plugin bundle path: 0"),
        Value::Array(_) => (),
        _ => bail!("Invalid plugin bundle."),
    }
    for (name, required) in REQUIRED {
        for file in required {
            let path = format!("{name}/{file}");
            ensure!(
                paths.contains(&path.to_ascii_lowercase()),
                "Incomplete plugin bundle: {path}"
            );
        }
    }
    Ok(files)
}

fn valid_segment(segment: &str) -> bool {
    static PATH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9._ -]{0,127}$").expect("plugin path pattern")
    });
    static DEVICE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\.|$)")
            .expect("reserved Windows path pattern")
    });
    PATH.is_match(segment)
        && !segment.ends_with(['.', ' '])
        && !DEVICE.is_match(segment)
        && !generated(segment)
}

fn generated(name: &str) -> bool {
    name == "__pycache__" || name.starts_with('.') || name.ends_with(".pyc")
}

fn read_record(base: &Path, name: &str) -> Option<Value> {
    serde_json::from_slice(&fs::read(base.join(name)).ok()?).ok()
}

fn write_record(base: &Path, name: &str, value: &Value) -> Result<()> {
    let mut pending = Builder::new()
        .prefix(&format!(".{name}-"))
        .tempfile_in(base)?;
    serde_json::to_writer(&mut pending, value)?;
    pending.write_all(b"\n")?;
    pending.as_file().sync_all()?;
    let pending = pending.into_temp_path();
    let target = base.join(name);
    retry(|| fs::rename(&pending, &target))?;
    Ok(())
}

pub(super) fn install(
    plugins: &PluginResolver,
    files: &[(String, Vec<u8>)],
    version: &str,
) -> Result<()> {
    let (app, revision) = tag(version).context("Invalid plugin release.")?;
    let base = plugins.home();
    fs::create_dir_all(base)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(base.join(".install.lock"))?;
    fs2::FileExt::lock_exclusive(&lock)?;

    tidy_staging(base)?;
    let target = base.join(version);
    let stage = Builder::new().prefix(".stage-").tempdir_in(base)?;
    let payload = stage.path().join("plugins");
    for (path, body) in files {
        let file = payload.join(path);
        fs::create_dir_all(file.parent().expect("bundle file parent"))?;
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(file)?
            .write_all(body)?;
    }
    let hash = plugin_tree_hash(&payload)?;
    let mut displaced = None;
    if plugin_tree_hash(&target).ok().as_deref() != Some(&hash) {
        if target.symlink_metadata().is_ok() {
            let previous = stage.path().join("replaced");
            retry(|| fs::rename(&target, &previous))?;
            displaced = Some(previous);
        }
        if let Err(error) = retry(|| fs::rename(&payload, &target)) {
            if let Some(previous) = displaced
                && let Err(restore) = retry(|| fs::rename(&previous, &target))
            {
                // Preserve the displaced files when the filesystem cannot restore them.
                let recovery = stage.keep();
                return Err(restore).with_context(|| {
                    format!("Could not restore plugin files in {}", recovery.display())
                });
            }
            return Err(error.into());
        }
    }

    let previous = read_record(base, "active.json")
        .and_then(|record| record["version"].as_str().map(str::to_owned));
    if high_water(base, app) < revision {
        let mut revisions = read_record(base, "revisions.json")
            .and_then(|record| record.as_object().cloned())
            .unwrap_or_default();
        revisions.insert(app.into(), json!(revision));
        write_record(base, "revisions.json", &Value::Object(revisions))?;
    }
    write_record(
        base,
        "active.json",
        &json!({ "version": version, "hash": hash }),
    )?;

    for entry in fs::read_dir(base)?.flatten() {
        if let Some(name) = entry.file_name().to_str()
            && tag(name).is_some()
            && name != version
            && Some(name) != previous.as_deref()
        {
            tidy(&entry.path());
        }
    }
    plugins.reset();
    Ok(())
}

fn retry<T>(mut action: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for attempt in 1..=5 {
        match action() {
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::PermissionDenied | io::ErrorKind::ResourceBusy
                ) =>
            {
                std::thread::sleep(Duration::from_millis(100 * attempt));
            }
            result => return result,
        }
    }
    action()
}

fn tidy_staging(base: &Path) -> Result<()> {
    let now = SystemTime::now();
    for entry in fs::read_dir(base)?.flatten() {
        let entry_name = entry.file_name();
        let name = entry_name.to_string_lossy();
        if [".stage-", ".active.json-", ".revisions.json-"]
            .iter()
            .any(|prefix| name.starts_with(prefix))
            && entry
                .path()
                .symlink_metadata()
                .and_then(|info| info.modified())
                .ok()
                .and_then(|time| now.duration_since(time).ok())
                .is_some_and(|age| age > Duration::from_secs(3600))
        {
            tidy(&entry.path());
        }
    }
    Ok(())
}

fn tidy(path: &Path) {
    if let Ok(info) = path.symlink_metadata() {
        if info.is_dir() {
            let _ = fs::remove_dir_all(path);
        } else {
            let _ = fs::remove_file(path);
        }
    }
}
