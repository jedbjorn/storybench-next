use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use storybench_core::{runtime_env, status};
use storybench_video::{capture_video_input, scout_video};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

fn ffmpeg() -> Command {
    let mut ffmpeg = Command::new("ffmpeg");
    ffmpeg.envs(runtime_env()).args([
        "-v",
        "error",
        "-filter_complex_threads",
        "1",
        "-threads",
        "1",
    ]);
    ffmpeg
}

fn run(ffmpeg: &mut Command) -> Vec<u8> {
    let output = ffmpeg
        .output()
        .expect("FFmpeg 9.1 is required for scout tests");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

fn scenes(folder: &Path, colors: &[(&str, usize)]) -> Value {
    fs::create_dir(folder.join("Source")).unwrap();
    let mut ffmpeg = ffmpeg();
    let mut filter = String::new();
    for (index, (color, duration)) in colors.iter().enumerate() {
        ffmpeg.args([
            "-f",
            "lavfi",
            "-i",
            &format!("color={color}:s=96x54:r=2:d={duration}"),
        ]);
        filter.push_str(&format!("[{index}:v]"));
    }
    filter.push_str(&format!("concat=n={}:v=1:a=0[v]", colors.len()));
    let relative = "Source/silent.mp4";
    run(ffmpeg
        .args([
            "-filter_complex",
            &filter,
            "-map",
            "[v]",
            "-c:v",
            "libx264",
            "-threads",
            "1",
        ])
        .arg(folder.join(relative)));
    capture_video_input(folder, relative, "source").unwrap()
}

async fn scout(folder: &Path, refs: &Value, options: Value) -> Value {
    scout_video(folder, refs, &options, CancellationToken::new())
        .await
        .unwrap()
}

async fn rejected(folder: &Path, refs: &Value, options: Value, message: &str) {
    let err = scout_video(folder, refs, &options, CancellationToken::new())
        .await
        .unwrap_err();
    assert!(err.to_string().contains(message), "{err}");
}

struct Rgb {
    data: Vec<u8>,
    width: usize,
}

impl Rgb {
    fn new(folder: &Path, result: &Value) -> Self {
        let file = folder.join("sheet.jpg");
        let bytes = STANDARD.decode(result["image"].as_str().unwrap()).unwrap();
        assert_eq!(&bytes[..2], &[0xff, 0xd8]);
        assert!(bytes.len() < 100 * 1024);
        fs::write(&file, bytes).unwrap();
        let data = run(ffmpeg().arg("-i").arg(file).args([
            "-pix_fmt",
            "rgb24",
            "-threads",
            "1",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-",
        ]));
        let geometry = &result["metadata"]["sheet"];
        let width = geometry["width"].as_u64().unwrap() as usize;
        assert_eq!(
            data.len(),
            width * geometry["height"].as_u64().unwrap() as usize * 3
        );
        Self { data, width }
    }

    fn pixel(&self, x: usize, y: usize) -> [u8; 3] {
        let offset = (y * self.width + x) * 3;
        self.data[offset..offset + 3].try_into().unwrap()
    }
}

fn cache_dir(folder: &Path) -> PathBuf {
    folder.join(".storybench-video/scout")
}

#[tokio::test]
async fn overview_favors_scene_changes_and_cached_preview_keeps_exact_evidence() {
    let fixture = TempDir::new().unwrap();
    let folder = fixture.path();
    let input = scenes(folder, &[("red", 3), ("blue", 3)]);
    let refs = json!([input]);
    let first = scout(folder, &refs, json!({"limit": 3})).await;
    assert!(first.get("image").is_none());
    let metadata = &first["metadata"];
    assert_eq!(
        metadata["sources"],
        json!([{"path": "Source/silent.mp4", "duration": 6, "samples": 3, "candidates": 12, "strategy": "scan"}])
    );
    let samples = metadata["samples"].as_array().unwrap();
    assert_eq!(samples[1]["time"], 3);
    let digest = storybench_core::sha256(
        serde_json::to_string(&json!(["Source/silent.mp4", input["fingerprint"], 3])).unwrap(),
    );
    assert_eq!(samples[1]["id"], format!("v-{}", &digest[..20]));
    assert_eq!(
        metadata["coverage"],
        json!({"sampledSources": 1, "omittedSources": 0, "partial": true})
    );
    assert!(metadata.get("streams").is_none());

    let preview = scout(folder, &refs, json!({"limit": 3, "preview": true})).await;
    assert_eq!(preview["metadata"], *metadata);
    let rgb = Rgb::new(folder, &preview);
    assert!(rgb.pixel(70, 60)[0] > 220);
    assert!(rgb.pixel(265, 60)[2] > 220);
    assert_eq!(scout(folder, &refs, json!({"limit": 3})).await, first);

    let detail = scout(folder, &refs, json!({"focus": {"start": 3.25, "end": 4.8}})).await;
    let metadata = &detail["metadata"];
    assert_eq!(metadata["focus"]["source"], input["path"]);
    let samples = metadata["samples"].as_array().unwrap();
    assert!(!samples.is_empty());
    assert!(samples.iter().all(|sample| {
        let time = sample["time"].as_f64().unwrap();
        (3.25..4.8).contains(&time) && sample["source"] == input["path"]
    }));
    assert!(fs::read_dir(cache_dir(folder)).unwrap().all(|entry| {
        let name = entry.unwrap().file_name();
        let name = name.to_string_lossy();
        name == "lock.db" || name.ends_with(".json")
    }));
}

#[tokio::test]
async fn grid_numbers_and_labels_continue_on_later_pages() {
    let fixture = TempDir::new().unwrap();
    let folder = fixture.path();
    let refs = json!([scenes(folder, &[("red", 100), ("cyan", 20), ("lime", 2)])]);
    let page2 = scout(
        folder,
        &refs,
        json!({"mode": "grid", "page": 2, "preview": true}),
    )
    .await;
    let metadata = &page2["metadata"];
    assert_eq!(
        metadata["grid"],
        json!({"page": 2, "pages": 2, "totalSlots": 13, "intervalSeconds": 10})
    );
    let coordinates: Vec<_> = metadata["samples"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| json!([row["number"], row["time"], row["row"], row["column"]]))
        .collect();
    assert_eq!(
        json!(coordinates),
        json!([[11, 100, 1, 1], [12, 110, 1, 2], [13, 120, 1, 3]])
    );
    assert_eq!(
        metadata["sheet"],
        json!({
            "columns": 5, "rows": 2, "cellWidth": 192, "cellHeight": 108, "gap": 4, "width": 984, "height": 228
        })
    );
    let rgb = Rgb::new(folder, &page2);
    let cyan = rgb.pixel(77, 65);
    let lime = rgb.pixel(470, 65);
    assert!(cyan[1] > 220 && cyan[2] > 220);
    assert!(lime[1] > 220 && lime[2] < 30);
    assert!(rgb.pixel(10, 7).iter().all(|&channel| channel > 190));
    assert!(rgb.pixel(5, 6).iter().all(|&channel| channel < 45));
    let page1 = scout(folder, &refs, json!({"mode": "grid"})).await;
    let times: Vec<_> = page1["metadata"]["samples"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["time"].as_u64().unwrap())
        .collect();
    assert_eq!(times, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    rejected(
        folder,
        &refs,
        json!({"mode": "grid", "page": 3}),
        "outside the available footage",
    )
    .await;
}

#[tokio::test]
async fn grid_retains_empty_cells_and_uses_decoded_timestamp() {
    let fixture = TempDir::new().unwrap();
    let folder = fixture.path();
    let path = "sparse.mp4";
    run(ffmpeg()
        .args([
            "-f",
            "lavfi",
            "-i",
            "color=red:s=96x54:r=2:d=33",
            "-vf",
            "select='eq(n,0)+eq(n,41)+eq(n,61)'",
            "-fps_mode",
            "passthrough",
            "-c:v",
            "libx264",
            "-threads",
            "1",
        ])
        .arg(folder.join(path)));
    let refs = json!([capture_video_input(folder, path, "source").unwrap()]);
    let result = scout(folder, &refs, json!({"mode": "grid", "preview": true})).await;
    let cells: Vec<_> = result["metadata"]["samples"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| json!([row["cell"], row["number"], row["time"]]))
        .collect();
    assert_eq!(json!(cells), json!([[1, 1, 0], [3, 3, 20.5], [4, 4, 30.5]]));
    let rgb = Rgb::new(folder, &result);
    assert!(
        rgb.pixel(260, 65)
            .iter()
            .all(|&channel| (22..=28).contains(&channel))
    );
    assert!(rgb.pixel(460, 65)[0] > 220);

    let missed = scout(
        folder,
        &refs,
        json!({
            "mode": "grid", "focus": {"start": 10, "end": 11}, "preview": true
        }),
    )
    .await;
    assert!(missed.get("image").is_none());
    assert!(missed["metadata"].get("sheet").is_none());
    assert_eq!(missed["metadata"]["samples"], json!([]));
    assert_eq!(missed["metadata"]["sources"][0]["issue"], "noSample");
}

#[tokio::test]
async fn scout_checks_pinned_sources_on_cache_hits_and_surfaces_source_issues() {
    let fixture = TempDir::new().unwrap();
    let folder = fixture.path();
    let input = scenes(folder, &[("red", 3), ("blue", 3)]);
    let invalid = "Source/playlist.mp4";
    fs::write(
        folder.join(invalid),
        "ffconcat version 1.0\nfile 'silent.mp4'\n",
    )
    .unwrap();
    let invalid = capture_video_input(folder, invalid, "source").unwrap();
    let cover = "Source/cover.mp4";
    run(ffmpeg()
        .args([
            "-f",
            "lavfi",
            "-i",
            "color=red:s=96x54:r=2:d=1",
            "-c:v",
            "mjpeg",
            "-threads",
            "1",
            "-frames:v",
            "1",
            "-disposition:v",
            "attached_pic",
        ])
        .arg(folder.join(cover)));
    let cover = capture_video_input(folder, cover, "source").unwrap();
    let refs = json!([invalid, input, cover]);
    let result = scout(folder, &refs, json!({"preview": true})).await;
    assert_eq!(result["metadata"]["sources"][0]["issue"], "unreadableVideo");
    assert_eq!(result["metadata"]["sources"][2]["issue"], "noVideoStream");
    assert_eq!(
        result["metadata"]["coverage"],
        json!({"sampledSources": 1, "omittedSources": 2, "partial": true})
    );
    let video = folder.join(input["path"].as_str().unwrap());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&video, folder.join("alias.mp4")).unwrap();
        rejected(
            folder,
            &json!([{"path": "alias.mp4", "fingerprint": input["fingerprint"]}]),
            json!({"preview": true}),
            "symbolic link",
        )
        .await;
    }
    let mut bytes = fs::read(&video).unwrap();
    bytes.push(1);
    fs::write(video, bytes).unwrap();
    rejected(
        folder,
        &refs,
        json!({"preview": true}),
        "Video input changed",
    )
    .await;
    rejected(
        folder,
        &json!([invalid]),
        json!({}),
        "Could not read a timed video stream",
    )
    .await;
}

#[tokio::test]
async fn webm_preview_survives_unavailable_metadata_storage() {
    let fixture = TempDir::new().unwrap();
    let folder = fixture.path();
    let source = "clip.webm";
    run(ffmpeg()
        .args([
            "-f",
            "lavfi",
            "-i",
            "color=blue:s=96x54:r=2:d=2",
            "-c:v",
            "libvpx-vp9",
            "-threads",
            "1",
        ])
        .arg(folder.join(source)));
    fs::write(folder.join(".storybench-video"), "not a directory").unwrap();
    let refs = json!([capture_video_input(folder, source, "source").unwrap()]);
    let result = scout(folder, &refs, json!({"mode": "grid", "preview": true})).await;
    let metadata = &result["metadata"];
    assert_eq!(metadata["sources"][0]["duration"], 2);
    assert_eq!(metadata["samples"][0]["time"], 0);
    assert!(Rgb::new(folder, &result).pixel(70, 60)[2] > 220);
}

#[tokio::test]
async fn scout_bounds_sources_and_focused_sampling() {
    let fixture = TempDir::new().unwrap();
    let folder = fixture.path();
    let first = scenes(folder, &[("red", 122)]);
    let source = folder.join(first["path"].as_str().unwrap());
    let mut refs = vec![first];
    for index in 1..50 {
        let path = format!("Source/clip-{index}.mp4");
        if index == 11 {
            run(ffmpeg()
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=lime:s=96x54:r=1:d=600",
                    "-c:v",
                    "libx264",
                    "-threads",
                    "1",
                ])
                .arg(folder.join(&path)));
        } else {
            fs::copy(&source, folder.join(&path)).unwrap();
        }
        refs.push(capture_video_input(folder, &path, "source").unwrap());
    }
    let refs = json!(refs);
    let result = scout(folder, &refs, json!({"preview": true})).await;
    let meta = &result["metadata"];
    assert_eq!(
        meta["coverage"],
        json!({"sampledSources": 10, "omittedSources": 40, "partial": true})
    );
    assert_eq!(meta["sources"][11]["duration"], 600);
    let samples = meta["samples"].as_array().unwrap();
    assert!(
        samples
            .iter()
            .any(|sample| sample["source"] == refs[11]["path"])
    );
    assert!(
        samples
            .iter()
            .any(|sample| sample["time"] != samples[0]["time"])
    );
    let focus = scout(
        folder,
        &refs,
        json!({
            "focus": {"source": refs[2]["path"], "start": 10, "end": 12}
        }),
    )
    .await;
    let samples = focus["metadata"]["samples"].as_array().unwrap();
    assert!(!samples.is_empty());
    assert!(samples.iter().all(|sample| {
        sample["source"] == refs[2]["path"]
            && (10.0..12.0).contains(&sample["time"].as_f64().unwrap())
    }));
    rejected(
        folder,
        &refs,
        json!({"focus": {"start": 1, "end": 2}}),
        "Choose one scoped source",
    )
    .await;
    rejected(
        folder,
        &refs,
        json!({"focus": {"source": refs[2]["path"], "start": 121, "end": 123}}),
        "range is outside",
    )
    .await;
}

#[tokio::test]
async fn rejects_bad_options_duplicate_sources_and_pre_cancelled_requests() {
    let fixture = TempDir::new().unwrap();
    let folder = fixture.path();
    let input = scenes(folder, &[("red", 2)]);
    let refs = json!([input]);
    rejected(
        folder,
        &json!([input, input]),
        json!({}),
        "Choose each source once",
    )
    .await;
    for (options, message) in [
        (json!({"page": 1}), "Page applies to grid mode"),
        (
            json!({"mode": "grid", "limit": 2}),
            "Grid pages have ten cells",
        ),
        (json!({"mode": "grid", "page": 432001}), "Invalid grid page"),
        (json!({"focus": {"start": 1, "end": 1}}), "end must follow"),
        (json!({"preview": null}), "Preview must be a boolean"),
    ] {
        rejected(folder, &refs, options, message).await;
    }
    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = scout_video(folder, &Value::Null, &Value::Null, cancel)
        .await
        .unwrap_err();
    assert_eq!(status(&err), 499);
    assert!(!cache_dir(folder).exists());
}
