//! Descriptor-backed FFmpeg probes and streaming audio analysis.
use super::*;
use crate::input::{metadata_dir, open_video_input, single, video_format};
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{LazyLock, Weak};
use std::time::Duration;
use storybench_core::{runtime_env, sha256, write_text};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const RATE: usize = 16000;
const WINDOW: usize = 320;
pub const STEP: f64 = WINDOW as f64 / RATE as f64;
pub const FLOOR: i16 = -960;
const ALGORITHM: u8 = 2;

#[derive(Serialize, Deserialize)]
pub struct Signal {
    algorithm: u8,
    step: f64,
    pub duration: f64,
    pub levels: Vec<i16>,
}
pub struct Source {
    pub duration: f64,
    pub has_audio: bool,
}

type Cache<T> = LazyLock<Mutex<IndexMap<PathBuf, (String, Arc<T>)>>>;
static PROBES: Cache<Value> = LazyLock::new(Default::default);
static SIGNALS: Cache<Signal> = LazyLock::new(Default::default);
type Pending = HashMap<PathBuf, Weak<tokio::sync::Mutex<()>>>;
static RUNNING: LazyLock<Mutex<Pending>> = LazyLock::new(Default::default);

fn cached<T>(cache: &Cache<T>, path: &Path, key: &str) -> Option<Arc<T>> {
    cache
        .lock()
        .get(path)
        .filter(|(k, _)| k == key)
        .map(|(_, value)| Arc::clone(value))
}
fn remember<T>(cache: &Cache<T>, path: PathBuf, key: String, value: T, max: usize) -> Arc<T> {
    let value = Arc::new(value);
    let mut store = cache.lock();
    store.shift_remove(&path);
    if store.len() >= max {
        store.shift_remove_index(0);
    }
    store.insert(path, (key, Arc::clone(&value)));
    value
}

async fn command(
    folder: &Path,
    input: &Value,
    program: &str,
    suffix: &[&str],
    timeout: u64,
    cancel: &CancellationToken,
    mut consume: impl FnMut(&[u8]) -> Result<()>,
) -> Result<()> {
    check_cancel(cancel)?;
    let path = text(&input["path"]);
    let format = video_format(path, "audio")?;
    let file = open_video_input(folder, input)?;
    let mut command = Command::new(program);
    command.env_clear().envs(runtime_env()).args([
        "-v",
        "error",
        "-max_alloc",
        "268435456",
        "-protocol_whitelist",
        "fd",
        "-f",
        format,
    ]);
    if format == "mov" {
        command.args(["-enable_drefs", "0", "-use_absolute_path", "0"]);
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .args(["-i", "fd:"])
        .args(suffix)
        .stdin(file)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                error(
                    400,
                    format!("{program} is unavailable. Install Storybench media tools."),
                )
            } else {
                e.into()
            }
        })?;
    let failure = || error(400, format!("{program} could not read local media: {path}"));
    let mut output = child.stdout.take().ok_or_else(failure)?;
    let work = async {
        let mut buffer = vec![0u8; 65536];
        loop {
            let count = output.read(&mut buffer).await?;
            if count == 0 {
                break;
            }
            consume(&buffer[..count])?;
        }
        if !child.wait().await?.success() {
            return Err(failure());
        }
        assert_video_input(folder, input)?;
        Ok(())
    };
    let result = tokio::select! {
        _=cancel.cancelled()=>Err(error(499,"This operation was aborted")),
        result=tokio::time::timeout(Duration::from_secs(timeout),work)=>result.unwrap_or_else(|_|Err(failure())),
    };
    if result.is_err() {
        let _ = child.kill().await;
    }
    result
}

async fn probe(folder: &Path, input: &Value, cancel: &CancellationToken) -> Result<Arc<Value>> {
    let path = assert_video_input(folder, input)?;
    let key = text(&input["fingerprint"]);
    if let Some(media) = cached(&PROBES, &path, key) {
        return Ok(media);
    }
    let mut bytes = Vec::new();
    command(
        folder,
        input,
        "ffprobe",
        &[
            "-show_entries",
            "stream=codec_type,channels,start_time,duration:format=start_time,duration",
            "-of",
            "json",
        ],
        30,
        cancel,
        |chunk| {
            check(
                bytes.len() + chunk.len() <= 128 * 1024,
                "Source has too many streams.",
            )?;
            bytes.extend_from_slice(chunk);
            Ok(())
        },
    )
    .await?;
    Ok(remember(
        &PROBES,
        path,
        key.into(),
        serde_json::from_slice(&bytes)?,
        16,
    ))
}

fn numeric(value: &Value) -> f64 {
    value
        .as_f64()
        .or_else(|| text(value).parse().ok())
        .unwrap_or(f64::NAN)
}

pub async fn probe_video_source(
    folder: &Path,
    input: &Value,
    cancel: &CancellationToken,
) -> Result<Source> {
    video_format(text(&input["path"]), "source")?;
    let media = probe(folder, input, cancel).await?;
    let streams = rows(&media["streams"]);
    let video = streams
        .iter()
        .find(|s| s["codec_type"] == "video")
        .ok_or_else(|| error(400, "Source contains no video stream."))?;
    let offset = numeric(&video["start_time"]) - numeric(&media["format"]["start_time"]);
    let stop = numeric(&video["duration"])
        + if offset.is_finite() {
            offset.max(0.)
        } else {
            0.
        };
    let duration = if stop > 0. {
        stop
    } else {
        numeric(&media["format"]["duration"])
    };
    check(
        duration.is_finite() && duration > 0. && duration <= 86400.,
        "Source video has no supported duration.",
    )?;
    Ok(Source {
        duration,
        has_audio: streams.iter().any(|s| s["codec_type"] == "audio"),
    })
}

pub fn tenth_db(amplitude: f64) -> i16 {
    (round(200. * amplitude.log10()) as i16).max(FLOOR)
}

// Compute energy per channel before mixing. Opposite stereo phases cannot
// cancel one another and make active speech disappear from the cut evidence.
struct Decoder {
    sums: Vec<f64>,
    peak: f64,
    count: usize,
    samples: usize,
    pending: Vec<u8>,
    levels: Vec<i16>,
}
impl Decoder {
    fn new(channels: usize) -> Self {
        Self {
            sums: vec![0.; channels],
            peak: 0.,
            count: 0,
            samples: 0,
            pending: Vec::new(),
            levels: Vec::new(),
        }
    }
    fn flush(&mut self) {
        let max = self.sums.iter().copied().fold(0., f64::max);
        self.levels
            .push(tenth_db((max / self.count as f64).sqrt() / 32768.));
        self.levels.push(tenth_db(self.peak / 32768.));
        self.count = 0;
        self.peak = 0.;
        self.sums.fill(0.);
    }
    fn feed(&mut self, data: &[u8]) -> Result<()> {
        let frame_bytes = 2 * self.sums.len();
        let mut pending = std::mem::take(&mut self.pending);
        let chunk = if pending.is_empty() {
            data
        } else {
            pending.extend_from_slice(data);
            &pending
        };
        let frames = chunk.chunks_exact(frame_bytes);
        self.pending.extend_from_slice(frames.remainder());
        self.samples += frames.len();
        check(
            self.samples <= 86400 * RATE,
            "Audio exceeds the 24-hour analysis limit.",
        )?;
        for frame in frames {
            for (sum, sample) in self.sums.iter_mut().zip(frame.as_chunks::<2>().0) {
                let x = f64::from(i16::from_le_bytes(*sample));
                *sum += x * x;
                self.peak = self.peak.max(x.abs());
            }
            self.count += 1;
            if self.count == WINDOW {
                self.flush();
            }
        }
        Ok(())
    }
    fn finish(mut self) -> Result<Signal> {
        check(
            self.samples > 0 && self.pending.is_empty(),
            "Audio could not be decoded.",
        )?;
        if self.count > 0 {
            self.flush();
        }
        Ok(Signal {
            algorithm: ALGORITHM,
            step: STEP,
            duration: self.samples as f64 / RATE as f64,
            levels: self.levels,
        })
    }
}

async fn decode(folder: &Path, input: &Value, cancel: &CancellationToken) -> Result<Signal> {
    let info = probe(folder, input, cancel).await?;
    let audio = rows(&info["streams"])
        .iter()
        .find(|s| s["codec_type"] == "audio")
        .ok_or_else(|| error(400, "Input contains no audio stream."))?;
    let channels = uint(&audio["channels"]) as usize;
    check(
        (1..=32).contains(&channels),
        "Audio channel count is unsupported.",
    )?;
    let mut decoder = Decoder::new(channels);
    command(
        folder,
        input,
        "ffmpeg",
        &[
            "-map",
            "0:a:0",
            "-filter_threads",
            "2",
            "-af",
            "aresample=16000:async=1:first_pts=0",
            "-ac",
            &channels.to_string(),
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            "-f",
            "s16le",
            "pipe:1",
        ],
        300,
        cancel,
        |chunk| decoder.feed(chunk),
    )
    .await?;
    decoder.finish()
}

fn load_disk(path: &Path) -> Result<Option<Signal>> {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    check(
        meta.is_file() && single(path, &meta)?,
        "Invalid video audio cache file",
    )?;
    if meta.len() > 64 * 1024 * 1024 {
        return Ok(None);
    }
    let Some(value) = fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Signal>(&bytes).ok())
    else {
        return Ok(None);
    };
    if value.algorithm != ALGORITHM
        || value.step != STEP
        || value.duration <= 0.
        || value.duration > 86400.
        || value.levels.len() != 2 * (round(value.duration * RATE as f64) as usize).div_ceil(WINDOW)
        || !value.levels.iter().all(|v| (FLOOR..=0).contains(v))
    {
        return Ok(None);
    }
    Ok(Some(value))
}

pub async fn load_video_signal(
    folder: &Path,
    input: &Value,
    cancel: &CancellationToken,
) -> Result<(Arc<Signal>, bool)> {
    check_cancel(cancel)?;
    let target = assert_video_input(folder, input)?;
    let key = sha256(json!([ALGORITHM, input]).to_string());
    let file = metadata_dir(folder, "audio")?.join(format!("{key}.json"));
    let guard = {
        let mut running = RUNNING.lock();
        running.retain(|_, entry| entry.strong_count() > 0);
        let entry = running.entry(file.clone()).or_default();
        let lock = entry.upgrade().unwrap_or_default();
        *entry = Arc::downgrade(&lock);
        lock
    };
    let _hold = tokio::select! {
        guard=guard.lock()=>guard,
        _=cancel.cancelled()=>return Err(error(499,"This operation was aborted")),
    };
    assert_video_input(folder, input)?;
    if let Some(value) = cached(&SIGNALS, &target, &key) {
        return Ok((value, true));
    }
    if let Some(value) = load_disk(&file)? {
        return Ok((remember(&SIGNALS, target, key, value, 4), true));
    }
    let signal = decode(folder, input, cancel).await?;
    if load_disk(&file)?.is_none() {
        let serialized = serde_json::to_string(&signal)? + "\n";
        write_text(&file, &serialized)?;
    }
    Ok((remember(&SIGNALS, target, key, signal, 4), false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_windows_survive_partial_stereo_frames_and_disk_cache_reloads() -> Result<()> {
        let mut bytes = [0u8, 64, 0, 192].repeat(WINDOW);
        bytes.extend_from_slice(&[0; 4]);
        let mut decoder = Decoder::new(2);
        for chunk in bytes.chunks(7) {
            decoder.feed(chunk)?;
        }
        let signal = decoder.finish()?;
        assert_eq!(signal.levels, [-60, -60, FLOOR, FLOOR]);
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("signal.json");
        fs::write(&path, serde_json::to_vec(&signal)?)?;
        let cached = load_disk(&path)?.unwrap();
        assert_eq!(cached.duration, (WINDOW + 1) as f64 / RATE as f64);
        assert_eq!(cached.levels, signal.levels);
        for (field, invalid) in [
            ("duration", json!(1)),
            ("algorithm", json!(1)),
            ("levels", json!([-60, -60, -961, -960])),
        ] {
            let mut changed = json!(signal);
            changed[field] = invalid;
            fs::write(&path, serde_json::to_vec(&changed)?)?;
            assert!(load_disk(&path)?.is_none());
        }
        let mut partial = Decoder::new(2);
        partial.feed(&bytes[..bytes.len() - 1])?;
        assert!(partial.finish().is_err());
        Ok(())
    }

    #[test]
    fn round_times_and_levels_break_half_steps_toward_positive_infinity() {
        assert_eq!(round(0.5_f64.next_down()), 0.);
        assert_eq!(round(0.5), 1.);
        assert_eq!(round(-64.5), -64.);
        assert_eq!(round((-64.5_f64).next_down()), -65.);
        assert_eq!(tenth_db(0.), FLOOR);
    }
}
