use std::{
    fs::{self, File, Metadata},
    io::{self, Write},
    path::{Path, PathBuf},
};

use rusqlite::Connection;
use serde_json::Value;

use crate::{Result, error};

fn reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');
    let stem = stem.to_ascii_lowercase();
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || stem
            .strip_prefix("com")
            .or_else(|| stem.strip_prefix("lpt"))
            .is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
}

fn forbidden(ch: char) -> bool {
    matches!(
        ch,
        '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*' | '\0'..='\x1f'
    )
}

fn valid_component(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && !name.chars().any(forbidden)
        && (!cfg!(windows) || (!name.ends_with(['.', ' ']) && !reserved(name)))
}

pub fn relative_path(value: &str) -> Result<&str> {
    if !value.split('/').all(valid_component) {
        return Err(error(400, "Invalid workspace path"));
    }
    Ok(value)
}

pub(crate) fn metadata_if_exists(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn checked_path(base: &Path, relative: &str) -> Result<PathBuf> {
    let mut target = base.to_owned();
    for part in relative_path(relative)?.split('/') {
        target.push(part);
        if metadata_if_exists(&target)?.is_some_and(|info| info.is_symlink()) {
            return Err(error(400, "Refusing symbolic link"));
        }
    }
    Ok(target)
}

pub fn directory(base: &Path, name: &str) -> Result<PathBuf> {
    let target = base.join(name);
    if metadata_if_exists(&target)?.is_none() {
        match fs::create_dir(&target) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    if !fs::symlink_metadata(&target)?.is_dir() {
        return Err(error(
            400,
            format!("Expected a real directory at {}", target.display()),
        ));
    }
    Ok(target)
}

pub fn locked<T>(file: &Path, operation: impl FnOnce() -> Result<T>) -> Result<T> {
    if let Some(info) = metadata_if_exists(file)?
        && (!info.is_file() || lock_link_count(file, &info)? != 1)
    {
        return Err(error(400, "Invalid workspace lock"));
    }
    let connection = Connection::open(file)?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    connection.execute_batch("BEGIN IMMEDIATE")?;
    // Dropping the connection releases the lock, including on an error or unwind.
    operation()
}

#[cfg(unix)]
fn lock_link_count(_path: &Path, info: &Metadata) -> io::Result<u64> {
    use std::os::unix::fs::MetadataExt;

    Ok(info.nlink())
}

#[cfg(windows)]
fn lock_link_count(path: &Path, _info: &Metadata) -> io::Result<u64> {
    crate::windows_file::file_identity(path).map(|info| info.links)
}

pub fn write_json(path: &Path, value: &Value) -> Result<()> {
    write_text(path, &(serde_json::to_string_pretty(value)? + "\n"))
}

pub fn write_text(path: &Path, value: &str) -> Result<()> {
    write_text_mode(path, value, 0o666)
}

pub fn write_text_mode(path: &Path, value: &str, mode: u32) -> Result<()> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut prefix = path.file_name().unwrap_or_default().to_owned();
    prefix.push(".");
    let mut builder = tempfile::Builder::new();
    builder.prefix(&prefix).suffix(".tmp").rand_bytes(36);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        builder.permissions(fs::Permissions::from_mode(mode));
    }
    #[cfg(windows)]
    let _ = mode;

    let mut tmp = builder.tempfile_in(parent)?;
    tmp.write_all(value.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|error| error.error)?;
    #[cfg(unix)]
    {
        let directory = File::open(parent)?;
        if let Err(error) = directory.sync_all()
            && (!cfg!(target_os = "macos")
                || !matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOTSUP)))
        {
            return Err(error.into());
        }
    }
    Ok(())
}

pub fn read_json(path: &Path) -> Result<Value> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(error(400, "Invalid metadata file"));
    }
    let bytes = fs::read(path)?;
    Ok(serde_json::from_str(&String::from_utf8_lossy(&bytes))?)
}

fn js_whitespace(ch: char) -> bool {
    (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}'
}

pub fn folder_name(name: &str) -> String {
    let mut base = String::new();
    let mut space = false;
    for ch in name.chars() {
        if forbidden(ch) || ch == '/' || js_whitespace(ch) {
            space = true;
        } else {
            if space && !base.is_empty() {
                base.push(' ');
            }
            base.push(ch);
            space = false;
        }
    }
    let trimmed = base.trim_matches(['.', ' ']);
    let mut name = if trimmed.is_empty() {
        String::from("Untitled")
    } else {
        trimmed.to_owned()
    };
    name.truncate(name.floor_char_boundary(190));
    name.truncate(name.trim_end_matches(['.', ' ']).len());
    if reserved(&name) {
        name.insert(0, '_');
    }
    name
}

pub fn file_name(name: &str) -> Result<&str> {
    if name.is_empty()
        || name.len() > 235
        || name.starts_with(['.', ' '])
        || name.ends_with(['.', ' '])
        || name.chars().any(|ch| ch == '/' || forbidden(ch))
        || reserved(name)
    {
        return Err(error(
            400,
            "Use a plain file name without path separators or reserved characters",
        ));
    }
    Ok(name)
}

#[cfg(unix)]
pub fn fingerprint(info: &Metadata) -> String {
    use std::os::unix::fs::MetadataExt;

    fn nanos(secs: i64, nanos: i64) -> i128 {
        i128::from(secs) * 1_000_000_000 + i128::from(nanos)
    }

    format!(
        "{}/{}/{}/{}/{}/{}",
        info.dev(),
        info.ino(),
        info.size(),
        nanos(info.mtime(), info.mtime_nsec()),
        nanos(info.ctime(), info.ctime_nsec()),
        info.nlink()
    )
}

#[cfg(windows)]
pub fn fingerprint(info: &Metadata) -> String {
    use std::os::windows::fs::MetadataExt;

    format!(
        "metadata/{}/{}/{}/{}",
        info.file_size(),
        info.last_write_time(),
        info.creation_time(),
        info.file_attributes()
    )
}

pub fn fingerprint_path(path: &Path) -> Result<String> {
    #[cfg(unix)]
    return Ok(fingerprint(&fs::symlink_metadata(path)?));
    #[cfg(windows)]
    Ok(crate::windows_file::file_identity(path)?.fingerprint())
}

pub fn fingerprint_handle(file: &File) -> Result<String> {
    #[cfg(unix)]
    return Ok(fingerprint(&file.metadata()?));
    #[cfg(windows)]
    Ok(crate::windows_file::handle_identity(file)?.fingerprint())
}

pub fn link_count(path: &Path) -> Result<u64> {
    let info = fs::symlink_metadata(path)?;
    Ok(lock_link_count(path, &info)?)
}

pub fn unique_names<'a, S: AsRef<str>>(
    name: &'a str,
    entries: &[S],
    extension: &'a str,
) -> impl Iterator<Item = String> + use<'a, S> {
    use std::collections::HashSet;
    use unicode_normalization::UnicodeNormalization;

    fn key(value: &str) -> String {
        value.nfc().collect::<String>().to_lowercase()
    }

    let existing: HashSet<_> = entries.iter().map(|name| key(name.as_ref())).collect();
    let base = name.strip_suffix(extension).unwrap_or(name);
    (1..).filter_map(move |index| {
        let candidate = if index == 1 {
            name.to_owned()
        } else {
            format!("{base} ({index}){extension}")
        };
        (!existing.contains(&key(&candidate))).then_some(candidate)
    })
}

pub struct WalkEntry {
    pub relative: String,
    pub info: Metadata,
}

pub fn walk(base: &Path, mut observe: impl FnMut(&Path)) -> Result<Vec<WalkEntry>> {
    fn visit(
        directory: &Path,
        prefix: &str,
        observe: &mut impl FnMut(&Path),
        files: &mut Vec<WalkEntry>,
    ) -> Result<()> {
        observe(directory);
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !valid_component(&name) {
                continue;
            }
            let path = entry.path();
            let relative = format!("{prefix}{name}");
            let Some(info) = metadata_if_exists(&path)? else {
                continue;
            };
            if info.is_dir() {
                visit(&path, &(relative + "/"), observe, files)?;
            } else if info.is_file() {
                files.push(WalkEntry { relative, info });
            }
        }
        Ok(())
    }

    let mut files = Vec::new();
    visit(base, "", &mut observe, &mut files)?;
    Ok(files)
}
