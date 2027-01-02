use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use std::process::Command;
use storybench_core::{Result, status, write_json};
use storybench_video::{
    create_video_timeline, edit_video_timeline, read_video_render_manifest, render_video,
    verify_video_render,
};
use tokio_util::sync::CancellationToken;

fn ffmpeg(folder: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let output = Command::new("ffmpeg")
        .envs(storybench_core::runtime_env())
        .current_dir(folder)
        .args(["-v", "error", "-filter_complex_threads", "2"])
        .args(args)
        .output()?;
    anyhow::ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(output.stdout)
}

fn fixture() -> Result<tempfile::TempDir> {
    let folder = tempfile::tempdir()?;
    let path = folder.path();
    ffmpeg(
        path,
        &[
            "-f",
            "lavfi",
            "-i",
            "color=red:s=160x180:d=1:r=25",
            "-f",
            "lavfi",
            "-i",
            "color=lime:s=160x180:d=1:r=25",
            "-f",
            "lavfi",
            "-i",
            "color=blue:s=160x180:d=1:r=25",
            "-f",
            "lavfi",
            "-i",
            "color=yellow:s=160x180:d=1:r=25",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=400:duration=2:sample_rate=48000",
            "-filter_complex",
            "[0:v][1:v]hstack[a];[2:v][3:v]hstack[b];[a][b]concat=n=2:v=1:a=0[v]",
            "-map",
            "[v]",
            "-map",
            "4:a:0",
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-c:a",
            "aac",
            "-metadata",
            "comment=private source note",
            "camera.mp4",
        ],
    )?;
    ffmpeg(
        path,
        &[
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=830:duration=2:sample_rate=48000",
            "narration.wav",
        ],
    )?;
    create_video_timeline(
        path,
        "rough-cut",
        &json!({
            "source":"camera.mp4","audio":"narration.wav","segments":[
                {"id":"later","src":[1.23,1.92],"visual":"Review private corner"},
                {"id":"earlier","src":[0.2,0.83]}]
        }),
    )?;
    Ok(folder)
}

fn request(name: &str, overrides: Value) -> Value {
    let mut defaults =
        json!({"timeline":"rough-cut","revision":1,"name":name,"width":320,"height":180,"fps":25});
    defaults
        .as_object_mut()
        .unwrap()
        .extend(overrides.as_object().unwrap().clone());
    defaults
}

async fn render(folder: &Path, settings: &Value) -> Result<Value> {
    render_video(folder, settings, CancellationToken::new()).await
}

async fn verify(folder: &Path, name: &str) -> Result<Value> {
    verify_video_render(folder, name, CancellationToken::new()).await
}

fn cache(folder: &Path) -> std::path::PathBuf {
    folder.join(".storybench-video/render-parts")
}

fn label(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn rgb(folder: &Path, file: &str, width: usize) -> Result<impl Fn(usize, usize) -> [u8; 3]> {
    let data = ffmpeg(
        folder,
        &[
            "-i",
            file,
            "-frames:v",
            "1",
            "-pix_fmt",
            "rgb24",
            "-threads",
            "1",
            "-f",
            "rawvideo",
            "-",
        ],
    )?;
    Ok(move |x, y| {
        let start = (y * width + x) * 3;
        data[start..start + 3].try_into().unwrap()
    })
}

fn audio(folder: &Path, file: &str, offset: &str) -> Result<(f64, f64)> {
    let data = ffmpeg(
        folder,
        &[
            "-ss", offset, "-i", file, "-t", "0.2", "-vn", "-ac", "1", "-f", "s16le", "-",
        ],
    )?;
    let samples = data
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| i16::from_le_bytes(*pair))
        .collect::<Vec<_>>();
    let energy: f64 = samples
        .iter()
        .map(|&sample| f64::from(sample).powi(2))
        .sum();
    let crossings = samples
        .windows(2)
        .filter(|pair| pair[0] < 0 && pair[1] >= 0)
        .count();
    Ok((
        (energy / samples.len() as f64).sqrt(),
        crossings as f64 / 0.2,
    ))
}

#[tokio::test]
async fn portrait_render_uses_reordered_trims_privacy_and_alternate_audio() -> Result<()> {
    let folder = fixture()?;
    let path = folder.path();
    let original = fs::read(path.join("camera.mp4"))?;
    let settings = request(
        "portrait-v1",
        json!({
            "width":180,"height":320,"audio":"alternate","proofTimes":[0.32,0.68],
            "layouts":[{"segment":"later","masks":[{"x":0,"y":0,"width":100,"height":90}]},
                {"segment":"earlier","crop":{"x":0,"y":0,"width":160,"height":180},"mute":true}]
        }),
    );
    let draft = render(path, &settings).await?;
    assert_eq!(draft["path"], "Drafts/Video/portrait-v1.mp4");
    assert_eq!(
        draft["media"],
        json!({"width":180,"height":320,"fps":25,"frames":33,"duration":1.32,
        "videoCodec":"h264","audioCodec":"aac","audioSampleRate":48000})
    );
    assert_eq!(draft["audio"], "alternate");
    assert_eq!(draft["visualGuidance"], json!(["later"]));
    let first = rgb(path, label(&draft["proofs"][0]["path"]), 180)?;
    assert!(first(25, 30).iter().all(|&n| n < 20));
    assert!(first(25, 130).iter().all(|&n| n < 20));
    assert!(first(25, 180)[2] > 220);
    assert!(first(155, 150)[0] > 220 && first(155, 150)[1] > 220);
    let second = rgb(path, label(&draft["proofs"][1]["path"]), 180)?;
    assert!(second(170, 150)[0] > 220 && second(170, 150)[1] < 30);
    let movie = label(&draft["path"]);
    let (rms, frequency) = audio(path, movie, "0.2")?;
    assert!(
        rms > 100.0 && (frequency - 830.0).abs() <= 10.0,
        "{rms} rms, {frequency} Hz"
    );
    assert!(audio(path, movie, "0.9")?.0 < 5.0);
    assert_eq!(verify(path, "portrait-v1").await?, draft);
    assert_eq!(fs::read(path.join("camera.mp4"))?, original);
    assert_eq!(status(&render(path, &settings).await.unwrap_err()), 409);
    fs::write(path.join(label(&draft["proofs"][0]["path"])), "changed")?;
    assert!(
        verify(path, "portrait-v1")
            .await
            .unwrap_err()
            .to_string()
            .contains("proof changed")
    );
    fs::write(path.join(movie), "changed")?;
    assert!(
        verify(path, "portrait-v1")
            .await
            .unwrap_err()
            .to_string()
            .contains("Rendered video changed")
    );
    Ok(())
}

#[tokio::test]
async fn confines_inputs_detects_staleness_and_serializes_duplicate_publication() -> Result<()> {
    let folder = fixture()?;
    let path = folder.path();
    let err = render(path, &request("../escape", json!({})))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("pattern"), "{err}");
    let err = render(
        path,
        &request(
            "bad-layout",
            json!({"layouts":[
        {"segment":"later","crop":{"x":300,"y":0,"width":21,"height":100}}]}),
        ),
    )
    .await
    .unwrap_err();
    assert!(
        err.to_string().contains("exceeds the oriented source"),
        "{err}"
    );
    #[cfg(unix)]
    {
        let outside = tempfile::tempdir()?;
        std::os::unix::fs::symlink(outside.path(), path.join("Work"))?;
        let err = render(path, &request("escape", json!({})))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("symbolic link"), "{err}");
        assert_eq!(fs::read_dir(outside.path())?.count(), 0);
        fs::remove_file(path.join("Work"))?;
    }
    fs::write(
        path.join("playlist.mp4"),
        "ffconcat version 1.0\nfile 'camera.mp4'\n",
    )?;
    create_video_timeline(
        path,
        "playlist",
        &json!({"source":"playlist.mp4","segments":[{"src":[0,0.5]}]}),
    )?;
    let error = render(path, &request("false-mp4", json!({"timeline":"playlist"})))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("ffprobe failed"), "{error}");

    let settings = request("race", json!({"proofTimes":[]}));
    let (first, second) = tokio::join!(render(path, &settings), render(path, &settings));
    let error = match (first, second) {
        (Ok(_), Err(error)) | (Err(error), Ok(_)) => error,
        other => panic!("expected exactly one published draft, got {other:?}"),
    };
    assert_eq!(status(&error), 409);
    assert!(error.to_string().contains("Choose a new render name"));
    let draft = verify(path, "race").await?;
    assert_eq!(draft["media"]["frames"], 33);
    assert!((audio(path, label(&draft["path"]), "0.2")?.1 - 400.0).abs() <= 10.0);
    let warm = render(path, &request("after-race", json!({"proofTimes":[]}))).await?;
    assert_eq!(warm["reuse"], json!({"encoded":0,"reused":2,"total":2}));
    fs::remove_dir_all(cache(path))?;
    fs::write(cache(path), "cache unavailable")?;
    let cold = render(path, &request("uncached", json!({"proofTimes": []}))).await?;
    assert_eq!(
        cold["reuse"],
        json!({"encoded": 2, "reused": 0, "total": 2})
    );
    assert_eq!(cold["sha256"], draft["sha256"]);
    assert_eq!(fs::read_to_string(cache(path))?, "cache unavailable");
    fs::write(path.join("camera.mp4"), "changed")?;
    assert!(
        verify(path, "race")
            .await
            .unwrap_err()
            .to_string()
            .contains("input changed")
    );
    assert!(
        render(path, &request("stale", json!({})))
            .await
            .unwrap_err()
            .to_string()
            .contains("input changed")
    );
    Ok(())
}

#[tokio::test]
async fn picture_inserts_are_silent_but_replaced_source_pictures_keep_narration() -> Result<()> {
    let folder = fixture()?;
    let path = folder.path();
    create_video_timeline(
        path,
        "cards",
        &json!({"source":"camera.mp4","segments":[
            {"id":"intro","src":[0,0.6]},{"id":"title","duration":0.6,"visual":"Card"},{"id":"graph","src":[1,1.6],"visual":"Chart"}
        ]}),
    )?;
    let mut settings = request("with-cards", json!({"timeline":"cards"}));
    assert!(
        render(path, &settings)
            .await
            .unwrap_err()
            .to_string()
            .contains("PNG in layouts[].picture for timed insert title")
    );
    ffmpeg(
        path,
        &[
            "-f",
            "lavfi",
            "-i",
            "color=magenta:s=320x180",
            "-frames:v",
            "1",
            "-threads",
            "1",
            "card.png",
        ],
    )?;
    settings["layouts"] =
        json!([{"segment":"title","picture":"card.png"},{"segment":"graph","picture":"card.png"}]);
    let draft = render(path, &settings).await?;
    assert_eq!(draft["media"]["frames"], 45);
    for proof in &draft["proofs"].as_array().unwrap()[1..] {
        let [r, g, b] = rgb(path, label(&proof["path"]), 320)?(50, 50);
        assert!(r > 220 && b > 220 && g < 20);
    }
    let movie = label(&draft["path"]);
    assert!(audio(path, movie, "0.8")?.0 < 5.0);
    assert!((audio(path, movie, "1.4")?.1 - 400.0).abs() <= 10.0);
    assert_eq!(verify(path, "with-cards").await?, draft);
    let revision = edit_video_timeline(
        path,
        "cards",
        &json!({"baseRevision":1,"edits":[
        {"op":"update","id":"graph","patch":{"visual":"Chart, revised label"}}]}),
    )?;
    let mut warm = json!({"timeline":"cards","revision":revision["revision"],"name":"still-cards",
        "inheritFrom":"with-cards","proofTimes":[]});
    let inherited = render(path, &warm).await?;
    assert_eq!(
        inherited["reuse"],
        json!({"encoded":0,"reused":3,"total":3})
    );
    assert_eq!(inherited["sha256"], draft["sha256"]);
    ffmpeg(
        path,
        &[
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=cyan:s=320x180",
            "-frames:v",
            "1",
            "-threads",
            "1",
            "card.png",
        ],
    )?;
    assert!(
        verify(path, "with-cards")
            .await
            .unwrap_err()
            .to_string()
            .contains("input changed")
    );
    warm["name"] = json!("changed-cards");
    assert!(
        render(path, &warm)
            .await
            .unwrap_err()
            .to_string()
            .contains("Inherited picture changed")
    );
    warm["layouts"] = settings["layouts"].clone();
    let changed = render(path, &warm).await?;
    assert_eq!(changed["reuse"], json!({"encoded":2,"reused":1,"total":3}));
    assert_ne!(changed["sha256"], draft["sha256"]);
    Ok(())
}

#[tokio::test]
async fn inherits_privacy_by_id_and_requires_explicit_review_of_expanded_or_reused_source()
-> Result<()> {
    let folder = fixture()?;
    let path = folder.path();
    let layout = json!([{"segment":"later","masks":[{"x":0,"y":0,"width":100,"height":90}],"mute":true},
        {"segment":"earlier","crop":{"x":0,"y":0,"width":160,"height":180}}]);
    let first = render(
        path,
        &request(
            "base-privacy",
            json!({"width":180,"height":320,"audio":"alternate",
        "proofTimes":[1.28],"layouts":layout}),
        ),
    )
    .await?;
    assert_eq!(first["reuse"], json!({"encoded":2,"reused":0,"total":2}));
    let revision = edit_video_timeline(
        path,
        "rough-cut",
        &json!({"baseRevision":1,"edits":[
        {"op":"update","id":"earlier","patch":{"src":[0.32,0.83],"detail":"Keep narration"}}]}),
    )?;
    let mut settings = json!({"timeline":"rough-cut","revision":revision["revision"],"name":"new-privacy","inheritFrom":"base-privacy"});
    let warm = render(path, &settings).await?;
    assert_eq!(warm["reuse"], json!({"encoded":1,"reused":1,"total":2}));
    assert_eq!(warm["media"]["width"], 180);
    assert_eq!(warm["media"]["height"], 320);
    assert_eq!(warm["audio"], "alternate");
    assert_eq!(warm["proofs"].as_array().unwrap().len(), 2);
    assert!(
        rgb(path, label(&warm["proofs"][0]["path"]), 180)?(25, 130)
            .iter()
            .all(|&n| n < 20)
    );
    assert!(audio(path, label(&warm["path"]), "0.2")?.0 < 5.0);
    let mut effective = read_video_render_manifest(path, "new-privacy")?["settings"].clone();
    assert_eq!(effective["layouts"], layout);
    fs::remove_dir_all(cache(path))?;
    effective["name"] = json!("cold-equivalent");
    effective["proofTimes"] = json!([]);
    let cold = render(path, &effective).await?;
    assert_eq!(cold["reuse"], json!({"encoded":2,"reused":0,"total":2}));
    assert_eq!(warm["sha256"], cold["sha256"]);
    settings["name"] = json!("clear-mask");
    settings["proofTimes"] = json!([]);
    settings["layouts"] = json!([{"segment":"later","masks":null}]);
    let clear = render(path, &settings).await?;
    assert_eq!(clear["reuse"], json!({"encoded":1,"reused":1,"total":2}));
    assert_eq!(
        read_video_render_manifest(path, "clear-mask")?["settings"]["layouts"][0],
        json!({"segment":"later","mute":true})
    );
    assert_ne!(clear["sha256"], cold["sha256"]);

    let revision = edit_video_timeline(
        path,
        "rough-cut",
        &json!({"baseRevision":revision["revision"],"edits":[
        {"op":"update","id":"later","patch":{"src":[1.1,1.92]}}]}),
    )?;
    settings["name"] = json!("expanded");
    settings["revision"] = revision["revision"].clone();
    settings.as_object_mut().unwrap().shift_remove("layouts");
    assert!(
        render(path, &settings)
            .await
            .unwrap_err()
            .to_string()
            .contains("Specify masks explicitly")
    );
    let revision = edit_video_timeline(
        path,
        "rough-cut",
        &json!({"baseRevision":revision["revision"],"edits":[
        {"op":"remove","id":"later"},{"op":"insert","segment":{"src":[1.23,1.92]}}]}),
    )?;
    settings["name"] = json!("replacement-id");
    settings["revision"] = revision["revision"].clone();
    assert!(
        render(path, &settings)
            .await
            .unwrap_err()
            .to_string()
            .contains("previously protected footage")
    );
    Ok(())
}

#[tokio::test]
async fn rejects_modified_cache_bytes_and_keys_parts_on_rounded_render_length() -> Result<()> {
    let folder = fixture()?;
    let path = folder.path();
    create_video_timeline(
        path,
        "rounding",
        &json!({"source":"camera.mp4","segments":[
            {"id":"a","src":[1.01,1.6396]},{"id":"b","src":[0.1,0.7296]}
        ]}),
    )?;
    let first = render(
        path,
        &request(
            "first-order",
            json!({"timeline":"rounding","proofTimes":[]}),
        ),
    )
    .await?;
    let candidates = fs::read_dir(cache(path))?
        .map(|entry| entry.unwrap().path())
        .filter(|file| file.extension().is_some_and(|ext| ext == "mov"))
        .collect::<Vec<_>>();
    assert_eq!(candidates.len(), 2);
    let mut part = OpenOptions::new().write(true).open(&candidates[0])?;
    part.seek(SeekFrom::Start(4))?;
    part.write_all(&[0; 8])?;
    drop(part);
    let repaired = render(
        path,
        &request("repaired", json!({"timeline":"rounding","proofTimes":[]})),
    )
    .await?;
    assert_eq!(repaired["reuse"], json!({"encoded":1,"reused":1,"total":2}));
    assert_eq!(repaired["sha256"], first["sha256"]);
    let revision = edit_video_timeline(
        path,
        "rounding",
        &json!({"baseRevision":1,"edits":[{"op":"move","id":"b","after":null}]}),
    )?;
    let reordered = render(
        path,
        &request(
            "reordered",
            json!({"timeline":"rounding","revision":revision["revision"],"proofTimes":[]}),
        ),
    )
    .await?;
    assert_eq!(
        reordered["reuse"],
        json!({"encoded":2,"reused":0,"total":2})
    );
    assert_eq!(reordered["media"]["frames"], 31);
    let file = path.join(label(&reordered["manifest"]));
    let mut manifest = read_video_render_manifest(path, "reordered")?;
    assert_eq!(manifest["cuts"][0]["frames"], json!([0, 16]));
    assert_eq!(manifest["cuts"][0]["id"], "b");
    assert_eq!(manifest["cuts"][1]["frames"], json!([16, 31]));
    assert_eq!(manifest["cuts"][1]["id"], "a");
    manifest["cuts"][1]["frames"] = json!([17, 31]);
    write_json(&file, &manifest)?;
    assert!(
        verify(path, "reordered")
            .await
            .unwrap_err()
            .to_string()
            .contains("inconsistent settings or timing for a")
    );
    Ok(())
}

#[tokio::test]
async fn visual_only_tracks_allow_bound_sources_and_enforce_silent_output() -> Result<()> {
    let folder = fixture()?;
    let path = folder.path();
    ffmpeg(
        path,
        &[
            "-f",
            "lavfi",
            "-i",
            "color=magenta:s=320x180:d=2:r=25",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "other.mp4",
        ],
    )?;
    create_video_timeline(
        path,
        "visual",
        &json!({"sources":["camera.mp4","other.mp4"],"segments":[
            {"id":"other","src":[0.2,0.8],"sourceIndex":1},{"id":"camera","src":[0.2,0.8],"sourceIndex":0}
        ]}),
    )?;
    let mut settings = request("visual-only", json!({"timeline":"visual","audio":"source"}));
    assert!(
        render(path, &settings)
            .await
            .unwrap_err()
            .to_string()
            .contains("Visual-only timelines must use muted audio")
    );
    settings.as_object_mut().unwrap().shift_remove("audio");
    let draft = render(path, &settings).await?;
    assert_eq!(draft["audio"], "silence");
    let [red, green, blue] = rgb(path, label(&draft["proofs"][0]["path"]), 320)?(50, 50);
    assert!(red > 220 && blue > 220 && green < 20);
    assert!(audio(path, label(&draft["path"]), "0.9")?.0 < 5.0);
    assert_eq!(verify(path, "visual-only").await?, draft);
    let saved = read_video_render_manifest(path, "visual-only")?;
    assert_eq!(saved["settings"]["audio"], "mute");
    assert_eq!(saved["sources"][1]["path"], "other.mp4");
    Ok(())
}
