use std::{fs, path::PathBuf, time::Duration};

use serde_json::json;
use storybench_core::{Result, runtime_env, status};
use storybench_video::{capture_video_input, ingest_video, query_video_transcript};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

const SOURCE: &str = "Source/synthetic.mp4";

async fn fixture(audio: Option<&str>) -> Result<(TempDir, PathBuf)> {
    let temp = tempfile::tempdir()?;
    let folder = temp.path().join("production");
    fs::create_dir_all(folder.join("Source"))?;
    let mut ffmpeg = tokio::process::Command::new("ffmpeg");
    ffmpeg
        .env_clear()
        .envs(runtime_env())
        .kill_on_drop(true)
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=96x64:r=10:d=2",
        ]);
    if let Some(audio) = audio {
        ffmpeg.args(["-f", "lavfi", "-i", audio, "-c:a", "aac"]);
    }
    let output = tokio::time::timeout(
        Duration::from_secs(30),
        ffmpeg
            .args(["-c:v", "libx264", "-threads", "2", "-t", "2"])
            .arg(folder.join(SOURCE))
            .output(),
    )
    .await??;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok((temp, folder))
}

#[tokio::test]
async fn ingest_probes_and_reports_missing_audio_without_writes() -> Result<()> {
    let (_temp, folder) = fixture(None).await?;
    let cancel = CancellationToken::new();
    let result = ingest_video(&folder, &json!({"source": SOURCE}), cancel.clone()).await?;
    assert_eq!(
        result,
        json!({"source": SOURCE, "duration": 2, "width": 96, "height": 64, "hasAudio": false})
    );
    let result = ingest_video(
        &folder,
        &json!({"source": SOURCE, "transcribe": true}),
        cancel.clone(),
    )
    .await?;
    assert_eq!(
        result,
        json!({
            "source": SOURCE, "duration": 2, "width": 96, "height": 64, "hasAudio": false,
            "status": "no-audio", "transcript": null, "language": "en", "segments": 0, "words": 0, "reused": false
        })
    );
    assert!(!folder.join(".storybench-video").exists());
    assert!(!folder.join("Work").exists());
    cancel.cancel();
    let err = ingest_video(&folder, &json!({"source": SOURCE}), cancel)
        .await
        .unwrap_err();
    assert_eq!(status(&err), 499);
    Ok(())
}

#[tokio::test]
async fn ingest_reuses_silence_and_recovers_edited_and_stale_receipts() -> Result<()> {
    let (_temp, folder) = fixture(Some("anullsrc=r=16000:cl=mono")).await?;
    let cancel = CancellationToken::new();
    let args = json!({"source": SOURCE, "transcribe": true});
    let first = ingest_video(&folder, &args, cancel.clone()).await?;
    assert_eq!(
        first,
        json!({
            "source": SOURCE, "duration": 2, "width": 96, "height": 64, "hasAudio": true,
            "status": "no-speech", "transcript": first["transcript"], "language": "en",
            "segments": 0, "words": 0, "reused": false
        })
    );
    let relative = first["transcript"].as_str().unwrap();
    assert!(relative.starts_with("Work/Video/Transcripts/"));
    let entry = capture_video_input(&folder, relative, "json")?;
    assert_eq!(
        query_video_transcript(&folder, &entry, &json!({}))?["total"],
        0
    );
    let mut cached = first.clone();
    cached["reused"] = json!(true);
    assert_eq!(ingest_video(&folder, &args, cancel.clone()).await?, cached);

    let mut french = args.clone();
    french["language"] = json!("fr");
    let changed_language = ingest_video(&folder, &french, cancel.clone()).await?;
    assert_eq!(changed_language["language"], "fr");
    assert_ne!(changed_language["transcript"], first["transcript"]);

    let edited = folder.join(relative);
    fs::write(&edited, br#"{"userEdit":true}"#)?;
    let recovered = ingest_video(&folder, &args, cancel.clone()).await?;
    assert_eq!(recovered["reused"], false);
    assert_ne!(recovered["transcript"], relative);
    assert_eq!(fs::read(&edited)?, br#"{"userEdit":true}"#);

    fs::File::options()
        .write(true)
        .open(folder.join(SOURCE))?
        .set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(20_000))?;
    let updated = ingest_video(&folder, &args, cancel.clone()).await?;
    assert_eq!(updated["reused"], false);
    assert_ne!(updated["transcript"], recovered["transcript"]);
    let receipt_dir = folder.join(".storybench-video/ingest");
    let key_prefix = updated["transcript"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .split('-')
        .next()
        .unwrap();
    let receipt = fs::read_dir(receipt_dir)?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .find(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(key_prefix)
        })
        .unwrap();
    fs::write(receipt, "{broken")?;
    let regenerated = ingest_video(&folder, &args, cancel).await?;
    assert_eq!(regenerated["reused"], false);
    assert_ne!(regenerated["transcript"], updated["transcript"]);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn ingest_rejects_unsafe_paths_and_leaves_existing_directories_alone() -> Result<()> {
    use std::os::unix::fs::symlink;

    let (temp, folder) = fixture(Some("anullsrc=r=16000:cl=mono")).await?;
    let outside = temp.path().join("outside");
    fs::create_dir(&outside)?;
    fs::copy(folder.join(SOURCE), outside.join("hidden.mp4"))?;
    symlink(&outside, folder.join("Linked"))?;
    for (args, message) in [
        (
            json!({"source": "../outside/hidden.mp4"}),
            "project-relative",
        ),
        (json!({"source": "Linked/hidden.mp4"}), "symbolic link"),
        (json!({"source": "Source/playlist.m3u8"}), "Use an MP4"),
        (json!({"source": SOURCE, "language": "--offline"}), "format"),
    ] {
        let err = ingest_video(&folder, &args, CancellationToken::new())
            .await
            .unwrap_err();
        assert!(err.to_string().contains(message), "{err}");
    }
    symlink(&outside, folder.join("Work"))?;
    let err = ingest_video(
        &folder,
        &json!({"source": SOURCE, "transcribe": true}),
        CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert!(
        err.to_string().contains("Expected a real directory"),
        "{err}"
    );
    assert_eq!(fs::read_dir(outside)?.count(), 1);
    Ok(())
}
