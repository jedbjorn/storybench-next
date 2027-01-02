//! Review images, media streaming and isolated browser preview origins.
mod browser;
mod hosts;
mod media;
mod streaming;

use std::path::{Component, Path, PathBuf};

use serde_json::Value;
use storybench_core::{Result, error};
use storybench_store::Store;
use uuid::Uuid;

pub use hosts::PreviewHosts;
pub use media::{pdf_image, pdf_pages, poster, poster_type, reference_poster, source_thumbnail};
pub use streaming::{attachment, send_file};

fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

pub async fn capture_frame(
    store: &Store,
    id: &str,
    draft: &Value,
    note: &Value,
) -> Result<Vec<u8>> {
    if draft["mode"] == "slides"
        && draft["path"]
            .as_str()
            .is_some_and(|path| path.ends_with("/index.html"))
    {
        return browser::deck_frame(store, id, draft, Some(note)).await;
    }
    let file = store.path(id, draft["id"].as_str().unwrap_or_default())?;
    media::render(&file, note, false).await
}

pub fn review_target<'a>(
    project: &'a Value,
    note_id: &str,
    file_id: Option<&str>,
) -> Result<(&'a Value, &'a Value)> {
    let note = rows(&project["notes"])
        .iter()
        .find(|note| note["id"] == note_id && file_id.is_none_or(|id| note["fileId"] == id))
        .ok_or_else(|| error(400, "Review note not found"))?;
    let original = note["fromFileId"]
        .as_str()
        .unwrap_or_else(|| note["fileId"].as_str().unwrap_or_default());
    let draft = rows(&project["files"])
        .iter()
        .find(|file| file["id"] == original && file["kind"] == "draft")
        .ok_or_else(|| error(400, "Review draft unavailable"))?;
    if let (Some(changed), Some(created)) =
        (draft["changedAt"].as_str(), note["createdAt"].as_str())
        && changed > created
    {
        return Err(error(400, "The draft changed on disk after this note."));
    }
    Ok((draft, note))
}

pub async fn note_frame(
    store: &Store,
    id: &str,
    note_id: &str,
    output: Option<&Path>,
) -> Result<PathBuf> {
    let project = store.get(id)?;
    let (draft, note) = review_target(&project, note_id, None)?;
    let default = || std::env::temp_dir().join(format!("storybench-{}.png", Uuid::new_v4()));
    let output = output.map_or_else(default, Path::to_owned);
    let absolute = std::path::absolute(output)?;
    let mut requested = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::ParentDir => {
                requested.pop();
            }
            _ => requested.push(component),
        }
    }
    if extension(&requested) != "png" {
        return Err(error(400, "Choose a new .png output file"));
    }
    let parent = requested
        .parent()
        .expect("absolute PNG path")
        .canonicalize()?;
    if parent.starts_with(&store.root) {
        return Err(error(400, "Choose an output outside the library"));
    }
    let target = parent.join(requested.file_name().expect("PNG file name"));
    let png = capture_frame(store, id, draft, note).await?;
    tokio::task::spawn_blocking(move || -> Result<()> {
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new_in(&parent)?;
        file.write_all(&png)?;
        file.persist_noclobber(target)
            .map_err(|failure| failure.error)?;
        Ok(())
    })
    .await??;
    // Keep the requested absolute spelling (macOS /var is an alias for /private/var).
    Ok(requested)
}

#[cfg(test)]
mod tests;
