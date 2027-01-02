use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime};

use indexmap::IndexMap;
use parking_lot::Mutex;
use serde_json::{Value, json};
use storybench_core::{Result, error, is_deck_path, runtime_env, status};
use storybench_store::Store;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{Semaphore, SemaphorePermit, watch};

use super::{browser, extension, rows};

const MIB: usize = 1024 * 1024;
static MEDIA_PREVIEWS: Semaphore = Semaphore::const_new(3);
static DECK_PREVIEWS: Semaphore = Semaphore::const_new(2);

pub(super) fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    command.env_clear().envs(runtime_env()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command
}

async fn output(
    command: &mut Command,
    input: Option<Vec<u8>>,
    seconds: u64,
    limit: usize,
) -> io::Result<Vec<u8>> {
    use std::process::Stdio;
    if input.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().expect("piped command output");
    let stdin = child.stdin.take();
    let result = tokio::time::timeout(Duration::from_secs(seconds), async {
        let read = async {
            let mut bytes = Vec::new();
            stdout
                .take(limit as u64 + 1)
                .read_to_end(&mut bytes)
                .await?;
            if bytes.len() > limit {
                return Err(io::Error::other("Process output exceeded the limit"));
            }
            Ok(bytes)
        };
        let write = async {
            if let (Some(mut stdin), Some(bytes)) = (stdin, input) {
                stdin.write_all(&bytes).await?;
            }
            Ok(())
        };
        let wait = async {
            if !child.wait().await?.success() {
                return Err(io::Error::other("Process failed"));
            }
            Ok(())
        };
        let (bytes, (), ()) = tokio::try_join!(read, write, wait)?;
        Ok(bytes)
    })
    .await;
    if !matches!(result, Ok(Ok(_))) {
        let _ = child.kill().await;
    }
    result.map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Process timed out"))?
}

async fn poppler(tool: &str, file: &Path, args: &[&str]) -> Result<Vec<u8>> {
    if !file.is_absolute() || extension(file) != "pdf" {
        return Err(error(400, "Expected a PDF draft"));
    }
    let mut child = command(tool);
    child
        .env("LC_ALL", "C")
        .args(args)
        .arg(file)
        .stdin(std::process::Stdio::null());
    output(&mut child, None, 15, 20 * MIB)
        .await
        .map_err(|cause| {
            if cause.kind() == io::ErrorKind::NotFound {
                error(400, "Install Poppler to review PDF drafts.")
            } else {
                error(
                    400,
                    "Could not render this PDF. Check that it opens without a password.",
                )
            }
        })
}

pub async fn pdf_pages(file: &Path) -> Result<u64> {
    let details = poppler("pdfinfo", file, &[]).await?;
    String::from_utf8_lossy(&details)
        .lines()
        .find_map(|line| line.strip_prefix("Pages:"))
        .and_then(|count| count.trim().parse::<u64>().ok())
        .filter(|count| (1..=10000).contains(count))
        .ok_or_else(|| error(400, "Unsupported PDF page count"))
}

async fn render_pdf(file: &Path, page: u64, width: u32) -> Result<Vec<u8>> {
    if !(1..=10000).contains(&page) {
        return Err(error(400, "Invalid PDF page"));
    }
    poppler(
        "pdftoppm",
        file,
        &[
            "-png",
            "-scale-to",
            &width.to_string(),
            "-f",
            &page.to_string(),
            "-singlefile",
        ],
    )
    .await
}

pub async fn pdf_image(file: &Path, page: u64, width: Option<u32>) -> Result<Vec<u8>> {
    let _slot = MEDIA_PREVIEWS.acquire().await?;
    render_pdf(file, page, width.unwrap_or(1800)).await
}

fn filters(area: &Value, preview: bool) -> Result<String> {
    if preview {
        return Ok(
            "scale='min(iw,384)':'min(ih,384)':force_original_aspect_ratio=decrease,format=rgb24"
                .to_owned(),
        );
    }
    let mut scale =
        "scale='min(iw,1600)':'min(ih,1600)':force_original_aspect_ratio=decrease,format=rgb24"
            .to_owned();
    if area.is_null() {
        return Ok(scale);
    }
    let [x, y, w, h] = ["x", "y", "w", "h"].map(|key| area[key].as_f64().unwrap_or(f64::NAN));
    if ![x, y, w, h].into_iter().all(f64::is_finite)
        || x < 0.
        || y < 0.
        || w <= 0.
        || h <= 0.
        || x + w > 1.000011
        || y + h > 1.000011
    {
        return Err(error(400, "Invalid review box"));
    }
    scale.push_str(&format!(
        ",drawbox=x=iw*{x}:y=ih*{y}:w='max(1,iw*{w})':h='max(1,ih*{h})':color=0xFF3423:t=3"
    ));
    Ok(scale)
}

pub async fn source_thumbnail(path: &Path, time: f64) -> Result<Vec<u8>> {
    if !time.is_finite() || time < 0. {
        return Err(error(400, "Invalid review time"));
    }
    render(path, &json!({"time": time}), true).await
}

fn review_input(path: &Path) -> io::Result<std::fs::File> {
    if !path.symlink_metadata()?.is_file() {
        return Err(io::Error::other("Expected a regular file"));
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("Expected a regular file"));
    }
    Ok(file)
}

pub(super) async fn render(file: &Path, note: &Value, preview: bool) -> Result<Vec<u8>> {
    let ext = extension(file);
    let format = match ext.as_str() {
        "mp4" | "mov" | "m4v" => "mov",
        "webm" | "mkv" => "matroska",
        "png" | "pdf" => "png_pipe",
        "webp" => "webp_pipe",
        "jpg" | "jpeg" => "jpeg_pipe",
        _ => {
            return Err(error(
                400,
                "Use an MP4, MOV, WebM, PDF, PNG, JPEG or WebP draft.",
            ));
        }
    };
    let time = if note["time"].is_null() {
        0.
    } else {
        note["time"].as_f64().unwrap_or(f64::NAN)
    };
    if !time.is_finite() || time < 0. {
        return Err(error(400, "Invalid review time"));
    }
    let protocol = if ext == "pdf" { "pipe" } else { "fd" };
    let video = matches!(format, "mov" | "matroska");
    if video
        && note["fromFileId"].as_str().is_some_and(|id| !id.is_empty())
        && note["time"].is_null()
    {
        return Err(error(400, "No time marked on this note."));
    }
    let mut ffmpeg = command("ffmpeg");
    ffmpeg.args([
        "-v",
        "error",
        "-nostdin",
        "-max_alloc",
        "268435456",
        "-max_pixels",
        "67108864",
        "-threads",
        "2",
        "-protocol_whitelist",
        protocol,
        "-codec_whitelist",
        "h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,mjpeg,png,webp",
        "-f",
        format,
    ]);
    if format == "mov" {
        ffmpeg.args(["-enable_drefs", "0", "-use_absolute_path", "0"]);
    }
    if video {
        ffmpeg.args(["-ss", &time.to_string()]);
    }
    ffmpeg.args([
        "-i",
        &format!("{protocol}:"),
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-filter_threads",
        "2",
        "-vf",
        &filters(&note["box"], preview)?,
        "-threads",
        "2",
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "pipe:1",
    ]);
    let input = if ext == "pdf" {
        let page = if note["slide"].is_null() {
            1
        } else {
            note["slide"].as_u64().unwrap_or(0)
        };
        Some(render_pdf(file, page, 1800).await?)
    } else {
        ffmpeg.stdin(review_input(file)?);
        None
    };
    let failure = || {
        error(
            400,
            "Could not decode the selected review frame. Check the draft and timestamp.",
        )
    };
    let png = output(&mut ffmpeg, input, 20, 10 * MIB)
        .await
        .map_err(|cause| {
            if cause.kind() == io::ErrorKind::NotFound {
                cause.into()
            } else {
                failure()
            }
        })?;
    if png.is_empty() {
        return Err(failure());
    }
    Ok(png)
}

#[derive(Clone, Eq, PartialEq, Hash)]
enum PosterKey {
    File(PathBuf, Option<SystemTime>, u64),
    Deck(PathBuf, String, Value),
}

type PosterResult = std::result::Result<Arc<Vec<u8>>, (u16, String)>;
type PendingPoster = watch::Receiver<Option<PosterResult>>;
static POSTERS: LazyLock<Mutex<IndexMap<PosterKey, PendingPoster>>> = LazyLock::new(Mutex::default);

async fn cached_poster(
    key: PosterKey,
    slot: SemaphorePermit<'static>,
    make: impl Future<Output = Result<Vec<u8>>> + Send + 'static,
) -> Result<Vec<u8>> {
    let mut pending = {
        let mut posters = POSTERS.lock();
        if let Some(pending) = posters.get(&key) {
            drop(slot);
            pending.clone()
        } else {
            let (send, receive) = watch::channel(None);
            if posters.len() >= 64 {
                posters.shift_remove_index(0);
            }
            posters.insert(key.clone(), receive.clone());
            let producer = receive.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let result = make
                    .await
                    .map(Arc::new)
                    .map_err(|cause| (status(&cause), cause.to_string()));
                if result.is_err() {
                    let mut posters = POSTERS.lock();
                    if posters
                        .get(&key)
                        .is_some_and(|entry| entry.same_channel(&producer))
                    {
                        posters.shift_remove(&key);
                    }
                }
                send.send_replace(Some(result));
            });
            receive
        }
    };
    let result = pending.wait_for(Option::is_some).await;
    let result = result.map_err(|_| error(400, "Could not render preview"))?;
    match result.as_ref().expect("completed poster") {
        Ok(bytes) => Ok((**bytes).clone()),
        Err((code, message)) => Err(error(*code, message.as_str())),
    }
}

fn deck_index(file: &Path) -> bool {
    file.file_name().is_some_and(|name| name == "index.html")
}

pub fn poster_type(file: &Path) -> &'static str {
    if deck_index(file) || extension(file) == "pdf" {
        "image/png"
    } else {
        "image/jpeg"
    }
}

pub async fn poster(store: &Store, id: &str, file_id: &str, file: &Path) -> Result<Vec<u8>> {
    if !deck_index(file) {
        return reference_poster(file).await;
    }
    // Keep the queue position in the HTTP request. A disconnect drops it
    // before reading the current draft or starting a shared capture.
    let slot = DECK_PREVIEWS.acquire().await?;
    let project = store.get(id)?;
    let draft = rows(&project["files"])
        .iter()
        .find(|file| {
            file["id"] == file_id
                && file["kind"] == "draft"
                && file["mode"] == "slides"
                && file["retired"].as_bool() != Some(true)
                && file["path"].as_str().is_some_and(is_deck_path)
        })
        .ok_or_else(|| error(404, "Select an active slide deck"))?
        .clone();
    let changed = if draft["changedAt"].is_null() {
        &draft["createdAt"]
    } else {
        &draft["changedAt"]
    };
    let key = PosterKey::Deck(file.to_owned(), file_id.to_owned(), changed.clone());
    let store = store.clone();
    let id = id.to_owned();
    cached_poster(key, slot, async move {
        browser::deck_frame(&store, &id, &draft, None).await
    })
    .await
}

pub async fn reference_poster(file: &Path) -> Result<Vec<u8>> {
    let slot = MEDIA_PREVIEWS.acquire().await?;
    let info = tokio::fs::metadata(file).await?;
    let key = PosterKey::File(file.to_owned(), info.modified().ok(), info.len());
    let file = file.to_owned();
    cached_poster(key, slot, async move {
        if extension(&file) == "pdf" {
            return render_pdf(&file, 1, 640).await;
        }
        let format = match extension(&file).as_str() {
            "webm" => "matroska",
            "ogv" => "ogg",
            "mp4" | "mov" | "m4v" => "mov",
            _ => return Err(error(400, "Unsupported video")),
        };
        let mut ffmpeg = command("ffmpeg");
        ffmpeg
            .args([
                "-v",
                "error",
                "-nostdin",
                "-protocol_whitelist",
                "file,pipe",
                "-f",
                format,
                "-threads",
                "2",
                "-i",
            ])
            .arg(&file)
            .args([
                "-frames:v",
                "1",
                "-vf",
                "scale=640:-2",
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "pipe:1",
            ])
            .stdin(std::process::Stdio::null());
        output(&mut ffmpeg, None, 12, 4 * MIB)
            .await
            .map_err(|cause| {
                if cause.kind() == io::ErrorKind::NotFound {
                    cause.into()
                } else {
                    error(400, "Could not render this video preview.")
                }
            })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::timeout;

    #[tokio::test]
    async fn abandoned_previews_never_enter_the_shared_renderer_queue() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let movie = temp.path().join("obsolete.mp4");
        let deck = temp.path().join("index.html");
        std::fs::write(&movie, b"unused")?;
        let info = movie.metadata()?;
        let key = PosterKey::File(movie.clone(), info.modified().ok(), info.len());
        let media = MEDIA_PREVIEWS.acquire_many(3).await?;
        let slides = DECK_PREVIEWS.acquire_many(2).await?;
        let timeout_at = Duration::from_millis(25);
        let (video, deck) = tokio::join!(
            timeout(timeout_at, reference_poster(&movie)),
            timeout(timeout_at, poster(&store, "obsolete", "draft", &deck)),
        );
        assert!(video.is_err() && deck.is_err());
        assert!(!POSTERS.lock().contains_key(&key));
        drop(media);
        drop(slides);
        tokio::task::yield_now().await;
        assert!(!POSTERS.lock().contains_key(&key));
        Ok(())
    }

    #[tokio::test]
    async fn shared_poster_outlives_the_first_subscriber() -> Result<()> {
        static SLOTS: Semaphore = Semaphore::const_new(2);
        let temp = tempfile::tempdir()?;
        let key = PosterKey::File(temp.path().join("shared.mp4"), None, 1);
        let (done, ready) = tokio::sync::oneshot::channel::<()>();
        let mut first = Box::pin(cached_poster(
            key.clone(),
            SLOTS.acquire().await?,
            async move {
                ready.await?;
                Ok(vec![1])
            },
        ));
        assert!(futures_util::poll!(&mut first).is_pending());
        let mut second = Box::pin(cached_poster(key.clone(), SLOTS.acquire().await?, async {
            Ok(vec![2])
        }));
        assert!(futures_util::poll!(&mut second).is_pending());
        drop(first);
        done.send(()).unwrap();
        assert_eq!(second.await?, vec![1]);
        POSTERS.lock().shift_remove(&key);
        Ok(())
    }
}
