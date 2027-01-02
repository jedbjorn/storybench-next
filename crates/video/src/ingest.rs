use std::{
    collections::HashMap,
    env,
    ffi::OsString,
    fs,
    io::{ErrorKind, SeekFrom},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use storybench_core::{
    Result, checked_path, directory, error, locked, plugin_root, runtime_env, uuid, write_json,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::sync::CancellationToken;

use crate::{
    Run, allowed, check, check_cancel, extend,
    input::{
        assert_video_input, capture_video_input, metadata_dir, open_video_input, read_video_json,
        valid_path, valid_ref, video_format,
    },
    number, pick, rows, text,
    transcript::valid_transcript,
};

mod process;
#[cfg(test)]
mod tests;
use process::{LocalCommand, local_env};

const MODEL: &str = "large-v3-turbo";
const WHISPER_ARGS: &[&str] = &["run", "--python", "3.12", "--with", "faster-whisper"];
const TRANSCRIPT_DIRECTORY: &str = "Work/Video/Transcripts";
const MAX_TRANSCRIPT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TRANSCRIPTION_SECONDS: f64 = 2.0 * 60.0 * 60.0;
const VIDEO_CODECS: &str = "h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,mjpeg,prores";
const AUDIO_CODECS: &str = "aac,opus,vorbis,mp3,mp3float,flac,alac,ac3,eac3,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_s16be,pcm_s24be";
const WHISPER_FAILURE: &str = "Offline transcription failed. Check the installed Storybench Python, speech dependencies and model, and the language code.";

struct Options<'a> {
    source: &'a str,
    transcribe: bool,
    language: &'a str,
    glossary: &'a str,
}

// JavaScript's String.trim includes the BOM and excludes NEL.
fn trim(text: &str) -> &str {
    text.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}')
}

impl<'a> Options<'a> {
    fn parse(args: &'a Value) -> Result<Self> {
        check(
            allowed(args, &["source", "transcribe", "language", "glossary"]),
            "Invalid video ingest options. Expected source, transcribe, language and glossary.",
        )?;
        let source = text(&args["source"]);
        check(valid_path(source), "Use a portable project-relative path")?;
        let transcribe = match args.get("transcribe") {
            Some(value) => value
                .as_bool()
                .ok_or_else(|| error(400, "Transcribe must be a boolean."))?,
            None => false,
        };
        let language = args.get("language").map_or("en", text);
        check(
            (2..=3).contains(&language.len()) && language.bytes().all(|b| b.is_ascii_lowercase()),
            "Invalid language format. Use a lowercase Whisper language code.",
        )?;
        let glossary = args.get("glossary").map_or(Some(""), Value::as_str);
        let glossary = glossary
            .filter(|value| value.encode_utf16().count() <= 2000 && !value.contains('\0'))
            .ok_or_else(|| {
                error(
                    400,
                    "Glossary must be a string of up to 2000 characters without NUL.",
                )
            })?;
        Ok(Self {
            source,
            transcribe,
            language,
            glossary: trim(glossary),
        })
    }
}

struct Ingest<'a> {
    folder: &'a Path,
    input: Value,
    script: PathBuf,
    env: HashMap<String, String>,
    run: &'a Run,
}

impl Ingest<'_> {
    async fn media(
        &self,
        command: &'static str,
        cwd: &Path,
        suffix: Vec<OsString>,
        timeout: Duration,
    ) -> Result<Vec<u8>> {
        let source = text(&self.input["path"]);
        let format = video_format(source, "source")?;
        let file = open_video_input(self.folder, &self.input)?;
        let mut args = arguments(&[
            "-v",
            "error",
            "-max_alloc",
            "268435456",
            "-max_pixels",
            "67108864",
        ]);
        if command == "ffmpeg" {
            args.extend(arguments(&[
                "-nostdin",
                "-xerror",
                "-filter_threads",
                "2",
                "-threads",
                "2",
                "-codec_whitelist",
                &format!("{VIDEO_CODECS},{AUDIO_CODECS}"),
            ]));
        }
        args.extend(arguments(&["-protocol_whitelist", "fd", "-f", format]));
        if format == "mov" {
            args.extend(arguments(&[
                "-enable_drefs",
                "0",
                "-use_absolute_path",
                "0",
            ]));
        }
        args.extend(arguments(&["-i", "fd:"]));
        args.extend(suffix);
        let output = LocalCommand {
            name: command,
            args,
            env: &self.env,
            cwd,
            stdin: Stdio::from(file),
            timeout,
            failure: &format!("{command} could not read local media: {source}"),
            speech_duration: None,
        }
        .run(self.run)
        .await?;
        assert_video_input(self.folder, &self.input)?;
        Ok(output)
    }

    async fn probe(&self) -> Result<Value> {
        let output = self
            .media(
                "ffprobe",
                self.script.parent().expect("transcription script directory"),
                arguments(&[
                    "-show_entries",
                    "stream=codec_type,width,height,start_time,duration:stream_disposition=attached_pic:stream_side_data=rotation:format=start_time,duration",
                    "-of",
                    "json",
                ]),
                Duration::from_secs(30),
            )
            .await?;
        let info = serde_json::from_str(&String::from_utf8_lossy(&output))
            .map_err(|_| error(400, "Invalid metadata from ffprobe."))?;
        probe_metadata(&info, &self.input["path"])
    }

    async fn transcribe(&self, cwd: &Path, duration: f64, options: &Options<'_>) -> Result<Value> {
        let wav = cwd.join("input.wav");
        let mut args = arguments(&[
            "-map",
            "0:a:0",
            "-vn",
            "-sn",
            "-dn",
            "-map_metadata",
            "-1",
            "-af",
            "aresample=16000:async=1:first_pts=0",
            "-t",
            &duration.to_string(),
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            "-f",
            "wav",
            "-n",
        ]);
        args.push(wav.as_os_str().to_owned());
        self.media("ffmpeg", cwd, args, Duration::from_secs(600))
            .await?;
        if !has_nonzero_samples(&wav, self.run).await? {
            return Ok(json!({"model": MODEL, "duration": number(duration), "segments": []}));
        }

        let mut args = arguments(WHISPER_ARGS);
        args.extend(arguments(&[
            "--no-config",
            "--no-project",
            "--no-env-file",
            "--offline",
            "--no-python-downloads",
            "--no-build",
            "python",
            "-I",
            "-B",
        ]));
        args.extend(
            [self.script.as_os_str(), wav.as_os_str(), cwd.as_os_str()].map(OsString::from),
        );
        args.extend(arguments(&[
            "--model",
            MODEL,
            "--language",
            options.language,
            "--threads",
            "4",
        ]));
        if !options.glossary.is_empty() {
            args.push(format!("--prompt={}", options.glossary).into());
        }
        let mut env = self.env.clone();
        for name in [
            "HF_HUB_OFFLINE",
            "TRANSFORMERS_OFFLINE",
            "HF_HUB_DISABLE_TELEMETRY",
        ] {
            env.insert(name.to_owned(), "1".to_owned());
        }
        LocalCommand {
            name: "uv",
            args,
            env: &env,
            cwd,
            stdin: Stdio::null(),
            timeout: Duration::from_secs(1800),
            failure: WHISPER_FAILURE,
            speech_duration: Some(duration),
        }
        .run(self.run)
        .await?;
        assert_video_input(self.folder, &self.input)?;

        read_transcript(cwd, duration).map_err(|_| {
            error(
                400,
                "Offline transcription did not produce valid timed JSON.",
            )
        })
    }
}

fn arguments(args: &[&str]) -> Vec<OsString> {
    args.iter().map(OsString::from).collect()
}

fn probe_number(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::String(value)) if trim(value).is_empty() => 0.0,
        Some(Value::String(value)) => trim(value).parse().unwrap_or(f64::NAN),
        Some(Value::Null) => 0.0,
        Some(Value::Bool(value)) => f64::from(u8::from(*value)),
        Some(value) => value.as_f64().unwrap_or(f64::NAN),
        None => f64::NAN,
    }
}

fn probe_metadata(info: &Value, source: &Value) -> Result<Value> {
    let streams = rows(&info["streams"]);
    let video = streams
        .iter()
        .find(|stream| {
            stream["codec_type"] == "video"
                && stream["disposition"]["attached_pic"]
                    .as_f64()
                    .unwrap_or_default()
                    == 0.0
                && stream["disposition"]["attached_pic"] != true
        })
        .ok_or_else(|| error(400, "Source contains no video stream."))?;
    let dimension = |value: &Value| value.as_f64().filter(|n| *n > 0.0 && n.fract() == 0.0);
    let (Some(width), Some(height)) = (dimension(&video["width"]), dimension(&video["height"]))
    else {
        return Err(error(400, "Source video has no supported dimensions."));
    };

    let offset =
        probe_number(video.get("start_time")) - probe_number(info["format"].get("start_time"));
    let stream_end = probe_number(video.get("duration"))
        + if offset.is_finite() {
            offset.max(0.0)
        } else {
            0.0
        };
    let duration = if stream_end > 0.0 {
        stream_end
    } else {
        probe_number(info["format"].get("duration"))
    };
    check(
        duration.is_finite() && duration > 0.0 && duration <= 86_400.0,
        "Source video has no supported duration.",
    )?;
    let sideways = rows(&video["side_data_list"])
        .iter()
        .find_map(|entry| entry["rotation"].as_f64())
        .is_some_and(|rotation| (rotation % 180.0).abs() == 90.0);
    let (width, height) = if sideways {
        (height, width)
    } else {
        (width, height)
    };
    Ok(json!({
        "source": source, "duration": number(duration), "width": number(width), "height": number(height),
        "hasAudio": streams.iter().any(|stream| stream["codec_type"] == "audio")
    }))
}

async fn read_wav(file: &mut tokio::fs::File, buffer: &mut [u8]) -> Result<()> {
    file.read_exact(buffer).await.map_err(|problem| {
        if problem.kind() == ErrorKind::UnexpectedEof {
            error(400, "Invalid decoded audio.")
        } else {
            problem.into()
        }
    })?;
    Ok(())
}

// FFmpeg WAV headers can contain aligned metadata chunks. Only the PCM bytes
// participate in the digital silence check.
async fn has_nonzero_samples(path: &Path, run: &Run) -> Result<bool> {
    let mut file = tokio::fs::File::open(path).await?;
    let size = file.metadata().await?.len();
    let mut header = [0; 12];
    read_wav(&mut file, &mut header).await?;
    check(
        &header[..4] == b"RIFF" && &header[8..] == b"WAVE",
        "Invalid decoded audio.",
    )?;

    let mut offset = 12;
    while offset + 8 <= size {
        run.check()?;
        file.seek(SeekFrom::Start(offset)).await?;
        read_wav(&mut file, &mut header[..8]).await?;
        let length = u64::from(u32::from_le_bytes(header[4..8].try_into().unwrap()));
        let start = offset + 8;
        let end = start + length;
        check(end <= size, "Invalid decoded audio.")?;
        if &header[..4] == b"data" {
            let mut samples = vec![0; 256 * 1024];
            let mut remaining = length as usize;
            while remaining != 0 {
                run.check()?;
                let count = remaining.min(samples.len());
                read_wav(&mut file, &mut samples[..count]).await?;
                if samples[..count].iter().any(|&byte| byte != 0) {
                    return Ok(true);
                }
                remaining -= count;
            }
            return Ok(false);
        }
        offset = end + length % 2;
    }
    Err(error(400, "Decoded audio has no PCM data."))
}

fn read_transcript(folder: &Path, duration: f64) -> Result<Value> {
    let input = capture_video_input(folder, "transcript.json", "json")?;
    let data = read_video_json(folder, &input, MAX_TRANSCRIPT_BYTES)?;
    check(valid_transcript(&data, true), "Invalid transcript.")?;

    let latest = duration + 0.02;
    let fits = |time: &Value| time.as_f64().is_some_and(|time| time <= latest);
    let segments = rows(&data["segments"]);
    check(
        fits(&data["duration"])
            && segments.iter().all(|row| {
                fits(&row["end"]) && rows(&row["words"]).iter().all(|word| fits(&word["end"]))
            }),
        "Invalid transcript timing.",
    )?;

    let segments: Vec<Value> = segments
        .iter()
        .map(|row| {
            let mut segment = pick(row, &["start", "end", "text"]);
            segment["words"] = Value::Array(
                rows(&row["words"])
                    .iter()
                    .map(|word| pick(word, &["start", "end", "word", "p"]))
                    .collect(),
            );
            segment
        })
        .collect();
    Ok(json!({"model": MODEL, "duration": data["duration"], "segments": segments}))
}

fn cache_key(input: &Value, options: &Options<'_>, script: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&json!([
        1,
        MODEL,
        WHISPER_ARGS,
        input,
        options.language,
        options.glossary
    ]))?);
    hash.update(fs::read(script)?);
    Ok(format!("{:x}", hash.finalize()))
}

struct Receipt {
    transcript: Value,
    segments: usize,
    words: usize,
}

impl Receipt {
    fn result(self, mut metadata: Value, language: &str, reused: bool) -> Value {
        extend(
            &mut metadata,
            json!({
                "status": if self.segments == 0 { "no-speech" } else { "ready" },
                "transcript": self.transcript["path"],
                "language": language,
                "segments": self.segments,
                "words": self.words,
                "reused": reused
            }),
        );
        metadata
    }
}

fn cached_receipt(cache: &Path, key: &str, folder: &Path) -> Option<Receipt> {
    let entry = capture_video_input(cache, &format!("{key}.json"), "json").ok()?;
    let receipt = read_video_json(cache, &entry, 4096).ok()?;
    let transcript = &receipt["transcript"];
    if !allowed(&receipt, &["transcript", "segments", "words"]) || !valid_ref(transcript) {
        return None;
    }
    let count = |value: &Value, max: f64| {
        value
            .as_f64()
            .filter(|n| (0.0..=max).contains(n) && n.fract() == 0.0)
            .map(|n| n as usize)
    };
    let segments = count(&receipt["segments"], 40_000.0)?;
    let words = count(&receipt["words"], 80_000_000.0)?;

    let name = text(&transcript["path"])
        .strip_prefix(&format!("{TRANSCRIPT_DIRECTORY}/{}-", &key[..16]))?
        .strip_suffix(".json")?;
    if name.len() != 36
        || !name
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
    {
        return None;
    }
    assert_video_input(folder, transcript).ok()?;
    Some(Receipt {
        transcript: transcript.clone(),
        segments,
        words,
    })
}

fn publish(
    folder: &Path,
    cache: &Path,
    key: &str,
    input: &Value,
    transcript: &Value,
    cancel: &CancellationToken,
) -> Result<(Receipt, bool)> {
    locked(&cache.join("lock.db"), || {
        check_cancel(cancel)?;
        assert_video_input(folder, input)?;
        if let Some(receipt) = cached_receipt(cache, key, folder) {
            return Ok((receipt, true));
        }
        let cache_file = checked_path(cache, &format!("{key}.json"))?;
        let directory = TRANSCRIPT_DIRECTORY
            .split('/')
            .try_fold(folder.to_owned(), |base, name| directory(&base, name))?;
        let name = format!("{}-{}.json", &key[..16], uuid());
        write_json(&directory.join(&name), transcript)?;
        let entry = capture_video_input(folder, &format!("{TRANSCRIPT_DIRECTORY}/{name}"), "json")?;
        let segments = rows(&transcript["segments"]);
        let words = segments
            .iter()
            .flat_map(|row| rows(&row["words"]))
            .filter(|word| !trim(text(&word["word"])).is_empty())
            .count();
        let receipt = Receipt {
            transcript: entry,
            segments: segments.len(),
            words,
        };
        write_json(
            &cache_file,
            &json!({"transcript": receipt.transcript, "segments": receipt.segments, "words": receipt.words}),
        )?;
        Ok((receipt, false))
    })
}

pub async fn ingest_video(folder: &Path, args: &Value, cancel: CancellationToken) -> Result<Value> {
    ingest(folder, args, &Run::new(cancel)).await
}

pub(crate) async fn ingest(folder: &Path, args: &Value, run: &Run) -> Result<Value> {
    ingest_with(
        folder,
        args,
        run,
        plugin_root("storybench-video").join("tools/transcribe.py"),
        &runtime_env(),
    )
    .await
}

async fn ingest_with(
    folder: &Path,
    args: &Value,
    run: &Run,
    script: PathBuf,
    environment: &HashMap<String, String>,
) -> Result<Value> {
    let options = Options::parse(args)?;
    let input = capture_video_input(folder, options.source, "source")?;
    let ingest = Ingest {
        folder,
        input,
        script,
        env: local_env(environment),
        run,
    };
    let mut metadata = ingest.probe().await?;
    if !options.transcribe {
        return Ok(metadata);
    }
    if metadata["hasAudio"] != true {
        extend(
            &mut metadata,
            json!({
                "status": "no-audio", "transcript": null, "language": options.language,
                "segments": 0, "words": 0, "reused": false
            }),
        );
        return Ok(metadata);
    }

    let duration = metadata["duration"].as_f64().expect("probed duration");
    check(
        duration <= MAX_TRANSCRIPTION_SECONDS,
        "Local transcription supports sources up to two hours.",
    )?;
    let key = cache_key(&ingest.input, &options, &ingest.script)?;
    let cache = metadata_dir(folder, "ingest")?;
    if let Some(receipt) = cached_receipt(&cache, &key, folder) {
        run.check()?;
        assert_video_input(folder, &ingest.input)?;
        return Ok(receipt.result(metadata, options.language, true));
    }

    let mut temporary = tempfile::Builder::new();
    temporary.prefix("storybench-ingest-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temporary.permissions(fs::Permissions::from_mode(0o700));
    }
    let temp = temporary.tempdir_in(env::temp_dir().canonicalize()?)?;
    let result = async {
        let transcript = ingest.transcribe(temp.path(), duration, &options).await?;
        let folder = folder.to_owned();
        let cancel = run.cancel.clone();
        let (receipt, reused) = tokio::task::spawn_blocking(move || {
            publish(&folder, &cache, &key, &ingest.input, &transcript, &cancel)
        })
        .await??;
        Ok(receipt.result(metadata, options.language, reused))
    }
    .await;
    if let Err(problem) = temp.close()
        && problem.kind() != ErrorKind::NotFound
    {
        return Err(problem.into());
    }
    result
}
