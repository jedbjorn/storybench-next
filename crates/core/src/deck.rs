use std::{
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
};

use chrono::{DateTime, Datelike, Local, Timelike};
use serde_json::{Map, Value, json};
use zip::{CompressionMethod, ZipWriter, write::FullFileOptions};

use crate::{Result, checked_path, error, sha256};

const ENGINES: [(&str, &str); 2] = [
    (
        "deck.js",
        "a7f98927726184236965b5fd36ed2814adb43322d148485dd2694e8464694ffc",
    ),
    (
        "presenter.js",
        "5a27b1d43ce661c5901bdc3e1a38100ea5a9c5cd677b45b4323cd5b8fff56ff1",
    ),
];
const MAX_DECK_SOURCE: u64 = 16 * 1024 * 1024;
const INVALID_DECK: &str = "Use an offline presentation built by the supported slide plugin. Other decks can be reviewed as PDFs.";

pub fn is_deck_path(path: &str) -> bool {
    path.strip_prefix("Drafts/Slides/")
        .and_then(|path| path.strip_suffix("/index.html"))
        .is_some_and(|folder| !folder.is_empty() && !folder.contains('/'))
}

fn deck_group<'a>(project: &'a Value, id: &str) -> Result<(&'a str, Vec<&'a Value>)> {
    let files = project["files"]
        .as_array()
        .ok_or_else(|| error(404, "Select an interactive slide draft"))?;
    let path = files
        .iter()
        .find(|file| file["id"].as_str() == Some(id))
        .and_then(|file| file["path"].as_str())
        .filter(|path| is_deck_path(path))
        .ok_or_else(|| error(404, "Select an interactive slide draft"))?;
    let folder = path.strip_suffix("index.html").unwrap();
    let files = files
        .iter()
        .filter(|file| {
            file["path"]
                .as_str()
                .is_some_and(|path| path.starts_with(folder))
        })
        .collect();
    Ok((folder, files))
}

pub fn deck_files(project: &Value, id: &str) -> Result<Value> {
    let (folder, files) = deck_group(project, id)?;
    Ok(json!({ "folder": folder, "files": files }))
}

pub fn deck_source(base: &Path, name: &str) -> Result<Vec<u8>> {
    let path = checked_path(base, name)?;
    let info = fs::symlink_metadata(&path)?;
    if !info.is_file() || info.len() > MAX_DECK_SOURCE {
        return Err(error(400, INVALID_DECK));
    }
    Ok(fs::read(path)?)
}

pub fn verify_deck(root: &Path, project: &Value, file_id: &str) -> Result<Value> {
    let (folder, files) = deck_group(project, file_id)?;
    let project_folder = project["folder"]
        .as_str()
        .ok_or_else(|| error(400, INVALID_DECK))?;
    let relative = format!("{}/{}", project_folder, folder.trim_end_matches('/'));
    let base = checked_path(root, &relative)?;
    let mut seen = std::collections::HashSet::new();
    let allowed: Vec<_> = files
        .into_iter()
        .filter_map(|file| file["path"].as_str()?.strip_prefix(folder))
        .filter(|name| seen.insert(*name))
        .collect();
    if !["deck.js", "presenter.js", "presenter.html"]
        .iter()
        .all(|name| seen.contains(name))
    {
        return Err(error(400, INVALID_DECK));
    }
    let mut scripts = Map::new();
    for (name, hash) in ENGINES {
        let bytes = deck_source(&base, name)?;
        let script = String::from_utf8_lossy(&bytes).replace("\r\n", "\n");
        if sha256(script.as_bytes()) != hash {
            return Err(error(400, INVALID_DECK));
        }
        scripts.insert(name.to_owned(), Value::String(script));
    }
    Ok(json!({ "relative": relative, "allowed": allowed, "scripts": scripts }))
}

fn archive_name(name: &str) -> Result<String> {
    let name = name.replace('\\', "/");
    if name.is_empty()
        || name.starts_with('/')
        || name.as_bytes().get(1) == Some(&b':') && name.as_bytes()[0].is_ascii_alphabetic()
        || name.split('/').any(|part| part == "..")
        || name.ends_with('/')
    {
        return Err(error(400, format!("Invalid archive entry path: {name}")));
    }
    if name.len() > u16::MAX as usize {
        return Err(error(400, "Archive entry path is too long"));
    }
    Ok(name)
}

fn archive_options(info: &fs::Metadata) -> Result<FullFileOptions<'static, 'static>> {
    let mut options = FullFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .large_file(info.len() >= u64::from(u32::MAX));
    if let Ok(modified) = info.modified() {
        let time: DateTime<Local> = modified.into();
        let stamp = match time.year() {
            ..1980 => zip::DateTime::default(),
            2108.. => zip::DateTime::from_date_and_time(2107, 12, 31, 23, 59, 58).unwrap(),
            year => zip::DateTime::from_date_and_time(
                year as u16,
                time.month() as u8,
                time.day() as u8,
                time.hour() as u8,
                time.minute() as u8,
                time.second() as u8,
            )
            .unwrap_or_default(),
        };
        options = options.last_modified_time(stamp);
        // The original archive records UTC seconds in the central directory.
        let timestamp = time
            .timestamp()
            .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;
        let mut extra = [0; 5];
        extra[0] = 0b11;
        extra[1..].copy_from_slice(&timestamp.to_le_bytes());
        options.add_extra_field(0x5455, extra, true)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        options = options.unix_permissions(info.mode());
    }
    #[cfg(windows)]
    {
        options = options.unix_permissions(if info.permissions().readonly() {
            0o444
        } else {
            0o666
        });
    }
    Ok(options)
}

pub fn archive(output: impl Write, entries: &[(PathBuf, String)]) -> Result<()> {
    // A published presentation must match its streamed draft byte for byte,
    // including the data descriptor after each member.
    let mut zip = ZipWriter::new_stream(output);
    for (path, name) in entries {
        let name = archive_name(name)?;
        let mut file = File::open(path)?;
        let info = file.metadata()?;
        if !info.is_file() {
            return Err(error(400, format!("Not a file: {}", path.display())));
        }
        zip.start_file(name, archive_options(&info)?)?;
        let size = io::copy(&mut file, &mut zip)?;
        if size != info.len() {
            return Err(error(
                400,
                format!("File size changed during archiving: {}", path.display()),
            ));
        }
    }
    zip.finish()?.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    #[test]
    fn published_deck_uses_streaming_data_descriptors_for_every_member() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let index = dir.path().join("index.html");
        let asset = dir.path().join("asset");
        fs::write(&index, b"<html>\r\n")?;
        fs::write(&asset, [0, 0xff, 0x80])?;
        let entries = [
            (index, "index.html".to_owned()),
            (asset, "Vidéo/東京 🎬.png".to_owned()),
        ];
        let mut published = Cursor::new(Vec::new());
        archive(&mut published, &entries)?;
        let bytes = published.into_inner();
        let mut deck = zip::ZipArchive::new(Cursor::new(&bytes))?;
        assert_eq!(deck.len(), entries.len());
        for (i, (file, name)) in entries.iter().enumerate() {
            let member = deck.by_index(i)?;
            assert_eq!(member.name()?.as_ref(), name);
            let header = member.header_start() as usize;
            assert_ne!(bytes[header + 6] & 8, 0, "missing ZIP descriptor flag");
            let size = file.metadata()?.len() as u32;
            let end = member.data_start().unwrap() as usize + size as usize;
            let descriptor = &bytes[end..end + 16];
            assert_eq!(&descriptor[..4], b"PK\x07\x08");
            assert_eq!(&descriptor[4..8], &member.crc32().to_le_bytes());
            assert_eq!(&descriptor[8..12], &size.to_le_bytes());
            assert_eq!(&descriptor[12..16], &size.to_le_bytes());
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn zip64_header_is_reserved_for_large_deck_assets() -> Result<()> {
        let file = tempfile::tempfile()?;
        file.set_len(u64::from(u32::MAX))?;
        // Inspect only the header, without copying a four-gigabyte asset.
        let mut zip = ZipWriter::new_stream(Vec::new());
        zip.start_file("movie.mp4", archive_options(&file.metadata()?)?)?;
        let bytes = zip.finish()?.into_inner();
        let extra = 30 + "movie.mp4".len();
        assert_eq!(&bytes[extra..extra + 4], &[1, 0, 16, 0]);
        Ok(())
    }
}
