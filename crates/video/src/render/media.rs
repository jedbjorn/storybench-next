use crate::cache::create_private;
use crate::input::{open_video_input, video_format};
use crate::{Run, capture_video_input, check, check_cancel, num, rows, text};
use serde_json::{Value, json};
use std::fs::File;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use storybench_core::{Result, error, runtime_env, uuid};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::time::{interval, timeout};
use tokio_util::sync::CancellationToken;

pub(super) const RATE: u64 = 48_000;
pub(super) const MEDIA_DEADLINE: Duration = Duration::from_secs(3600);
const PROBE_DEADLINE: Duration = Duration::from_secs(60);
const VIDEO_CODECS: &str = "h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,mjpeg,prores";
const AUDIO_CODECS: &str = "aac,opus,vorbis,mp3,mp3float,flac,alac,ac3,eac3,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_s16be,pcm_s24be";
const STREAM_FIELDS: &str = "stream=index,codec_type,codec_name,width,height,sample_aspect_ratio,pix_fmt,color_transfer,r_frame_rate,nb_frames,time_base,duration,duration_ts,start_pts,start_time,channels,sample_rate:stream_side_data=rotation:stream_disposition=attached_pic:format=duration,start_time";

const OUTPUT_MAP: [&str; 6] = [
    "-map_metadata",
    "-1",
    "-map_metadata:s",
    "-1",
    "-map_chapters",
    "-1",
];

#[derive(Default)]
struct Activity {
    frame: u64,
    time: u64,
    advanced: bool,
    line: Vec<u8>,
    discard: bool,
}

impl Activity {
    fn push(&mut self, data: &[u8], run: Option<&Run>) {
        for &byte in data {
            if byte == b'\n' {
                if !self.discard {
                    self.line(run);
                }
                self.line.clear();
                self.discard = false;
            } else if self.line.len() == 96 {
                self.discard = true;
            } else {
                self.line.push(byte);
            }
        }
    }

    fn line(&mut self, run: Option<&Run>) {
        let line = self.line.strip_suffix(b"\r").unwrap_or(&self.line);
        if matches!(line, b"progress=continue" | b"progress=end") {
            if self.advanced {
                self.advanced = false;
                if let Some(run) = run {
                    (run.progress)(Value::Null);
                }
            }
            return;
        }
        let Some((key, value)) = std::str::from_utf8(line)
            .ok()
            .and_then(|line| line.split_once('='))
        else {
            return;
        };
        let latest = match key {
            "frame" => &mut self.frame,
            "out_time_us" => &mut self.time,
            _ => return,
        };
        let value = value.trim_start();
        if value.len() <= 15
            && value.bytes().all(|b| b.is_ascii_digit())
            && let Ok(value) = value.parse::<u64>()
            && value > *latest
        {
            *latest = value;
            self.advanced = true;
        }
    }
}

async fn read_pipe(
    mut pipe: impl AsyncRead + Unpin,
    max: usize,
    tail: bool,
    progress: Option<&mut Activity>,
    run: Option<&Run>,
) -> std::io::Result<Vec<u8>> {
    let mut buffer = [0; 4096];
    let mut data = Vec::new();
    let mut progress = progress;
    loop {
        let n = pipe.read(&mut buffer).await?;
        if n == 0 {
            return Ok(data);
        }
        if let Some(progress) = &mut progress {
            progress.push(&buffer[..n], run);
            continue;
        }
        data.extend_from_slice(&buffer[..n]);
        if data.len() > max {
            if !tail {
                return Err(std::io::Error::other("media command output exceeded 1 MiB"));
            }
            data.drain(..data.len() - max);
        }
    }
}

async fn read_progress(
    file: &mut tokio::fs::File,
    progress: &mut Activity,
    run: Option<&Run>,
) -> std::io::Result<()> {
    let mut buffer = [0; 4096];
    loop {
        let n = file.read(&mut buffer).await?;
        if n == 0 {
            return Ok(());
        }
        progress.push(&buffer[..n], run);
    }
}

struct MediaOutput {
    text: String,
    frames: u64,
}

struct Job<'a> {
    cwd: Option<&'a Path>,
    deadline: Duration,
    cancel: &'a CancellationToken,
    activity: Option<&'a Run>,
    count_frames: bool,
}

impl<'a> Job<'a> {
    fn quiet(cancel: &'a CancellationToken) -> Self {
        Self {
            cwd: None,
            deadline: PROBE_DEADLINE,
            cancel,
            activity: None,
            count_frames: false,
        }
    }

    fn render(cwd: Option<&'a Path>, run: &'a Run) -> Self {
        Self {
            cwd,
            deadline: MEDIA_DEADLINE,
            cancel: &run.cancel,
            activity: Some(run),
            count_frames: false,
        }
    }

    async fn execute(
        &self,
        program: &str,
        args: Vec<String>,
        stdin: Option<File>,
        second: Option<File>,
    ) -> Result<MediaOutput> {
        check_cancel(self.cancel)?;
        let progress = self.count_frames || self.activity.is_some();
        let mut command = media_command(program);
        command.env_clear().envs(runtime_env()).kill_on_drop(true);
        if let Some(cwd) = self.cwd {
            command.current_dir(cwd);
        }
        command.args([
            "-v",
            "error",
            "-max_alloc",
            "268435456",
            "-max_pixels",
            "67108864",
        ]);
        if program == "ffmpeg" {
            command.args([
                "-nostdin",
                "-xerror",
                "-filter_threads",
                "2",
                "-filter_complex_threads",
                "2",
            ]);
        }
        let mut progress_file = None;
        if progress {
            command.args(["-nostats", "-stats_period", "2", "-progress"]);
            if second.is_some() {
                // Both inputs stay seekable through inherited standard handles.
                // With descriptor 1 in use, FFmpeg sends progress to staging.
                let name = format!("progress-{}.txt", uuid());
                let path = self
                    .cwd
                    .expect("two-input jobs have a staging directory")
                    .join(&name);
                create_private(&path)?;
                progress_file = Some(tokio::fs::File::open(path).await?);
                command.arg(name);
            } else {
                command.arg("pipe:1");
            }
        }
        command
            .args(args)
            .stdin(stdin.map(Stdio::from).unwrap_or_else(Stdio::null))
            .stdout(second.map(Stdio::from).unwrap_or_else(Stdio::piped))
            .stderr(Stdio::piped());
        let mut child = command
            .spawn()
            .map_err(|err| error(400, format!("{program} could not start: {err}")))?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take().expect("piped stderr");
        let mut metrics = Activity::default();
        let run = self.activity;
        let completion = async {
            let read_stdout = async {
                if let Some(stdout) = stdout {
                    return read_pipe(
                        stdout,
                        1024 * 1024,
                        false,
                        progress.then_some(&mut metrics),
                        run,
                    )
                    .await;
                }
                Ok(Vec::new())
            };
            let wait = async {
                if let Some(file) = &mut progress_file {
                    let mut file_metrics = Activity::default();
                    let mut ticks = interval(Duration::from_millis(250));
                    let mut process = std::pin::pin!(child.wait());
                    loop {
                        tokio::select! {
                            status = &mut process => {
                                read_progress(file, &mut file_metrics, run).await?;
                                return Ok((status?, file_metrics.frame));
                            }
                            _ = ticks.tick() => read_progress(file, &mut file_metrics, run).await?,
                        }
                    }
                }
                child.wait().await.map(|status| (status, 0))
            };
            tokio::try_join!(wait, read_stdout, read_pipe(stderr, 2000, true, None, None))
        };
        let result = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(error(499, "This operation was aborted")),
            result = timeout(self.deadline, completion) => match result {
                Ok(result) => result.map_err(|err| error(400, format!("{program} failed: {err}"))),
                Err(_) => Err(error(400, format!("{program} failed: timed out"))),
            }
        };
        let ((status, file_frames), stdout, stderr) = match result {
            Ok(output) => output,
            Err(err) => {
                let _ = child.kill().await;
                return Err(err);
            }
        };
        check_cancel(self.cancel)?;
        if !status.success() {
            let stderr = String::from_utf8_lossy(&stderr);
            let detail = stderr.trim();
            let message = if matches!(status.code(), Some(126 | 127)) && detail.contains("nice:") {
                format!("{program} could not start: {detail}")
            } else if detail.is_empty() {
                format!("{program} failed: {status}")
            } else {
                format!("{program} failed: {detail}")
            };
            return Err(error(400, message));
        }
        Ok(MediaOutput {
            text: String::from_utf8_lossy(&stdout).into_owned(),
            frames: metrics.frame.max(file_frames),
        })
    }

    async fn run_with_input(
        &self,
        program: &str,
        folder: &Path,
        reference: &Value,
        second: Option<&Value>,
        args: Vec<String>,
    ) -> Result<MediaOutput> {
        check_cancel(self.cancel)?;
        let first = open_video_input(folder, reference)?;
        let second = second
            .map(|reference| open_video_input(folder, reference))
            .transpose()?;
        self.execute(program, args, Some(first), second).await
    }
}

fn media_command(program: &str) -> Command {
    #[cfg(unix)]
    if Path::new("/usr/bin/nice").is_file() {
        let mut command = Command::new("/usr/bin/nice");
        command.args(["-n", "10", program]);
        return command;
    }

    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000 | 0x0000_4000); // CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS
    command
}

pub(super) fn time(seconds: f64) -> String {
    // At six decimal places, exact binary ties have a fractional part that
    // is an odd multiple of 1/128. Match toFixed's rounding at those ties.
    let fraction = seconds.fract() * 128.0;
    if fraction % 2.0 == 1.0 {
        let micros = (seconds * 1_000_000.0).ceil() as u64;
        return format!("{}.{:06}", micros / 1_000_000, micros % 1_000_000);
    }
    format!("{seconds:.6}")
}

fn input(format: &str, seek: Option<f64>, fps: Option<u64>, second: bool) -> Vec<String> {
    let whitelist = if format == "png_pipe" {
        "png".to_owned()
    } else {
        format!("{VIDEO_CODECS},{AUDIO_CODECS}")
    };
    let mut args = vec![
        "-protocol_whitelist".into(),
        "fd".into(),
        "-codec_whitelist".into(),
        whitelist,
        "-threads".into(),
        "2".into(),
        "-f".into(),
        format.to_owned(),
    ];
    if let Some(fps) = fps {
        args.extend(["-framerate".into(), fps.to_string()]);
    }
    if format == "mov" {
        extend(&mut args, ["-enable_drefs", "0", "-use_absolute_path", "0"]);
    }
    if let Some(seek) = seek {
        args.extend(["-ss".into(), time(seek)]);
    }
    if second {
        extend(&mut args, ["-fd", "1"]);
    }
    extend(&mut args, ["-i", "fd:"]);
    args
}

fn extend<'a>(args: &mut Vec<String>, values: impl IntoIterator<Item = &'a str>) {
    args.extend(values.into_iter().map(str::to_owned));
}

pub(super) async fn toolchain(cancel: &CancellationToken) -> Result<String> {
    Ok(Job::quiet(cancel)
        .execute("ffmpeg", vec!["-version".into()], None, None)
        .await?
        .text)
}

pub(super) async fn probe(
    folder: &Path,
    reference: &Value,
    format: &str,
    cancel: &CancellationToken,
) -> Result<Value> {
    let mut args = input(format, None, None, false);
    extend(&mut args, ["-show_entries", STREAM_FIELDS, "-of", "json"]);
    let output = Job::quiet(cancel)
        .run_with_input("ffprobe", folder, reference, None, args)
        .await?;
    Ok(serde_json::from_str(&output.text)?)
}

pub(super) fn media_number(value: &Value) -> f64 {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
        .unwrap_or(f64::NAN)
}

pub(super) fn duration(info: &Value, stream: &Value) -> f64 {
    let start = info["format"]
        .get("start_time")
        .map(media_number)
        .unwrap_or(0.0);
    let stream_start = stream.get("start_time").map(media_number).unwrap_or(start);
    let stream_duration = media_number(&stream["duration"]);
    if stream_duration > 0.0 {
        stream_start - start + stream_duration
    } else {
        media_number(&info["format"]["duration"])
    }
}

pub(super) struct Source {
    pub video: Value,
    pub audio: Option<Value>,
    pub width: u64,
    pub height: u64,
    pub end: f64,
}

pub(super) fn audio_stream(info: &Value) -> Option<&Value> {
    rows(&info["streams"])
        .iter()
        .find(|stream| stream["codec_type"] == "audio")
}

pub(super) async fn inspect_source(
    folder: &Path,
    reference: &Value,
    cancel: &CancellationToken,
) -> Result<Source> {
    let path = text(&reference["path"]);
    let info = probe(folder, reference, video_format(path, "source")?, cancel).await?;
    let video = rows(&info["streams"])
        .iter()
        .find(|stream| {
            stream["codec_type"] == "video" && num(&stream["disposition"]["attached_pic"]) == 0.0
        })
        .unwrap_or(&Value::Null);
    let (mut width, mut height) = (
        video["width"].as_u64().unwrap_or(0),
        video["height"].as_u64().unwrap_or(0),
    );
    check(
        width > 0 && height > 0,
        "No usable video stream in the source.",
    )?;
    let rotation = rows(&video["side_data_list"])
        .iter()
        .find_map(|data| data.get("rotation"))
        .map(media_number)
        .unwrap_or(0.0);
    check(
        rotation % 90.0 == 0.0,
        "Only right-angle source rotation is supported.",
    )?;
    if (rotation % 180.0).abs() == 90.0 {
        std::mem::swap(&mut width, &mut height);
    }
    check(
        !matches!(text(&video["color_transfer"]), "smpte2084" | "arib-std-b67"),
        "Convert HDR footage to SDR first.",
    )?;
    let end = duration(&info, video);
    check(
        end.is_finite() && end > 0.0,
        format!("Source has no usable video duration: {path}"),
    )?;
    Ok(Source {
        video: video.clone(),
        audio: audio_stream(&info).cloned(),
        width,
        height,
        end,
    })
}

pub(super) fn cut_frames(cut: &Value) -> u64 {
    cut["frames"][1].as_u64().unwrap_or_default() - cut["frames"][0].as_u64().unwrap_or_default()
}

fn video_filter(cut: &Value, canvas: [u64; 3], picture: bool) -> String {
    let [width, height, fps] = canvas;
    let frames = cut_frames(cut);
    let masks = rows(&cut["masks"]);
    let crop = cut.get("crop");
    let mut filters = vec![if picture {
        "trim=end_frame=1".into()
    } else {
        format!("trim=end={}", time(crate::timeline::span(cut)))
    }];
    if crop.is_some() || !masks.is_empty() {
        filters.push("format=yuv444p".into());
    }
    for mask in masks {
        filters.push(format!(
            "drawbox=x={}:y={}:w={}:h={}:c=black:t=fill",
            mask["x"], mask["y"], mask["width"], mask["height"]
        ));
    }
    if let Some(crop) = crop {
        filters.push(format!(
            "crop=w={}:h={}:x={}:y={}:exact=1",
            crop["width"], crop["height"], crop["x"], crop["y"]
        ));
    }
    let padding = if picture { frames } else { 1 };
    filters.extend([
        format!("scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1"),
        "format=yuv420p".into(),
        format!("pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black"),
        format!("fps={fps}:start_time=0:eof_action=pass"),
        format!("tpad=stop_mode=clone:stop={padding}"),
        format!("trim=end_frame={frames}"),
        "setpts=N".into(),
    ]);
    filters.join(",")
}

pub(super) struct CutMedia<'a> {
    pub source: &'a Value,
    pub alternate: Option<&'a Value>,
    pub video: &'a Value,
    pub audio: Option<&'a Value>,
    pub picture: Option<&'a Value>,
}

impl CutMedia<'_> {
    pub(super) async fn render(
        &self,
        folder: &Path,
        cwd: &Path,
        filename: &str,
        cut: &Value,
        canvas: [u64; 3],
        run: &Run,
    ) -> Result<()> {
        let has_picture = self.picture.is_some();
        let start = num(&cut["src"][0]);
        let span = time(crate::timeline::span(cut));
        let frames = cut_frames(cut);
        let samples = frames * (RATE / canvas[2]);
        let audio = self.audio.filter(|_| cut["mute"] != true);
        let external = audio.and(self.alternate.or(self.picture.map(|_| self.source)));
        let v = if has_picture {
            0
        } else {
            self.video["index"].as_u64().unwrap_or_default()
        };
        let video = video_filter(cut, canvas, has_picture);
        let audio_filter = if let Some(audio) = audio {
            let input = usize::from(external.is_some());
            let stream = &audio["index"];
            let pan = if audio["channels"] == 1 {
                "pan=stereo|c0=c0|c1=c0,"
            } else {
                ""
            };
            format!("[{input}:{stream}]aresample={RATE}:async=1:first_pts=0,atrim=end={span},{pan}")
        } else {
            format!("anullsrc=r={RATE}:cl=stereo,")
        };
        let filters = format!(
            "[0:{v}]{video}[v];{audio_filter}aformat=sample_rates={RATE}:channel_layouts=stereo,apad=whole_len={samples},atrim=end_sample={samples},asetpts=N/SR/TB[a]"
        );
        let mut args = if has_picture {
            input("png_pipe", None, Some(canvas[2]), false)
        } else {
            input(
                video_format(text(&self.source["path"]), "source")?,
                Some(start),
                None,
                false,
            )
        };
        if let Some(external) = external {
            args.extend(input(
                video_format(text(&external["path"]), "audio")?,
                Some(start),
                None,
                true,
            ));
        }
        extend(
            &mut args,
            ["-filter_complex", &filters, "-map", "[v]", "-map", "[a]"],
        );
        extend(&mut args, OUTPUT_MAP);
        extend(
            &mut args,
            [
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "19",
                "-threads",
                "2",
                "-c:a",
                "pcm_s16le",
                "-ar",
                "48000",
                "-ac",
                "2",
                "-video_track_timescale",
                "48000",
                "-movie_timescale",
                "48000",
                "-f",
                "mov",
                "-n",
                filename,
            ],
        );
        Job::render(Some(cwd), run)
            .run_with_input(
                "ffmpeg",
                folder,
                self.picture.unwrap_or(self.source),
                external,
                args,
            )
            .await?;
        let part = capture_video_input(cwd, filename, "source")?;
        let result = probe(cwd, &part, "mov", &run.cancel).await?;
        let streams = &result["streams"];
        check(
            media_number(&streams[0]["nb_frames"]) == frames as f64
                && media_number(&streams[1]["duration_ts"]) == samples as f64,
            format!(
                "Cut did not render the requested video frames and audio samples: {}",
                text(&cut["id"])
            ),
        )
    }
}

pub(super) fn part_file(index: usize) -> String {
    format!("part-{index}.mov")
}

pub(super) async fn assemble(cwd: &Path, cuts: &[Value], fps: u64, run: &Run) -> Result<u64> {
    use std::io::Write;
    // The concat demuxer uses microseconds. Round absolute boundaries so the
    // error stays under one microsecond across the full sequence.
    let boundary = |frame: u64| (frame * 1_000_000 + fps / 2) / fps;
    let mut list = create_private(&cwd.join("parts.txt"))?;
    for (index, cut) in cuts.iter().enumerate() {
        let start = boundary(cut["frames"][0].as_u64().unwrap_or_default());
        let end = boundary(cut["frames"][1].as_u64().unwrap_or_default());
        let duration = time((end - start) as f64 / 1e6);
        writeln!(list, "file {}\nduration {duration}", part_file(index))?;
    }
    drop(list);
    let frames = cuts.last().expect("nonempty cut plan")["frames"][1]
        .as_u64()
        .unwrap_or_default();
    let samples = frames * (RATE / fps);
    let filter = format!(
        "aresample={RATE}:async=1:first_pts=0,apad=whole_len={samples},atrim=end_sample={samples}"
    );
    let mut args = Vec::new();
    extend(
        &mut args,
        [
            "-protocol_whitelist",
            "file",
            "-format_whitelist",
            "concat,mov",
            "-f",
            "concat",
            "-safe",
            "1",
            "-i",
            "parts.txt",
            "-map",
            "0:v:0",
            "-map",
            "0:a:0",
        ],
    );
    extend(&mut args, OUTPUT_MAP);
    extend(
        &mut args,
        [
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            "-af",
            &filter,
            "-video_track_timescale",
            "48000",
            "-movie_timescale",
            "48000",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            "-n",
            "movie.mp4",
        ],
    );
    Job::render(Some(cwd), run)
        .execute("ffmpeg", args, None, None)
        .await?;
    for index in 0..cuts.len() {
        std::fs::remove_file(cwd.join(part_file(index)))?;
    }
    Ok(frames)
}

pub(super) async fn verify(
    folder: &Path,
    reference: &Value,
    canvas: [u64; 3],
    frames: u64,
    run: &Run,
) -> Result<Value> {
    let [width, height, fps] = canvas;
    let info = probe(folder, reference, "mov", &run.cancel).await?;
    let streams = rows(&info["streams"]);
    let samples = (frames * (RATE / fps)) as f64;
    let video = &info["streams"][0];
    let audio = &info["streams"][1];
    check(
        streams.len() == 2
            && video["codec_name"] == "h264"
            && audio["codec_name"] == "aac"
            && video["width"] == width
            && video["height"] == height
            && video["sample_aspect_ratio"] == "1:1"
            && video["pix_fmt"] == "yuv420p"
            && video["r_frame_rate"] == format!("{fps}/1")
            && media_number(&video["nb_frames"]) == frames as f64
            && video["time_base"] == "1/48000"
            && (media_number(&video["duration_ts"]) - samples).abs() <= 1.0
            && audio["channels"] == 2
            && media_number(&audio["sample_rate"]) == RATE as f64
            && audio["time_base"] == "1/48000"
            && media_number(&audio["duration_ts"]) == samples
            && media_number(&video["start_pts"]) == 0.0
            && media_number(&audio["start_pts"]) == 0.0,
        "Rendered MP4 has unexpected streams, dimensions, frame count or timing.",
    )?;
    let mut args = input("mov", None, None, false);
    extend(
        &mut args,
        [
            "-map",
            "0:v:0",
            "-map",
            "0:a:0",
            "-fps_mode",
            "passthrough",
            "-f",
            "null",
            "-",
        ],
    );
    let result = Job {
        count_frames: true,
        ..Job::render(None, run)
    }
    .run_with_input("ffmpeg", folder, reference, None, args)
    .await?;
    check(
        result.frames == frames,
        "The decoded video frame count differs from the timeline.",
    )?;
    Ok(
        json!({"width":width,"height":height,"fps":fps,"frames":frames,
        "duration":crate::number(frames as f64 / fps as f64),
        "videoCodec":"h264","audioCodec":"aac","audioSampleRate":RATE}),
    )
}

pub(super) async fn extract_proof(
    folder: &Path,
    reference: &Value,
    proof_dir: &Path,
    filename: &str,
    frame: u64,
    fps: u64,
    cancel: &CancellationToken,
) -> Result<()> {
    // Seek between frames so small timestamp rounding never skips the target.
    let seek = ((frame as f64 - 0.5) / fps as f64).max(0.0);
    let mut args = input("mov", Some(seek), None, false);
    extend(
        &mut args,
        [
            "-map",
            "0:v:0",
            "-vf",
            "scale='min(iw,1280)':-2",
            "-frames:v",
            "1",
            "-threads",
            "2",
            "-f",
            "image2",
            "-update",
            "1",
            "-c:v",
            "png",
            "-n",
            filename,
        ],
    );
    Job {
        cwd: Some(proof_dir),
        ..Job::quiet(cancel)
    }
    .run_with_input("ffmpeg", folder, reference, None, args)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    #[test]
    fn exact_microsecond_ties_round_up_like_the_legacy_renderer() {
        assert_eq!(time(0.0078125), "0.007813");
        assert_eq!(time(1.0390625), "1.039063");
        assert_eq!(time(0.0000005), "0.000000");
    }

    #[test]
    fn progress_counts_complete_advanced_reports_only() {
        let calls = Arc::new(AtomicUsize::new(0));
        let observed = calls.clone();
        let run = Run {
            progress: Arc::new(move |value| {
                assert_eq!(value, Value::Null);
                observed.fetch_add(1, Ordering::Relaxed);
            }),
            cancel: CancellationToken::new(),
        };
        let mut activity = Activity::default();
        activity.push(b"frame= 10\r\nout_time_us=200000\nprogr", Some(&run));
        activity.push(b"ess=continue\r\nframe=10\nprogress=continue\nframe=bad\nout_time_us=300000\nprogress=end\n", Some(&run));
        assert_eq!(activity.frame, 10);
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }
}
