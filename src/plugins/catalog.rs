use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};

use serde_json::{Map, Value, json};
use storybench_core::{Result, directory, error, sha256, write_json, write_text};

use super::{Context, MARKET, check};
use crate::agents::PLUGINS;

const RESOURCES: &[&str] = &[
    "tools",
    "skills",
    "templates",
    "engine",
    "delegation.md",
    "runtime.md",
    "LICENSE",
    "NOTICE",
    "README.md",
];

pub(super) fn stat(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(cause) if cause.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(cause) => Err(cause.into()),
    }
}

pub(super) fn file_hash(path: &Path) -> Result<Option<String>> {
    if stat(path)?.is_some_and(|info| info.is_file()) {
        Ok(Some(sha256(fs::read(path)?)))
    } else {
        Ok(None)
    }
}

pub(super) fn read(path: &Path) -> Result<Value> {
    let Some(info) = stat(path)? else {
        return Ok(Value::Null);
    };
    check(info.is_file(), || {
        format!("Preserving an unexpected file at {}", path.display())
    })?;
    let bytes = fs::read(path)?;
    serde_json::from_slice(&bytes).map_err(|_| {
        error(
            400,
            format!(
                "Could not read the installation record at {}",
                path.display()
            ),
        )
    })
}

fn source_resource(name: &str) -> bool {
    !name.starts_with('.') && name != "__pycache__" && !name.ends_with(".pyc")
}

fn children(path: &Path) -> Result<Vec<PathBuf>> {
    let mut files = fs::read_dir(path)?
        .map(|child| child.map(|entry| PathBuf::from(entry.file_name())))
        .collect::<io::Result<Vec<_>>>()?;
    // JavaScript sorts strings by UTF-16 code units.
    files.sort_by(|a, b| {
        a.to_string_lossy()
            .encode_utf16()
            .cmp(b.to_string_lossy().encode_utf16())
    });
    Ok(files)
}

pub(super) fn inventory(root: &Path) -> Result<Map<String, Value>> {
    tree_inventory(root, false)
}

fn tree_inventory(root: &Path, source: bool) -> Result<Map<String, Value>> {
    fn visit(
        root: &Path,
        relative: &Path,
        files: &mut Map<String, Value>,
        source: bool,
    ) -> Result<()> {
        let path = root.join(relative);
        let info = stat(&path)?.ok_or_else(|| {
            error(
                400,
                format!("Preserving an unexpected plugin path: {}", path.display()),
            )
        })?;
        if info.is_file() {
            files.insert(
                relative.to_string_lossy().into_owned(),
                json!(sha256(fs::read(path)?)),
            );
            return Ok(());
        }
        check(info.is_dir(), || {
            format!("Preserving an unexpected plugin path: {}", path.display())
        })?;
        for child in children(&path)? {
            let name = child.to_string_lossy();
            let top = relative.as_os_str().is_empty();
            if matches!(name.as_ref(), "__pycache__" | ".DS_Store")
                || (source
                    && ((top && !RESOURCES.contains(&name.as_ref())) || !source_resource(&name)))
            {
                continue;
            }
            if top && name == ".orphaned_at" {
                let marker = path.join(&child);
                if stat(&marker)?.is_some_and(|info| info.is_file() && info.len() == 13)
                    && fs::read(marker)?.iter().all(u8::is_ascii_digit)
                {
                    continue;
                }
            }
            visit(root, &relative.join(child), files, source)?;
        }
        Ok(())
    }

    let mut files = Map::new();
    visit(root, Path::new(""), &mut files, source)?;
    // JSON.stringify emits object keys which are array indices before other keys.
    let mut numeric: Vec<_> = files
        .keys()
        .filter_map(|key| {
            let index = key.parse::<u32>().ok()?;
            (index != u32::MAX && index.to_string() == *key).then_some((index, key.clone()))
        })
        .collect();
    if numeric.is_empty() {
        return Ok(files);
    }
    numeric.sort_unstable_by_key(|(index, _)| *index);
    let mut result = Map::new();
    for (_, key) in numeric {
        if let Some(value) = files.shift_remove(&key) {
            result.insert(key, value);
        }
    }
    result.extend(files);
    Ok(result)
}

fn tree_hash(root: &Path) -> Result<String> {
    Ok(sha256(serde_json::to_vec(&inventory(root)?)?))
}

pub(super) fn source_version(root: &Path, name: &str) -> Result<String> {
    for file in [
        "SKILL.md",
        "skills/setup/SKILL.md",
        "delegation.md",
        "LICENSE",
        "NOTICE",
    ] {
        check(
            stat(&root.join(file))?.is_some_and(|info| info.is_file()),
            || format!("Incomplete bundled Storybench plugin: {name}"),
        )?;
    }
    let body = json!([
        1,
        tree_inventory(root, true)?,
        file_hash(&root.join("SKILL.md"))?
    ]);
    let digest = sha256(serde_json::to_vec(&body)?);
    Ok(format!("1.0.0-sb.{}", &digest[..12]))
}

pub(super) fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    if let Err(cause) = file.write_all(bytes) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(cause.into());
    }
    Ok(())
}

pub(super) fn replace_guide(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().expect("plugin guide directory");
    let mut builder = tempfile::Builder::new();
    builder.prefix(".skill-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o666));
    }
    let mut temporary = builder.tempfile_in(parent)?;
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|cause| cause.error)?;
    Ok(())
}

pub(super) fn copy_tree(source: &Path, target: &Path, package: bool) -> Result<()> {
    if package && !source_resource(&source.file_name().unwrap_or_default().to_string_lossy()) {
        return Ok(());
    }
    let info = fs::symlink_metadata(source)?;
    if info.is_dir() {
        let parent = target.parent().expect("path inside plugin");
        let name = target.file_name().expect("plugin path").to_string_lossy();
        directory(parent, &name)?;
        for child in children(source)? {
            copy_tree(&source.join(&child), &target.join(child), package)?;
        }
    } else {
        check(info.is_file(), || {
            format!("Unsupported pipeline resource at {}", source.display())
        })?;
        let mut output = match OpenOptions::new().write(true).create_new(true).open(target) {
            Ok(output) => output,
            Err(cause) if cause.kind() == io::ErrorKind::AlreadyExists && !package => return Ok(()),
            Err(cause) => return Err(cause.into()),
        };
        let copied = File::open(source)
            .and_then(|mut input| io::copy(&mut input, &mut output))
            .and_then(|_| output.set_permissions(info.permissions()));
        if let Err(cause) = copied {
            drop(output);
            let _ = fs::remove_file(target);
            return Err(cause.into());
        }
    }
    Ok(())
}

fn marker(catalog: &Path) -> PathBuf {
    let mut marker = catalog.as_os_str().to_owned();
    marker.push(".sha256");
    PathBuf::from(marker)
}

pub(super) fn catalog_intact(catalog: &Path) -> Result<bool> {
    let marker = marker(catalog);
    Ok(stat(&marker)?.is_some_and(|info| info.is_file())
        && tree_hash(catalog)? == fs::read_to_string(marker)?)
}

pub(super) fn ensure_catalog(ctx: &Context, catalog: &Path) -> Result<()> {
    let base = directory(&ctx.base, "marketplace")?;
    let previous = stat(catalog)?.is_some();
    if previous {
        check(catalog_intact(catalog)?, || {
            format!(
                "Preserving a modified marketplace. Check {}",
                catalog.display()
            )
        })?;
        let current = PLUGINS
            .iter()
            .map(|name| {
                let manifest = read(&catalog.join(name).join(".claude-plugin/plugin.json"))?;
                Ok(manifest["version"].as_str() == ctx.version(name))
            })
            .collect::<Result<Vec<_>>>()?;
        if current.into_iter().all(|matches| matches) {
            return Ok(());
        }
    }
    let work = tempfile::Builder::new()
        .prefix(".catalog-")
        .tempdir_in(base)?;
    let stage = directory(work.path(), "staged")?;
    let backup = work.path().join("previous");

    for name in PLUGINS {
        let source = ctx.package(name).expect("bundled plugin was checked");
        let out = directory(&stage, name)?;
        for resource in RESOURCES {
            let origin = source.join(resource);
            if stat(&origin)?.is_some() {
                let target = if *resource == "skills" {
                    directory(&out, "resources")?.join("steps")
                } else {
                    out.join(resource)
                };
                copy_tree(&origin, &target, true)?;
            }
        }
        let skills = directory(&directory(&out, "skills")?, name)?;
        copy_tree(&source.join("SKILL.md"), &skills.join("SKILL.md"), true)?;
        let description = if name == PLUGINS[0] {
            "Edit, redact and package videos. Create interactive HTML assets. Manage, archive and restore video productions."
        } else {
            "Build and review offline slide decks. Create interactive HTML assets. Manage, archive and restore slide productions."
        };
        let mut info = json!({
            "name": name, "description": description, "version": ctx.version(name), "license": "Apache-2.0"
        });
        write_json(
            &directory(&out, ".claude-plugin")?.join("plugin.json"),
            &info,
        )?;
        info["skills"] = json!("./skills/");
        write_json(
            &directory(&out, ".codex-plugin")?.join("plugin.json"),
            &info,
        )?;
    }
    write_json(
        &directory(&stage, ".claude-plugin")?.join("marketplace.json"),
        &json!({
            "name": MARKET, "owner": {"name": "Storybench"},
            "plugins": PLUGINS.map(|name| json!({"name": name, "source": format!("./{name}")}))
        }),
    )?;
    let agents = directory(&directory(&stage, ".agents")?, "plugins")?;
    write_json(
        &agents.join("marketplace.json"),
        &json!({
            "name": MARKET,
            "plugins": PLUGINS.map(|name| json!({
                "name": name, "source": {"source": "local", "path": format!("./{name}")},
                "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
                "category": "Productivity"
            }))
        }),
    )?;

    let hash = tree_hash(&stage)?;
    if previous {
        fs::rename(catalog, &backup)?;
    }
    let mut published = false;
    let publish = (|| {
        check(stat(catalog)?.is_none(), || {
            "Marketplace appeared during setup.".to_owned()
        })?;
        fs::rename(&stage, catalog)?;
        published = true;
        write_text(&marker(catalog), &hash)
    })();
    if let Err(cause) = publish {
        let restore = (|| -> Result<()> {
            if published {
                fs::rename(catalog, &stage)?;
            }
            if previous {
                check(stat(catalog)?.is_none(), || {
                    "Marketplace appeared during setup.".to_owned()
                })?;
                fs::rename(&backup, catalog)?;
            }
            Ok(())
        })();
        if let Err(restore_error) = restore {
            let recovery = work.keep();
            return Err(error(
                400,
                format!(
                    "{cause} Could not restore the marketplace from {}. {restore_error}",
                    recovery.display()
                ),
            ));
        }
        return Err(cause);
    }
    work.close()?;
    Ok(())
}
