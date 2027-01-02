use std::io;
use std::path::Path;
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

use crate::input::{assert_video_input, open_video_input, video_format};
use storybench_core::{Result, error, runtime_env};

use super::{Metadata, Source, SourceIssue};

pub(super) const CELL_WIDTH: usize = 192;
pub(super) const CELL_HEIGHT: usize = 108;
pub(super) const GAP: usize = 4;
const CELL_BYTES: usize = CELL_WIDTH * CELL_HEIGHT * 3;
const CODECS: &str = "h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,mjpeg,prores";
const MAX_LOG: usize = 512 * 1024;

pub(super) struct Frame {
    pub time: f64,
    pub pixels: Vec<u8>,
}

// A caller can cancel the entire scout by dropping its future. Explicitly
// reap a live child in that case, even if no subsequent process is spawned
// to drive Tokio's default orphan cleanup.
struct RunningChild(Option<Child>);

impl Drop for RunningChild {
    fn drop(&mut self) {
        let Some(mut child) = self.0.take() else {
            return;
        };
        if child.id().is_none() {
            return;
        }
        let _ = child.start_kill();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = child.wait().await;
            });
        }
    }
}

async fn read_bounded(
    stream: impl AsyncRead + Unpin,
    max_bytes: usize,
    message: &str,
) -> Result<Vec<u8>> {
    let mut buffer = Vec::new();
    stream
        .take(max_bytes as u64 + 1)
        .read_to_end(&mut buffer)
        .await?;
    if buffer.len() > max_bytes {
        return Err(error(400, message));
    }
    Ok(buffer)
}

async fn command(
    mut command: Command,
    program: &str,
    raw: Option<&[u8]>,
    max_output: usize,
    timeout: Duration,
) -> Result<(Vec<u8>, Vec<u8>)> {
    command
        .envs(runtime_env())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    if raw.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut running = RunningChild(Some(command.spawn()?));
    let child = running.0.as_mut().expect("new scout process");
    let stdout = child.stdout.take().expect("piped scout output");
    let stderr = child.stderr.take().expect("piped scout log");
    let stdin = child.stdin.take();
    let result = tokio::time::timeout(timeout, async {
        let write_raw = async {
            if let Some((mut stdin, raw)) = stdin.zip(raw) {
                stdin.write_all(raw).await?;
                stdin.shutdown().await?;
            }
            Ok::<_, io::Error>(())
        };
        let (data, logs, status, ()) = tokio::try_join!(
            read_bounded(
                stdout,
                max_output,
                "Visual scout output exceeded its limit."
            ),
            read_bounded(stderr, MAX_LOG, "Visual scout log exceeded its limit."),
            async { Ok(child.wait().await?) },
            async { Ok(write_raw.await?) },
        )?;
        if !status.success() {
            return Err(error(
                400,
                format!("{program} could not read scoped video."),
            ));
        }
        Ok((data, logs))
    })
    .await;

    match result {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(cause)) => {
            let _ = child.kill().await;
            Err(cause)
        }
        Err(_) => {
            let _ = child.kill().await;
            Err(error(
                400,
                format!("{program} could not read scoped video."),
            ))
        }
    }
}

async fn from_source(
    program: &str,
    folder: &Path,
    input: &Value,
    input_args: &[&str],
    output_args: &[&str],
    max_output: usize,
    timeout: Duration,
) -> Result<(Vec<u8>, Vec<u8>)> {
    let format = video_format(input["path"].as_str().unwrap_or_default(), "source")?;
    let file = open_video_input(folder, input)?;
    let mut process = Command::new(program);
    process.stdin(Stdio::from(file)).args([
        "-hide_banner",
        "-max_alloc",
        "268435456",
        "-max_pixels",
        "67108864",
        "-protocol_whitelist",
        "fd",
        "-codec_whitelist",
        CODECS,
        "-threads",
        "1",
        "-f",
        format,
    ]);
    if format == "mov" {
        process.args(["-enable_drefs", "0", "-use_absolute_path", "0"]);
    }
    process
        .args(input_args)
        .args(["-i", "fd:"])
        .args(output_args);
    let result = command(process, program, None, max_output, timeout).await?;
    assert_video_input(folder, input)?;
    Ok(result)
}

fn probe_number(value: &Value) -> f64 {
    value
        .as_f64()
        .or_else(|| value.as_str()?.parse().ok())
        .unwrap_or(f64::NAN)
}

async fn probe(
    folder: &Path,
    input: &Value,
) -> std::result::Result<(f64, Option<usize>), SourceIssue> {
    let (data, _) = from_source(
        "ffprobe",
        folder,
        input,
        &["-v", "error", "-nofind_stream_info"],
        &[
            "-show_entries",
            "stream=index,codec_type,start_time,duration:stream_disposition=attached_pic:format=start_time,duration",
            "-of",
            "json",
        ],
        128 * 1024,
        Duration::from_secs(5),
    )
    .await
    .map_err(|_| SourceIssue::UnreadableVideo)?;
    let info: Value = serde_json::from_slice(&data).map_err(|_| SourceIssue::UnreadableVideo)?;
    let Some(stream) = info["streams"].as_array().and_then(|streams| {
        streams.iter().find(|stream| {
            stream["codec_type"] == "video"
                && stream["disposition"]["attached_pic"].as_u64() != Some(1)
        })
    }) else {
        return Err(SourceIssue::NoVideoStream);
    };
    let format_start = info["format"]
        .get("start_time")
        .filter(|row| !row.is_null());
    let start = format_start.map_or(0.0, probe_number);
    let stream_duration = probe_number(&stream["duration"]);
    let duration = if stream_duration > 0.0 {
        let stream_start = stream.get("start_time").filter(|row| !row.is_null());
        stream_start.map_or(start, probe_number) - start + stream_duration
    } else {
        probe_number(&info["format"]["duration"])
    };
    if !(duration > 0.0 && duration <= 86_400.0) {
        return Err(SourceIssue::UnsupportedDuration);
    }
    let index = stream["index"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok());
    Ok((duration, index))
}

pub(super) async fn read_source<'a>(folder: &Path, input: &'a Value) -> Source<'a> {
    let (duration, stream, issue) = match probe(folder, input).await {
        Ok((duration, stream)) => (Some(duration), stream, None),
        Err(issue) => (None, None, Some(issue)),
    };
    Source {
        input,
        start: 0.0,
        end: duration.unwrap_or_default(),
        duration,
        stream,
        issue,
    }
}

fn second(time: f64) -> String {
    // At six decimal places, exactly representable halfway values are odd
    // multiples of 1/128. JavaScript toFixed rounds those ties upward.
    let units = time * 128.0;
    if units.fract() == 0.0 && !(units as u64).is_multiple_of(2) {
        let micros = (time * 1e6).round() as u64;
        return format!("{}.{:06}", micros / 1_000_000, micros % 1_000_000);
    }
    format!("{time:.6}")
}

async fn decode(
    folder: &Path,
    source: &Source<'_>,
    start: f64,
    end: f64,
    limit: usize,
) -> Result<Vec<Frame>> {
    let Some(stream) = source.stream else {
        return Ok(Vec::new());
    };
    let start_arg = second(start);
    let end_arg = second(end);
    let sampling = if limit > 1 {
        "select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.5)',"
    } else {
        ""
    };
    let filter = format!(
        "trim=start={start_arg}:end={end_arg},{sampling}trim=end_frame={limit},\
        scale={CELL_WIDTH}:{CELL_HEIGHT}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,\
        pad={CELL_WIDTH}:{CELL_HEIGHT}:(ow-iw)/2:(oh-ih)/2,format=rgb24,settb=AVTB,showinfo=checksum=0"
    );
    let (data, log) = from_source(
        "ffmpeg",
        folder,
        source.input,
        &[
            "-v",
            "info",
            "-nostdin",
            "-nostats",
            "-xerror",
            "-an",
            "-sn",
            "-dn",
            "-copyts",
            "-start_at_zero",
            "-ss",
            &start_arg,
        ],
        &[
            "-map",
            &format!("0:{stream}"),
            "-an",
            "-sn",
            "-dn",
            "-filter_threads",
            "1",
            "-vf",
            &filter,
            "-fps_mode",
            "passthrough",
            "-frames:v",
            &limit.to_string(),
            "-threads",
            "1",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "pipe:1",
        ],
        limit * CELL_BYTES,
        Duration::from_secs(7),
    )
    .await?;
    static TICKS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?m)^\[Parsed_showinfo_[0-9]+ @ [^\]\r\n]+\] n:\s*[0-9]+ pts:\s*([0-9]+) pts_time:",
        )
        .expect("FFmpeg timestamp pattern")
    });
    let logs = String::from_utf8_lossy(&log);
    let ticks = TICKS
        .captures_iter(&logs)
        .map(|matched| matched[1].parse::<u64>())
        .collect::<std::result::Result<Vec<_>, _>>()?;
    if ticks.len() * CELL_BYTES != data.len() || ticks.len() > limit {
        return Err(error(400, "Missing visual frame timing."));
    }
    Ok(ticks
        .into_iter()
        .zip(data.as_chunks::<CELL_BYTES>().0)
        .filter_map(|(tick, pixels)| {
            let time = tick as f64 / 1e6;
            (time >= start - 1e-6 && time < end).then(|| Frame {
                time,
                pixels: pixels.to_vec(),
            })
        })
        .collect())
}

pub(super) async fn read_frames(
    folder: &Path,
    source: &Source<'_>,
    start: f64,
    end: f64,
    limit: usize,
) -> Vec<Frame> {
    decode(folder, source, start, end, limit)
        .await
        .unwrap_or_default()
}

const GLYPHS: [&[u8; 15]; 12] = [
    b"111101101101111",
    b"010110010010111",
    b"111001111100111",
    b"111001111001111",
    b"101101111001001",
    b"111100111001111",
    b"111100111101111",
    b"111001001001001",
    b"111101111101111",
    b"111101111001111",
    b"000010000010000",
    b"000000000000010",
];

fn paint_label(pixels: &mut [u8], width: usize, left: usize, top: usize, label: &str) {
    let label_width = label.len() * 8 + 6;
    for y in 0..16 {
        let offset = ((top + y) * width + left) * 3;
        pixels[offset..offset + label_width * 3].fill(15);
    }
    for (index, letter) in label.bytes().enumerate() {
        let glyph = match letter {
            b'0'..=b'9' => GLYPHS[usize::from(letter - b'0')],
            b':' => GLYPHS[10],
            b'.' => GLYPHS[11],
            _ => continue,
        };
        for (bit, &on) in glyph.iter().enumerate() {
            if on == b'1' {
                let x = left + 3 + index * 8 + (bit % 3) * 2;
                let y = top + 3 + (bit / 3) * 2;
                let offset = (y * width + x) * 3;
                pixels[offset..offset + 6].fill(245);
                pixels[offset + width * 3..offset + width * 3 + 6].fill(245);
            }
        }
    }
}

fn time_label(seconds: f64) -> String {
    let ms = ((seconds * 1000.0).round() as u64).min(86_399_999);
    format!(
        "{:02}:{:02}:{:02}.{:03}",
        ms / 3_600_000,
        ms / 60_000 % 60,
        ms / 1000 % 60,
        ms % 1000
    )
}

pub(super) async fn make_sheet(metadata: &Metadata<'_>, frames: &[Frame]) -> Result<Vec<u8>> {
    let geometry = metadata
        .sheet
        .as_ref()
        .expect("scout samples have sheet geometry");
    let (width, height) = (geometry.width, geometry.height);
    let mut pixels = vec![25; width * height * 3];
    for (sample, frame) in metadata.samples.iter().zip(frames) {
        let left = GAP + (sample.column - 1) * (CELL_WIDTH + GAP);
        let top = GAP + (sample.row - 1) * (CELL_HEIGHT + GAP);
        for (y, line) in frame
            .pixels
            .as_chunks::<{ CELL_WIDTH * 3 }>()
            .0
            .iter()
            .enumerate()
        {
            let offset = ((top + y) * width + left) * 3;
            pixels[offset..offset + line.len()].copy_from_slice(line);
        }
        let label = format!("{} {}", sample.number, time_label(sample.time));
        paint_label(&mut pixels, width, left, top, &label);
    }
    let mut process = Command::new("ffmpeg");
    process.args([
        "-v",
        "error",
        "-nostdin",
        "-protocol_whitelist",
        "pipe",
        "-threads",
        "1",
        "-f",
        "rawvideo",
        "-pixel_format",
        "rgb24",
        "-video_size",
        &format!("{width}x{height}"),
        "-i",
        "pipe:0",
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-c:v",
        "mjpeg",
        "-q:v",
        "5",
        "-f",
        "image2pipe",
        "pipe:1",
    ]);
    let (image, _) = command(
        process,
        "ffmpeg",
        Some(&pixels),
        2 * 1024 * 1024,
        Duration::from_secs(7),
    )
    .await?;
    Ok(image)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn output_and_log_reader_rejects_the_first_byte_over_the_limit() {
        assert_eq!(
            read_bounded(&b"abc"[..], 3, "too large").await.unwrap(),
            b"abc"
        );
        let err = read_bounded(&b"abcd"[..], 3, "too large")
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "too large");
    }

    #[test]
    fn label_rounds_to_millis_and_caps_at_the_last_millisecond_of_the_day() {
        assert_eq!(time_label(3723.0045), "01:02:03.005");
        assert_eq!(time_label(86399.9998), "23:59:59.999");
    }

    #[test]
    fn ffmpeg_timestamps_match_legacy_rounding_at_half_microseconds() {
        assert_eq!(second(0.0078125), "0.007813");
        assert_eq!(second(10.12345649), "10.123456");
        assert_eq!(second(10.12345651), "10.123457");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_a_running_media_command_terminates_the_child() {
        let folder = tempfile::TempDir::new().unwrap();
        let pid_file = folder.path().join("pid");
        let mut process = Command::new("sh");
        process
            .args([
                "-c",
                "printf '%s' \"$$\" > \"$1\"; exec sleep 30",
                "scout-test",
            ])
            .arg(&pid_file);
        let mut command = Box::pin(command(process, "sh", None, 1024, Duration::from_secs(30)));
        let pid = tokio::select! {
            result = &mut command => panic!("media child exited early: {result:?}"),
            pid = tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    if let Ok(text) = tokio::fs::read_to_string(&pid_file).await
                        && let Ok(pid) = text.parse::<libc::pid_t>()
                        && pid > 1
                    {
                        break pid;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }) => pid.unwrap(),
        };
        drop(command);
        tokio::time::timeout(Duration::from_secs(3), async {
            // Signal zero checks whether the test child still exists.
            while unsafe { libc::kill(pid, 0) } == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("cancelled media child was terminated and reaped");
    }
}
