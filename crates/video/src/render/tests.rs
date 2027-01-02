use super::*;
use std::sync::Arc;
use storybench_core::{status, write_json};

#[test]
fn legacy_json_number_format_and_proof_selection() {
    let value = json!([
        0.0,
        -0.0,
        100000000000000000000.0,
        1e21,
        1e-6,
        -1e-7,
        1.25,
        30
    ]);
    let mut output = String::new();
    stringify(&value, &mut output);
    assert_eq!(
        output,
        "[0,0,100000000000000000000,1e+21,0.000001,-1e-7,1.25,30]"
    );
    let cuts = vec![json!({"frames":[0,1]}), json!({"frames":[1,4]})];
    assert_eq!(
        review_frames(&cuts, 4, &json!({"fps":25})).unwrap(),
        vec![0, 2]
    );
    assert_eq!(
        review_frames(
            &cuts,
            4,
            &json!({"fps":25,"proofTimes":[0.15,0.041,0.04,0.0]})
        )
        .unwrap(),
        vec![0, 1, 3]
    );
    assert!(review_frames(&cuts, 4, &json!({"fps":25,"proofTimes":[0.16]})).is_err());
}

fn fixture() -> Result<tempfile::TempDir> {
    let folder = tempfile::tempdir()?;
    let output = std::process::Command::new("ffmpeg")
        .envs(storybench_core::runtime_env())
        .current_dir(folder.path())
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=red:s=64x64:r=25:d=2",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "camera.mp4",
        ])
        .output()?;
    check(
        output.status.success(),
        String::from_utf8_lossy(&output.stderr),
    )?;
    crate::timeline::create_video_timeline(
        folder.path(),
        "unit",
        &json!({
            "source":"camera.mp4", "segments":[{"id":"cut","src":[0,1.5]}]
        }),
    )?;
    Ok(folder)
}

#[tokio::test]
async fn cancel_when_ffmpeg_reports_activity_cleans_staging_and_allows_retry() -> Result<()> {
    let folder = fixture()?;
    let cancel = CancellationToken::new();
    let signal = cancel.clone();
    let run = Run {
        progress: Arc::new(move |value| {
            if value.is_null() {
                signal.cancel();
            }
        }),
        cancel,
    };
    let request = json!({"name":"cancelled","timeline":"unit","revision":1,"width":1920,"height":1080,"proofTimes":[]});
    let err = render_video(folder.path(), &request, &run)
        .await
        .unwrap_err();
    assert_eq!(status(&err), 499);
    assert_eq!(
        fs::read_dir(folder.path().join("Work/Video/Renders"))?.count(),
        0
    );
    assert_eq!(fs::read_dir(folder.path().join("Drafts/Video"))?.count(), 0);
    let mut request = request;
    request["width"] = json!(64);
    request["height"] = json!(64);
    let result = crate::render_video(folder.path(), &request, CancellationToken::new()).await?;
    assert_eq!(result["media"]["frames"], 45);
    Ok(())
}

#[tokio::test]
async fn rechecks_brief_and_timeline_after_rendering_before_publication() -> Result<()> {
    let folder = fixture()?;
    let path = folder.path();
    fs::write(path.join("speech.json"), r#"{"segments":[]}"#)?;
    let transcript = capture_video_input(path, "speech.json", "json")?;
    crate::timeline::create_video_timeline(
        path,
        "brief-cut",
        &json!({
            "source":"camera.mp4","transcript":"speech.json",
            "segments":[{"id":"cut","src":[0,0.5]}]
        }),
    )?;
    let file = video_metadata(path, "briefs", true)?
        .unwrap()
        .join("evidence.json");
    let brief = |revision, start| {
        json!({"format":1,"brief":"evidence","briefRevision":revision,
        "transcript":transcript,"entries":[{"kind":"private","cite":[{"start":start,"end":1.8}]}]})
    };
    let request = json!({"name":"brief-race","timeline":"brief-cut","revision":1,"width":64,"height":64,
        "brief":"evidence","proofTimes":[]});
    write_json(&file, &brief(1, 0.25))?;
    let err = crate::render_video(path, &request, CancellationToken::new())
        .await
        .unwrap_err();
    assert!(err.to_string().contains("private exclusion"), "{err}");
    write_json(&file, &brief(2, 1.0))?;
    let update = brief(3, 1.1);
    let run = Run {
        cancel: CancellationToken::new(),
        progress: Arc::new(move |value| {
            if value["message"] == "Extracting review frames" {
                write_json(&file, &update).unwrap();
            }
        }),
    };
    let err = render_video(path, &request, &run).await.unwrap_err();
    assert_eq!(status(&err), 409);
    assert!(
        err.to_string().contains("brief changed during rendering"),
        "{err}"
    );
    assert!(!path.join("Drafts/Video/brief-race.mp4").exists());
    assert!(!path.join("Work/Video/Renders/brief-race").exists());

    let saved = path.join(".storybench-video/timelines/brief-cut/1.json");
    let mut timeline = load_video_timeline(path, "brief-cut", Some(1))?;
    timeline["segments"][0]["detail"] = json!("Edited during rendering");
    let run = Run {
        cancel: CancellationToken::new(),
        progress: Arc::new(move |value| {
            if value["message"] == "Extracting review frames" {
                write_json(&saved, &timeline).unwrap();
            }
        }),
    };
    let err = render_video(path, &request, &run).await.unwrap_err();
    assert!(
        err.to_string().contains("timeline revision changed"),
        "{err}"
    );
    let result = crate::render_video(path, &request, CancellationToken::new()).await?;
    assert_eq!(result["brief"], "evidence");
    assert_eq!(
        read_video_render_manifest(path, "brief-race")?["briefRevision"],
        3
    );
    Ok(())
}
