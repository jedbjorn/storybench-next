use std::{
    fs::{File, Metadata},
    io::{self, BufReader, BufWriter, Read, Write},
    path::PathBuf,
};

use anyhow::Result;
use axum::body::Body;
use chrono::{DateTime, Datelike, Local, Timelike};
use futures_util::{StreamExt, stream};
use storybench_core::{error, relative_path};
use tokio_util::io::{ReaderStream, SyncIoBridge};
use zip::{CompressionMethod, ZipWriter, write::FullFileOptions};

const CHUNK: usize = 64 * 1024;

pub(super) struct Entry {
    path: PathBuf,
    name: String,
    size: u64,
}

impl Entry {
    // Check every selection before returning HTTP success, without keeping
    // a file descriptor open for every member of a large deck.
    pub(super) fn new(path: PathBuf, name: &str) -> Result<Self> {
        relative_path(name)?;
        if name.len() > u16::MAX as usize {
            return Err(error(400, "Archive entry path is too long"));
        }
        let info = File::open(&path)?.metadata()?;
        if !info.is_file() {
            return Err(error(400, format!("Not a file: {}", path.display())));
        }
        Ok(Self {
            path,
            name: name.to_owned(),
            size: info.len(),
        })
    }
}

pub(super) fn body(entries: Vec<Entry>, active: impl Clone + Send + 'static) -> Body {
    // Backpressure and cancellation both go through the pipe. Dropping the
    // reader wakes a blocked writer with BrokenPipe, even inside a large file.
    let (reader, writer) = tokio::io::duplex(CHUNK);
    let reader = ReaderStream::with_capacity(reader, CHUNK);
    let writing = active.clone();
    let worker = tokio::task::spawn_blocking(move || {
        let _active = writing;
        let output = BufWriter::with_capacity(CHUNK, SyncIoBridge::new(writer));
        encode(entries, output)
    });

    // Keep the write counter through the last buffered chunk. A producer
    // error must abort the HTTP body instead of looking like a clean EOF.
    Body::from_stream(stream::try_unfold(
        (reader, worker, active),
        |(mut reader, worker, active)| async move {
            if let Some(chunk) = reader.next().await {
                return Ok(Some((chunk?, (reader, worker, active))));
            }
            worker.await??;
            Ok::<_, anyhow::Error>(None)
        },
    ))
}

fn encode(entries: Vec<Entry>, output: impl Write) -> Result<()> {
    let mut zip = ZipWriter::new_stream(output);
    for entry in entries {
        let file = File::open(&entry.path)?;
        let info = file.metadata()?;
        if !info.is_file() || info.len() != entry.size {
            return Err(error(
                400,
                format!("File changed: {}", entry.path.display()),
            ));
        }
        zip.start_file(entry.name, options(&info)?)?;
        // Read at most one extra byte to detect growth, even if the source
        // is still being appended to. Full chunks bypass the output buffer.
        let limited = file.take(entry.size.saturating_add(1));
        let mut reader = BufReader::with_capacity(CHUNK, limited);
        let size = io::copy(&mut reader, &mut zip)?;
        if size != entry.size {
            return Err(error(
                400,
                format!(
                    "File size changed during archiving: {}",
                    entry.path.display()
                ),
            ));
        }
    }
    zip.finish()?.flush()?;
    Ok(())
}

// Match the stored members, timestamps and permissions of core's deck
// publisher. The HTTP stream uses data descriptors in place of seeks.
fn options(info: &Metadata) -> Result<FullFileOptions<'static, 'static>> {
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

#[cfg(test)]
mod tests {
    use std::{fs, io::Cursor};

    use axum::body::to_bytes;

    use super::*;

    #[tokio::test]
    async fn stored_members_keep_original_bytes_and_utf8_paths() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let index = dir.path().join("index.html");
        let media = dir.path().join("video");
        let html = b"<!doctype html>\r\n";
        let data = vec![0xab; CHUNK * 5 + 3];
        fs::write(&index, html)?;
        fs::write(&media, &data)?;
        let entries = vec![
            Entry::new(index, "index.html")?,
            Entry::new(media, "Vidéo/東京 🎬.mp4")?,
        ];
        let bytes = to_bytes(body(entries, ()), CHUNK * 6).await?;
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes))?;
        assert_eq!(archive.len(), 2);
        for (i, (name, expected)) in [
            ("index.html", html.as_slice()),
            ("Vidéo/東京 🎬.mp4", data.as_slice()),
        ]
        .into_iter()
        .enumerate()
        {
            let mut member = archive.by_index(i)?;
            assert_eq!(member.name()?.as_ref(), name);
            assert_eq!(member.compression(), CompressionMethod::Stored);
            let mut bytes = Vec::new();
            member.read_to_end(&mut bytes)?;
            assert_eq!(bytes, expected);
        }
        Ok(())
    }

    #[tokio::test]
    async fn first_chunk_precedes_later_file_and_failure_aborts_body() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let first = dir.path().join("first");
        let last = dir.path().join("last");
        File::create(&first)?.set_len(16 * CHUNK as u64)?;
        fs::write(&last, "original")?;
        let entries = vec![Entry::new(first, "one")?, Entry::new(last.clone(), "two")?];
        let mut chunks = body(entries, ()).into_data_stream();
        let first = chunks.next().await.unwrap()?;
        assert!(first.starts_with(b"PK\x03\x04"));
        // The pipe cannot hold all of entry one. A prebuilt archive would
        // already contain the original second file and finish successfully.
        fs::write(last, "changed size")?;
        while let Some(chunk) = chunks.next().await {
            if let Err(err) = chunk {
                assert!(err.to_string().contains("File changed"));
                return Ok(());
            }
        }
        panic!("ZIP download silently completed after a source changed");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn zip64_download_stops_on_disconnect() -> Result<()> {
        use std::{sync::Arc, time::Duration};

        use tokio::time::timeout;

        let dir = tempfile::tempdir()?;
        let path = dir.path().join("sparse");
        File::create(&path)?.set_len(1 << 32)?;
        let active = Arc::new(());
        let entry = Entry::new(path, "video")?;
        let mut chunks = body(vec![entry], active.clone()).into_data_stream();
        let first = timeout(Duration::from_secs(5), chunks.next())
            .await?
            .unwrap()?;
        assert!(first.starts_with(b"PK\x03\x04"));
        assert_eq!(&first[30..35], b"video");
        assert_eq!(&first[35..39], &[1, 0, 16, 0]); // ZIP64 size extra field
        assert_eq!(Arc::strong_count(&active), 3); // test, reader and worker
        drop(chunks);
        timeout(Duration::from_secs(2), async {
            while Arc::strong_count(&active) > 1 {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        Ok(())
    }
}
