use super::*;

const VALID_TRANSCRIPT: &str = r#"{
    "audio": "private path",
    "model": "large-v3-turbo",
    "duration": 2,
    "segments": [{
        "id": 0, "start": 0.2, "end": 0.8, "text": "synthetic phrase",
        "words": [
            {"word": "synthetic", "start": 0.2, "end": 0.4, "p": 0.9, "extra": true},
            {"word": "phrase", "start": 0.45, "end": 0.8, "p": 0.9},
            {"word": " \ufeff", "start": 0.8, "end": 0.8, "p": 1}
        ]
    }]
}"#;

#[test]
fn options_match_strict_schema_and_javascript_whitespace() {
    let source = json!({"source": "Source/tone.mp4"});
    let options = Options::parse(&source).unwrap();
    assert!(!options.transcribe);
    assert_eq!(options.language, "en");
    assert_eq!(options.glossary, "");

    let mut args = source.clone();
    args["glossary"] = json!("\u{feff} phrase \u{85}");
    assert_eq!(Options::parse(&args).unwrap().glossary, "phrase \u{85}");
    args["glossary"] = json!("😀".repeat(1000));
    assert!(Options::parse(&args).is_ok());
    args["glossary"] = json!("😀".repeat(1001));
    assert!(Options::parse(&args).is_err());
    for (field, invalid) in [
        ("source", json!("../clip.mp4")),
        ("source", Value::Null),
        ("transcribe", json!("true")),
        ("language", json!("--offline")),
        ("language", json!("EN")),
        ("language", Value::Null),
        ("glossary", json!("name\0")),
        ("glossary", Value::Null),
        ("unknown", json!(false)),
    ] {
        let mut args = source.clone();
        args[field] = invalid;
        assert!(Options::parse(&args).is_err(), "{args}");
    }
}

#[test]
fn probe_accounts_for_stream_offset_rotation_and_cover_art() {
    let source = json!("Source/multi.mp4");
    let mut probe = json!({
        "streams": [
            {"codec_type": "video", "disposition": {"attached_pic": 1}},
            {"codec_type": "audio"},
            {"codec_type": "video", "width": 96, "height": 64,
             "start_time": "1.25", "duration": "2.0",
             "side_data_list": [{"rotation": "not a number"}, {"rotation": -90}]}
        ],
        "format": {"start_time": "0.5", "duration": "6.0"}
    });
    let metadata = probe_metadata(&probe, &source).unwrap();
    assert_eq!(
        metadata,
        json!({"source": source, "width": 64, "height": 96, "duration": 2.75, "hasAudio": true})
    );
    probe["streams"][2]["duration"] = json!("N/A");
    assert_eq!(probe_metadata(&probe, &source).unwrap()["duration"], 6);
    probe["format"]["duration"] = json!("86400.1");
    assert!(
        probe_metadata(&probe, &source)
            .unwrap_err()
            .to_string()
            .contains("duration")
    );
    probe["streams"][2]["width"] = json!(0);
    assert!(
        probe_metadata(&probe, &source)
            .unwrap_err()
            .to_string()
            .contains("dimensions")
    );
    probe["streams"].as_array_mut().unwrap().pop();
    assert!(
        probe_metadata(&probe, &source)
            .unwrap_err()
            .to_string()
            .contains("no video stream")
    );
}

#[test]
fn strict_transcript_bounds_timing_and_removes_private_fields() -> Result<()> {
    let temporary = tempfile::tempdir()?;
    let path = temporary.path().join("transcript.json");
    fs::write(&path, VALID_TRANSCRIPT)?;
    let saved = read_transcript(temporary.path(), 2.0)?;
    assert!(saved.get("audio").is_none());
    assert!(saved["segments"][0].get("id").is_none());
    assert!(saved["segments"][0]["words"][0].get("extra").is_none());
    assert_eq!(saved["segments"][0]["words"].as_array().unwrap().len(), 3);

    for (pointer, invalid) in [
        ("/duration", json!(2.021)),
        ("/model", json!("other")),
        ("/segments/0/end", json!(2.021)),
        ("/segments/0/start", json!(1)),
        ("/segments/0/words/0/end", json!(2.021)),
        ("/segments/0/words/0/p", json!(1.01)),
        ("/segments/0/words", Value::Null),
    ] {
        let mut damaged: Value = serde_json::from_str(VALID_TRANSCRIPT)?;
        *damaged.pointer_mut(pointer).unwrap() = invalid;
        write_json(&path, &damaged)?;
        assert!(read_transcript(temporary.path(), 2.0).is_err(), "{pointer}");
    }
    fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .set_len(MAX_TRANSCRIPT_BYTES + 1)?;
    assert!(read_transcript(temporary.path(), 2.0).is_err());
    Ok(())
}

#[test]
fn cache_key_and_receipt_match_the_legacy_format() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let script = temp.path().join("transcribe.py");
    fs::write(&script, "# fixture plugin\n")?;
    let source = json!({"path": "Source/exemple.mp4", "fingerprint": "1/2/3/4/5/1"});
    let args = json!({"source": source["path"], "language": "fr", "glossary": " Mélanie "});
    let key = cache_key(&source, &Options::parse(&args)?, &script)?;
    assert_eq!(
        key,
        "65a65e2d2bb2d3a00da7acd81667ddd2b068519429e9083c6dbd4fd4478c6dd7"
    );

    let folder = temp.path();
    let cache = metadata_dir(folder, "ingest")?;
    fs::create_dir_all(folder.join(TRANSCRIPT_DIRECTORY))?;
    let name = "00000000-0000-0000-0000-000000000000.json";
    let intended = format!("{TRANSCRIPT_DIRECTORY}/{}-{name}", &key[..16]);
    let foreign = format!("{TRANSCRIPT_DIRECTORY}/ffffffffffffffff-{name}");
    for path in [&intended, &foreign] {
        fs::write(folder.join(path), VALID_TRANSCRIPT)?;
    }
    let receipt_file = cache.join(format!("{key}.json"));
    let transcript = capture_video_input(folder, &intended, "json")?;
    let valid = json!({"transcript": transcript, "segments": 1, "words": 2});
    write_json(&receipt_file, &valid)?;
    assert_eq!(
        cached_receipt(&cache, &key, folder).unwrap().transcript,
        transcript
    );

    for (field, invalid) in [
        ("transcript", capture_video_input(folder, &foreign, "json")?),
        ("segments", json!(40001)),
        ("words", json!(1.5)),
        ("extra", Value::Null),
    ] {
        let mut receipt = valid.clone();
        receipt[field] = invalid;
        write_json(&receipt_file, &receipt)?;
        assert!(cached_receipt(&cache, &key, folder).is_none());
    }
    Ok(())
}

#[tokio::test]
async fn wav_silence_ignores_metadata_and_checks_chunks_and_cancellation() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("test.wav");
    let run = Run::new(CancellationToken::new());
    let mut wav = b"RIFF\x1c\x00\x00\x00WAVELIST\x03\x00\x00\x00abc\x00".to_vec();
    fs::write(&path, &wav)?;
    assert_eq!(
        has_nonzero_samples(&path, &run)
            .await
            .unwrap_err()
            .to_string(),
        "Decoded audio has no PCM data."
    );
    wav.extend_from_slice(b"data\x04\x00\x00\x00\x00\x00\x00\x00");
    fs::write(&path, &wav)?;
    assert!(!has_nonzero_samples(&path, &run).await?);
    *wav.last_mut().unwrap() = 1;
    fs::write(&path, &wav)?;
    assert!(has_nonzero_samples(&path, &run).await?);
    run.cancel.cancel();
    assert_eq!(
        storybench_core::status(&has_nonzero_samples(&path, &run).await.unwrap_err()),
        499
    );

    wav.pop();
    fs::write(&path, &wav)?;
    let run = Run::new(CancellationToken::new());
    assert_eq!(
        has_nonzero_samples(&path, &run)
            .await
            .unwrap_err()
            .to_string(),
        "Invalid decoded audio."
    );
    Ok(())
}

#[cfg(unix)]
mod native {
    use super::*;
    use std::{
        os::unix::fs::PermissionsExt,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
    };

    const SOURCE: &str = "Source/synthetic.mp4";

    struct Fixture {
        root: tempfile::TempDir,
        folder: PathBuf,
        script: PathBuf,
        environment: HashMap<String, String>,
    }

    impl Fixture {
        async fn tone() -> Result<Self> {
            let root = tempfile::tempdir()?;
            let folder = root.path().join("production");
            fs::create_dir_all(folder.join("Source"))?;
            let script = root.path().join("transcribe.py");
            fs::write(&script, "# fixture plugin fingerprint")?;

            let environment = runtime_env();
            let output = tokio::time::timeout(
                Duration::from_secs(30),
                tokio::process::Command::new("ffmpeg")
                    .env_clear()
                    .envs(&environment)
                    .kill_on_drop(true)
                    .args([
                        "-v",
                        "error",
                        "-nostdin",
                        "-f",
                        "lavfi",
                        "-i",
                        "testsrc2=s=96x64:r=10:d=2",
                        "-f",
                        "lavfi",
                        "-i",
                        "sine=d=2:sample_rate=16000",
                        "-c:v",
                        "libx264",
                        "-c:a",
                        "aac",
                        "-threads",
                        "2",
                        "-t",
                        "2",
                    ])
                    .arg(folder.join(SOURCE))
                    .output(),
            )
            .await??;
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );

            let mut environment = environment;
            let path = env::join_paths(
                [root.path().to_owned(), PathBuf::from("relative")]
                    .into_iter()
                    .chain(env::split_paths(&environment["PATH"])),
            )?;
            environment.insert("PATH".into(), path.into_string().unwrap());
            environment.insert("HOME".into(), root.path().to_string_lossy().into_owned());
            environment.insert(
                "PYTHONPATH".into(),
                root.path().to_string_lossy().into_owned(),
            );
            environment.insert(
                "UV_CONFIG_FILE".into(),
                root.path().join("uv.toml").to_string_lossy().into_owned(),
            );
            Ok(Self {
                root,
                folder,
                script,
                environment,
            })
        }

        fn uv(&self, script: &str) -> Result<()> {
            let path = self.root.path().join("uv");
            fs::write(&path, format!("#!/bin/sh\nset -eu\n{script}\n"))?;
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            Ok(())
        }

        async fn ingest(&self, args: &Value, run: &Run) -> Result<Value> {
            ingest_with(
                &self.folder,
                args,
                run,
                self.script.clone(),
                &self.environment,
            )
            .await
        }
    }

    #[tokio::test]
    async fn concurrent_transcription_publishes_one_canonical_receipt_and_reports_progress()
    -> Result<()> {
        let fixture = Fixture::tone().await?;
        fixture.uv(&format!(
            r#"test -z "${{PYTHONPATH:-}}${{UV_CONFIG_FILE:-}}"
test "$HF_HUB_OFFLINE$TRANSFORMERS_OFFLINE$HF_HUB_DISABLE_TELEMETRY" = 111
case ":$PATH:" in *:relative:*) exit 7 ;; esac
touch "$HOME/ready-${{PWD##*/}}"
both_ready() {{
    set -- "$HOME"/ready-*
    [ "$#" -ge 2 ]
}}
while ! both_ready; do sleep 0.01; done
printf '%s\n' "$@" > "$HOME/args-${{PWD##*/}}"
printf '%s\n' "$PWD" > "$HOME/cwd-${{PWD##*/}}"
printf 'setup\n\r00:00.2 / ' >&2
sleep 0.02
printf '00:02.0\r00:00.2 / 00:02.0\r00:00.1 / 00:02.0\r00:10.0 / 00:02.0\r00:00.8 / 00:02.0' >&2
cat > transcript.json <<'TRANSCRIPT'
{VALID_TRANSCRIPT}
TRANSCRIPT"#,
        ))?;

        let progress = Arc::new(AtomicUsize::new(0));
        let run = {
            let progress = Arc::clone(&progress);
            Run {
                cancel: CancellationToken::new(),
                progress: Arc::new(move |update| {
                    assert!(update.is_null());
                    progress.fetch_add(1, Ordering::Relaxed);
                }),
            }
        };
        let request =
            json!({"source": SOURCE, "transcribe": true, "glossary": "  --literal glossary $()  "});
        let (first, second) = tokio::time::timeout(Duration::from_secs(15), async {
            tokio::join!(
                fixture.ingest(&request, &run),
                fixture.ingest(&request, &run)
            )
        })
        .await?;
        let (first, second) = (first?, second?);
        assert_eq!(progress.load(Ordering::Relaxed), 4);
        let fresh = if first["reused"] == false {
            &first
        } else {
            &second
        };
        let reused = if first["reused"] == true {
            &first
        } else {
            &second
        };
        assert_eq!(
            *fresh,
            json!({
                "source": SOURCE, "duration": 2, "width": 96, "height": 64, "hasAudio": true,
                "status": "ready", "transcript": fresh["transcript"], "language": "en",
                "segments": 1, "words": 2, "reused": false
            })
        );
        assert_eq!(reused["reused"], true);
        assert_eq!(reused["transcript"], fresh["transcript"]);
        assert_eq!(
            fs::read_dir(fixture.folder.join(TRANSCRIPT_DIRECTORY))?.count(),
            1
        );
        assert!(!fresh.to_string().contains("synthetic phrase"));

        let transcript = fixture.folder.join(fresh["transcript"].as_str().unwrap());
        let published: Value = serde_json::from_slice(&fs::read(transcript)?)?;
        assert!(published.get("audio").is_none());
        let mut logs = 0;
        for entry in fs::read_dir(fixture.root.path())? {
            let path = entry?.path();
            let name = path.file_name().unwrap().to_string_lossy();
            if name.starts_with("args-") {
                logs += 1;
                let args = fs::read_to_string(path.clone())?;
                for expected in [
                    "--offline",
                    "--no-config",
                    "--no-env-file",
                    "--no-project",
                    "--no-build",
                    "--no-python-downloads",
                    "3.12",
                    "-I",
                    "-B",
                    "--prompt=--literal glossary $()",
                ] {
                    assert!(
                        args.lines().any(|arg| arg == expected),
                        "{expected}: {args}"
                    );
                }
            } else if name.starts_with("cwd-") {
                let cwd = PathBuf::from(fs::read_to_string(&path)?.trim());
                assert!(
                    cwd.file_name()
                        .unwrap()
                        .to_string_lossy()
                        .starts_with("storybench-ingest-")
                );
                assert!(
                    !cwd.exists(),
                    "temporary audio was left in {}",
                    cwd.display()
                );
            }
        }
        assert_eq!(logs, 2);

        let equivalent =
            json!({"source": SOURCE, "transcribe": true, "glossary": "--literal glossary $()"});
        assert_eq!(
            fixture.ingest(&equivalent, &run).await?["transcript"],
            fresh["transcript"]
        );

        fs::write(&fixture.script, "# changed plugin fingerprint")?;
        fixture.uv(&format!(
            "cat > transcript.json <<'END'\n{VALID_TRANSCRIPT}\nEND"
        ))?;
        let updated = fixture.ingest(&request, &run).await?;
        assert_eq!(updated["reused"], false);
        assert_ne!(updated["transcript"], fresh["transcript"]);
        Ok(())
    }

    #[tokio::test]
    async fn transcription_errors_and_cancel_clean_up_without_publication() -> Result<()> {
        let fixture = Fixture::tone().await?;
        let request = json!({"source": SOURCE, "transcribe": true});
        let run = Run::new(CancellationToken::new());
        fixture.uv("printf '%s\n' \"$PWD\" > \"$HOME/cwd\"\nprintf '{broken' > transcript.json")?;
        let err = fixture.ingest(&request, &run).await.unwrap_err();
        assert_eq!(
            err.to_string(),
            "Offline transcription did not produce valid timed JSON."
        );
        let cwd = fs::read_to_string(fixture.root.path().join("cwd"))?;
        assert!(!Path::new(cwd.trim()).exists());
        assert!(!fixture.folder.join("Work").exists());

        fixture.uv("exit 7")?;
        assert_eq!(
            fixture
                .ingest(&request, &run)
                .await
                .unwrap_err()
                .to_string(),
            WHISPER_FAILURE
        );
        assert!(!fixture.folder.join("Work").exists());

        fixture.uv("printf '%s\n' \"$PWD\" > \"$HOME/cwd\"\nprintf '\r00:00.2 / 00:02.0' >&2\nexec sleep 60")?;
        let cancel = CancellationToken::new();
        let run = Run {
            cancel: cancel.clone(),
            progress: Arc::new(move |_| cancel.cancel()),
        };
        let err = tokio::time::timeout(Duration::from_secs(5), fixture.ingest(&request, &run))
            .await?
            .unwrap_err();
        assert_eq!(storybench_core::status(&err), 499);
        let cwd = fs::read_to_string(fixture.root.path().join("cwd"))?;
        assert!(!Path::new(cwd.trim()).exists());
        assert!(!fixture.folder.join("Work").exists());

        let run = Run::new(CancellationToken::new());
        fixture.uv(&format!(
            "touch -t 197001020000 \"$HOME/production/{SOURCE}\"\ncat > transcript.json <<'END'\n{VALID_TRANSCRIPT}\nEND"
        ))?;
        let err = fixture.ingest(&request, &run).await.unwrap_err();
        assert_eq!(storybench_core::status(&err), 409);
        assert!(err.to_string().contains("Video input changed"));
        assert!(!fixture.folder.join("Work").exists());
        Ok(())
    }

    #[tokio::test]
    async fn local_command_reports_timeout_output_overflow_and_missing_tool() -> Result<()> {
        let temporary = tempfile::tempdir()?;
        let env = local_env(&runtime_env());
        let run = Run::new(CancellationToken::new());
        let shell = |script, timeout| LocalCommand {
            name: "sh",
            args: arguments(&["-c", script]),
            env: &env,
            cwd: temporary.path(),
            stdin: Stdio::null(),
            timeout,
            failure: "test process failed",
            speech_duration: None,
        };
        let err = shell("exec sleep 60", Duration::from_millis(100))
            .run(&run)
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "sh timed out during video ingestion.");

        let err = shell(
            "i=0; while [ \"$i\" -lt 20000 ]; do printf '1234567890'; i=$((i + 1)); done",
            Duration::from_secs(5),
        )
        .run(&run)
        .await
        .unwrap_err();
        assert_eq!(
            err.to_string(),
            "Video ingestion command returned too much data."
        );

        let mut missing = shell("", Duration::from_secs(1));
        missing.name = "storybench-no-such-fixture-command";
        assert!(
            missing
                .run(&run)
                .await
                .unwrap_err()
                .to_string()
                .contains("Install Storybench production tools")
        );
        Ok(())
    }
}
