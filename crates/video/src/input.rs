use super::*;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::Read;
use std::path::PathBuf;
use storybench_core::{checked_path, directory, fingerprint_handle, relative_path};

pub fn video_format(path: &str, kind: &str) -> Result<&'static str> {
    let ext = Path::new(path)
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "mov" | "m4v" => Ok("mov"),
        "mkv" | "webm" => Ok("matroska"),
        _ if kind == "source" => Err(error(400, "Use an MP4, MOV, M4V, MKV or WebM source.")),
        "m4a" => Ok("mov"),
        "wav" => Ok("wav"),
        "mp3" => Ok("mp3"),
        "flac" => Ok("flac"),
        _ => Err(error(400, "Unsupported audio input format.")),
    }
}

pub fn single(path: &Path, info: &Metadata) -> Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = path;
        Ok(info.nlink() == 1)
    }
    #[cfg(windows)]
    {
        let _ = info;
        Ok(storybench_core::link_count(path)? == 1)
    }
}

fn production(folder: &Path) -> Result<()> {
    if !folder.symlink_metadata().is_ok_and(|s| s.is_dir()) {
        return Err(error(404, "Production folder unavailable"));
    }
    Ok(())
}

pub fn valid_path(path: &str) -> bool {
    path.encode_utf16().count() <= 2048 && relative_path(path).is_ok()
}
pub fn valid_ref(input: &Value) -> bool {
    allowed(input, &["path", "fingerprint"])
        && valid_path(text(&input["path"]))
        && (1..=512).contains(&text(&input["fingerprint"]).encode_utf16().count())
}

fn inspect(folder: &Path, relative: &str) -> Result<(PathBuf, String)> {
    production(folder)?;
    let target = checked_path(folder, relative)?;
    let info = target
        .symlink_metadata()
        .ok()
        .filter(Metadata::is_file)
        .ok_or_else(|| error(404, format!("Video input unavailable: {relative}")))?;
    #[cfg(unix)]
    let stamp = storybench_core::fingerprint(&info);
    #[cfg(windows)]
    let stamp = {
        let _ = info;
        storybench_core::fingerprint_path(&target)?
    };
    Ok((target, stamp))
}

pub fn capture_video_input(folder: &Path, relative: &str, kind: &str) -> Result<Value> {
    check(valid_path(relative), "Use a portable project-relative path")?;
    let ext = Path::new(relative)
        .extension()
        .unwrap_or_default()
        .to_string_lossy();
    match kind {
        "json" => check(ext.eq_ignore_ascii_case("json"), "Use a JSON input file.")?,
        "picture" => check(ext.eq_ignore_ascii_case("png"), "Use a PNG picture.")?,
        _ => {
            video_format(relative, kind)?;
        }
    }
    Ok(json!({"path": relative, "fingerprint": inspect(folder,relative)?.1}))
}

pub fn assert_video_input(folder: &Path, input: &Value) -> Result<PathBuf> {
    let relative = text(&input["path"]);
    let (path, stamp) = inspect(folder, relative)?;
    conflict(
        input["fingerprint"] == stamp,
        format!("Video input changed: {relative}"),
    )?;
    Ok(path)
}

pub fn open_video_input(folder: &Path, input: &Value) -> Result<File> {
    let target = assert_video_input(folder, input)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(target)?;
    let meta = file.metadata()?;
    conflict(
        meta.is_file() && fingerprint_handle(&file)? == input["fingerprint"],
        format!("Video input changed: {}", text(&input["path"])),
    )?;
    Ok(file)
}

pub fn read_video_json(folder: &Path, input: &Value, max_bytes: u64) -> Result<Value> {
    let mut file = open_video_input(folder, input)?;
    let size = file.metadata()?.len();
    check(size <= max_bytes, "Video JSON input is too large.")?;
    let relative = text(&input["path"]);
    let mut bytes = vec![0; size as usize];
    file.read_exact(&mut bytes)
        .map_err(|_| error(409, format!("Video input changed: {relative}")))?;
    assert_video_input(folder, input)?;
    let json = String::from_utf8_lossy(&bytes);
    let mut value = serde_json::from_str(json.trim_start_matches('\u{feff}'))
        .map_err(|_| error(400, format!("Invalid video JSON: {relative}")))?;
    normalize_numbers(&mut value);
    Ok(value)
}

pub fn video_metadata(folder: &Path, name: &str, create: bool) -> Result<Option<PathBuf>> {
    production(folder)?;
    if create {
        return Ok(Some(directory(
            &directory(folder, ".storybench-video")?,
            name,
        )?));
    }
    let base = folder.join(".storybench-video");
    let path = base.join(name);
    for dir in [&base, &path] {
        let info = match fs::symlink_metadata(dir) {
            Ok(info) => info,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        check(info.is_dir(), "Invalid video metadata directory")?;
    }
    Ok(Some(path))
}

pub fn metadata_dir(folder: &Path, name: &str) -> Result<PathBuf> {
    video_metadata(folder, name, true)?.ok_or_else(|| error(404, "Production folder unavailable"))
}

pub fn page<T: serde::Serialize>(data: &[T], args: &Value) -> Value {
    let offset = uint(&args["offset"]) as usize;
    let limit = args["limit"].as_u64().unwrap_or(20) as usize;
    let mut items = Vec::new();
    let mut len = 0;
    for row in data.iter().skip(offset).take(limit) {
        let value = json!(row);
        len += value.to_string().encode_utf16().count();
        if !items.is_empty() && len > 9500 {
            break;
        }
        items.push(value);
    }
    let next = offset + items.len();
    let mut result = json!({"items":items,"total":data.len()});
    if next < data.len() {
        result["nextOffset"] = json!(next);
    }
    result
}
