use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};

use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::{Result, error, resources, sha256};

static RELEASE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^plugins-v((?:0|[1-9][0-9]{0,7})\.(?:0|[1-9][0-9]{0,7})\.(?:0|[1-9][0-9]{0,7}))\.[1-9][0-9]{0,5}$")
        .expect("plugin release tag pattern")
});
static PLUGINS: LazyLock<Arc<PluginResolver>> = LazyLock::new(|| {
    Arc::new(PluginResolver::new(
        resources(),
        plugin_home(),
        env!("CARGO_PKG_VERSION"),
    ))
});

/// Keeps tool paths and the reported version on the same plugin selection.
pub struct PluginResolver {
    resources: PathBuf,
    home: PathBuf,
    app_version: String,
    cached: Mutex<Option<Selection>>,
}

#[derive(Clone)]
struct Selection {
    root: PathBuf,
    version: Option<String>,
}

#[derive(Deserialize)]
struct Active {
    version: String,
    hash: String,
}

fn home_plugins(home: &Path) -> PathBuf {
    home.join(".local/share/storybench-next/plugins")
}

pub fn plugin_home() -> PathBuf {
    home_plugins(&env::home_dir().unwrap_or_default())
}

pub fn plugin_root(name: &str) -> PathBuf {
    PLUGINS.root(name)
}

pub fn plugin_version() -> Option<String> {
    PLUGINS.version()
}

pub fn reset_plugin_root() {
    PLUGINS.reset();
}

impl PluginResolver {
    /// Shares the process-wide resolver used by [`plugin_root`] and [`plugin_version`].
    pub fn local() -> Arc<Self> {
        Arc::clone(&PLUGINS)
    }

    pub fn new(resources: PathBuf, home: PathBuf, app_version: &str) -> Self {
        Self {
            resources,
            home,
            app_version: app_version.into(),
            cached: Mutex::new(None),
        }
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn root(&self, name: &str) -> PathBuf {
        self.selection().root.join(name)
    }

    pub fn version(&self) -> Option<String> {
        self.selection().version
    }

    pub fn reset(&self) {
        *self.cached.lock().unwrap_or_else(|lock| lock.into_inner()) = None;
    }

    fn selection(&self) -> Selection {
        let mut cached = self.cached.lock().unwrap_or_else(|lock| lock.into_inner());
        cached
            .get_or_insert_with(|| resolve(&self.resources, &self.home, &self.app_version))
            .clone()
    }
}

fn resolve(app: &Path, home: &Path, version: &str) -> Selection {
    let active = (!app.join(".git").exists())
        .then(|| active_plugins(home, version).ok())
        .flatten();
    active.unwrap_or_else(|| Selection {
        root: app.join("plugins"),
        version: None,
    })
}

fn active_plugins(home: &Path, version: &str) -> Result<Selection> {
    let body = fs::read(home.join("active.json"))?;
    let record: Active = serde_json::from_slice(&body)?;
    let release = RELEASE.captures(&record.version);
    if release.and_then(|tag| tag.get(1)).map(|app| app.as_str()) != Some(version) {
        return Err(error(400, "Invalid plugin release."));
    }
    let root = home.join(&record.version);
    if plugin_tree_hash(&root)? != record.hash {
        return Err(error(400, "Plugin bundle has changed."));
    }
    Ok(Selection {
        root,
        version: Some(record.version),
    })
}

pub fn plugin_tree_hash(root: &Path) -> Result<String> {
    if !fs::symlink_metadata(root)?.is_dir() {
        return Err(error(400, "Invalid plugin bundle directory."));
    }
    let mut files = Map::new();
    plugin_tree(root, "", &mut files)?;
    Ok(sha256(serde_json::to_vec(&files)?))
}

fn plugin_tree(dir: &Path, prefix: &str, files: &mut Map<String, Value>) -> Result<()> {
    let mut entries: Vec<_> = fs::read_dir(dir)?
        .map(|entry| {
            let entry = entry?;
            Ok((entry.file_name().to_string_lossy().into_owned(), entry))
        })
        .collect::<std::io::Result<_>>()?;
    // JavaScript sorts directory entries by UTF-16 code unit before visiting them.
    entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    for (name, entry) in entries {
        if name == "__pycache__" || name.starts_with('.') || name.ends_with(".pyc") {
            continue;
        }
        let relative = format!("{prefix}{name}");
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_file() {
            files.insert(
                relative.replace('\\', "/"),
                Value::String(sha256(fs::read(path)?)),
            );
        } else if kind.is_dir() {
            plugin_tree(&path, &(relative + "/"), files)?;
        } else {
            return Err(error(400, format!("Unexpected plugin path: {relative}")));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_only_matching_unmodified_bundles_outside_source() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let app = temp.path().join("app");
        fs::create_dir(&app)?;
        let home = home_plugins(&temp.path().join("home"));
        let tag = "plugins-v4.0.0.1";
        let root = home.join(tag);
        for (path, body) in [
            ("storybench-video/tools/channel.py", "video\n"),
            ("storybench-slides/SKILL.md", "guide\n"),
            ("storybench-slides/tools/deck.py", "slides\n"),
        ] {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, body)?;
        }
        let hash = plugin_tree_hash(&root)?;
        // Reference digest from installPlugins for these three files.
        assert_eq!(
            hash,
            "56d522de153f849862959b04ee0e090004f0a7f69b51f624ae42879a4180cbc8"
        );
        crate::write_json(
            &home.join("active.json"),
            &json!({"version": tag, "hash": hash}),
        )?;
        let record = resolve(&app, &home, "4.0.0");
        assert_eq!(record.root, root);
        assert_eq!(record.version.as_deref(), Some(tag));
        assert_eq!(resolve(&app, &home, "3.19.0").root, app.join("plugins"));
        fs::create_dir(app.join(".git"))?;
        assert_eq!(resolve(&app, &home, "4.0.0").root, app.join("plugins"));
        fs::remove_dir(app.join(".git"))?;

        fs::write(root.join(".DS_Store"), "Finder")?;
        let cache = root.join("storybench-video/tools/__pycache__");
        fs::create_dir(&cache)?;
        fs::write(cache.join("channel.pyc"), "bytecode")?;
        assert_eq!(resolve(&app, &home, "4.0.0").root, root);
        fs::write(root.join("storybench-video/tools/channel.py"), "changed")?;
        assert_eq!(resolve(&app, &home, "4.0.0").root, app.join("plugins"));
        Ok(())
    }
}
