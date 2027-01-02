use anyhow::Context;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use storybench_core::{Result, read_json, runtime_env, status, uuid, write_json};
use storybench_store::Store;
use storybench_video::{
    arcs::capture_arc_draft, call, call_with_progress, capture_video_input, create_video_timeline,
    edit_video_timeline, read_video_render_manifest, render_video, video_metadata,
};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

const SOURCE: &str = "Source/footage.mp4";
const TRANSCRIPT: &str = "Source/transcript.json";

struct Fixture {
    store: Store,
    id: Value,
    folder: PathBuf,
    _root: TempDir,
}

impl Fixture {
    fn new() -> Result<Self> {
        let root = tempfile::Builder::new()
            .prefix("storybench-review-")
            .tempdir()?;
        let store = Store::new(root.path())?;
        let project = store.create(
            &json!({"name": "Review fixture", "template": "blank"}),
            "user",
        )?;
        let id = project["id"].clone();
        let folder = store.project_folder(id.as_str().unwrap())?;
        fs::create_dir_all(folder.join("Source"))?;
        let output = Command::new("ffmpeg")
            .env_clear()
            .envs(runtime_env())
            .current_dir(&folder)
            .args([
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=480x270:r=25:d=3",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=3",
                "-c:v",
                "libx264",
                "-threads",
                "2",
                "-c:a",
                "aac",
                SOURCE,
            ])
            .output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        write_json(
            &folder.join(TRANSCRIPT),
            &json!({"duration": 3, "segments": [
                {"start": 0.125, "end": 0.375, "text": "Opening line."},
                {"start": 0.625, "end": 0.875, "text": "Another point."},
                {"start": 1.0, "end": 1.25, "text": "Private words."},
                {"start": 1.25, "end": 1.5, "text": "Old count."},
                {"start": 1.625, "end": 1.875, "text": "New count."},
                {"start": 2.625, "end": 2.875, "text": "Final result."}
            ]}),
        )?;
        Ok(Self {
            store,
            id,
            folder,
            _root: root,
        })
    }

    async fn call(&self, tool: &str, mut args: Value, context: &Value) -> Result<Value> {
        args["projectId"] = self.id.clone();
        call(&self.store, tool, args, context, CancellationToken::new()).await
    }

    async fn save_brief(&self, only_private: bool) -> Result<()> {
        let private = json!({"kind": "private", "cite": [{"start": 1, "end": 1.25, "quote": "Private words."}]});
        let entries = if only_private {
            json!([private])
        } else {
            json!([
                {"kind": "claim", "text": "Final result", "cite": [{"start": 2.625, "end": 2.875, "quote": "Final result."}]},
                {"kind": "claim", "text": "Opening line", "cite": [{"start": 0.125, "end": 0.375, "quote": "Opening line."}]},
                {"kind": "correction", "text": "New count", "cite": [{"start": 1.625, "end": 1.875, "quote": "New count."}],
                 "supersedes": [{"start": 1.25, "end": 1.5, "quote": "Old count."}]},
                private,
                {"kind": "claim", "text": "Another point", "cite": [{"start": 0.625, "end": 0.875, "quote": "Another point."}]}
            ])
        };
        let result = self
            .call(
                "video_brief",
                json!({"brief": "story", "transcript": TRANSCRIPT, "change": {"entries": entries}}),
                &Value::Null,
            )
            .await?;
        assert_eq!(result["briefRevision"], 1);
        Ok(())
    }

    fn register(&self, render: &Value) -> Result<()> {
        let path = self.folder.join(render["path"].as_str().unwrap());
        let file = self.store.add_local_file(
            self.id.as_str().unwrap(),
            &json!({"name": path.file_name().unwrap().to_str().unwrap(), "kind": "draft", "mode": "video"}),
            &path,
            "agent",
        )?;
        assert_eq!(file["path"], render["path"]);
        Ok(())
    }
}

fn report(answer: &Value) -> Value {
    assert_eq!(answer["content"][0]["type"], "text");
    serde_json::from_str(answer["content"][0]["text"].as_str().unwrap()).unwrap()
}

fn verify_pngs(answer: &Value, count: usize, width: u32) {
    let images = &answer["content"].as_array().unwrap()[1..];
    assert_eq!(images.len(), count);
    for image in images {
        assert_eq!(image["type"], "image");
        assert_eq!(image["mimeType"], "image/png");
        let png = STANDARD.decode(image["data"].as_str().unwrap()).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), width);
    }
}

fn append_byte(path: &Path) -> Result<()> {
    OpenOptions::new()
        .append(true)
        .open(path)?
        .write_all(b"\n")?;
    Ok(())
}

#[tokio::test]
async fn review_returns_verified_frames_comparison_and_coverage() -> Result<()> {
    let f = Fixture::new()?;
    f.save_brief(false).await?;
    let version = create_video_timeline(
        &f.folder,
        "story",
        &json!({"source": SOURCE, "transcript": TRANSCRIPT, "segments": [
            {"id": "s1", "src": [0, 1]}, {"id": "s2", "src": [1.5, 2.5]}
        ]}),
    )?;
    let before = render_video(
        &f.folder,
        &json!({"timeline": "story", "revision": version["revision"], "name": "before", "brief": "story",
            "width": 320, "height": 180, "fps": 25}),
        CancellationToken::new(),
    ).await?;
    f.register(&before)?;
    let first = f
        .call(
            "video_review",
            json!({"name": "before", "times": [0]}),
            &Value::Null,
        )
        .await?;
    verify_pngs(&first, 1, 320);
    let meta = report(&first);
    assert!(meta.get("comparison").is_none());
    assert_eq!(meta["sequence"]["total"], 2);
    assert_eq!(meta["uncitedInCut"], 1);
    edit_video_timeline(
        &f.folder,
        "story",
        &json!({"baseRevision": 1, "edits": [{"op": "update", "id": "s2", "patch": {"src": [1.5, 2.94]}}]}),
    )?;
    let after = render_video(
        &f.folder,
        &json!({"timeline": "story", "revision": 2, "name": "after", "inheritFrom": "before"}),
        CancellationToken::new(),
    )
    .await?;

    let args = json!({"name": "after"});
    let err = f
        .call("video_review", args.clone(), &Value::Null)
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("Register this video draft"),
        "{err}"
    );
    f.register(&after)
        .context("Registering the revised draft")?;
    let default = f
        .call("video_review", args.clone(), &Value::Null)
        .await
        .context("Reviewing the registered draft")?;
    verify_pngs(&default, 3, 320);
    let meta = report(&default);
    assert_eq!(meta["sha256"], after["sha256"]);
    assert_eq!(
        meta["samples"],
        json!([
            {"id": "s1", "output": [0, 1], "src": [0, 1], "time": 0.96},
            {"id": "s2", "output": [1, 2.44], "src": [1.5, 2.94], "time": 1},
            {"id": "s2", "output": [1, 2.44], "src": [1.5, 2.94], "time": 2.4}
        ])
    );
    assert_ne!(default["content"][1]["data"], default["content"][2]["data"]);
    assert_eq!(meta["comparison"]["unchanged"], 1);
    assert_eq!(
        meta["comparison"]["examples"],
        json!([{"id": "s2", "was": [1.5, 2.5], "now": [1.5, 2.94], "output": [1, 2.44]}])
    );
    assert!(meta.get("sequence").is_none());
    assert_eq!(meta["audio"]["levels"]["checked"], 2);
    assert!(
        meta["audio"]["levels"]["maxAbsRmsDeltaDb"]
            .as_f64()
            .unwrap()
            < 1.0
    );
    assert_eq!(meta["joins"]["count"], 3);
    assert_eq!(meta["joins"]["samples"][0]["time"], 1);
    assert_eq!(meta["exclusionWindowsChecked"], 2);
    assert_eq!(meta["exclusionConflicts"], 0);
    assert_eq!(meta["uncitedInCut"], 0);
    assert_eq!(meta["briefChangedSinceRender"], false);
    assert!(!meta.to_string().contains("Private words."));

    let selected = f
        .call(
            "video_review",
            json!({"name": "after", "times": [1.01, 0, 1.02], "offset": 1, "limit": 1}),
            &Value::Null,
        )
        .await?;
    verify_pngs(&selected, 2, 320);
    let meta = report(&selected);
    assert_eq!(meta["samples"][0]["id"], "s2");
    assert_eq!(meta["samples"][1]["id"], "s1");
    assert_eq!(meta["claims"]["total"], 4);
    assert_eq!(meta["claims"]["nextOffset"], 2);
    assert_eq!(meta["claims"]["items"][0]["coveredBy"], json!(["s1"]));
    let err = f
        .call(
            "video_review",
            json!({"name": "after", "times": [2.44]}),
            &Value::Null,
        )
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "Time outside draft.");

    fs::remove_file(f.folder.join(before["manifest"].as_str().unwrap()))?;
    let orphan = f.call("video_review", args.clone(), &Value::Null).await?;
    let meta = report(&orphan);
    assert_eq!(
        meta["comparison"],
        json!({"from": "before", "unavailable": true})
    );
    assert_eq!(meta["sequence"]["total"], 2);

    let brief_path = video_metadata(&f.folder, "briefs", false)?
        .unwrap()
        .join("story.json");
    let saved_brief = read_json(&brief_path)?;
    let mut updated_brief = saved_brief.clone();
    updated_brief["briefRevision"] = json!(2);
    let path = brief_path.clone();
    let changed = call_with_progress(
        &f.store,
        "video_review",
        json!({"projectId": f.id, "name": "after", "times": [0]}),
        &Value::Null,
        CancellationToken::new(),
        Arc::new(move |progress| {
            if progress["progress"] == 3 {
                write_json(&path, &updated_brief).unwrap();
            }
        }),
    )
    .await;
    write_json(&brief_path, &saved_brief)?;
    let err = changed.unwrap_err();
    assert_eq!(status(&err), 409);
    assert_eq!(err.to_string(), "Brief changed during review.");

    let refs = capture_arc_draft(&f.folder, "after")?;
    let manifest = read_video_render_manifest(&f.folder, "after")?;
    let context = json!({
        "draft": refs["draft"],
        "evidence": {
            "draft": refs["draft"],
            "inputs": {"from": "after", "sources": [version["source"]], "transcript": version["transcript"]},
            "render": {
                "manifest": refs["manifest"], "timeline": "story", "revision": 2,
                "timelineFingerprint": manifest["timelineFingerprint"]
            }
        }
    });
    verify_pngs(
        &f.call(
            "video_review",
            json!({"name": "after", "times": [0]}),
            &context,
        )
        .await?,
        1,
        320,
    );
    append_byte(&f.folder.join(refs["manifest"]["path"].as_str().unwrap()))?;
    let err = f
        .call("video_review", args.clone(), &context)
        .await
        .unwrap_err();
    assert_eq!(status(&err), 409);
    assert!(
        err.to_string().contains("Draft render manifest changed"),
        "{err}"
    );
    append_byte(&f.folder.join(refs["draft"]["path"].as_str().unwrap()))?;
    let err = f
        .call("video_review", args, &json!({"draft": refs["draft"]}))
        .await
        .unwrap_err();
    assert_eq!(status(&err), 409);
    assert!(err.to_string().contains("Video input changed"), "{err}");
    Ok(())
}

#[tokio::test]
async fn glance_retries_missing_or_stale_briefs_and_consumes_decode_failures() -> Result<()> {
    let f = Fixture::new()?;
    let mut context = json!({"session": uuid(), "glance": {
        "brief": "story",
        "source": capture_video_input(&f.folder, SOURCE, "source")?,
        "transcript": capture_video_input(&f.folder, TRANSCRIPT, "json")?
    }});
    let err = f
        .call("video_glance", json!({}), &context)
        .await
        .unwrap_err();
    assert_eq!(status(&err), 404);
    f.save_brief(false).await?;
    let mut stale = context.clone();
    stale["glance"]["transcript"]["fingerprint"] = json!("wrong");
    let err = f.call("video_glance", json!({}), &stale).await.unwrap_err();
    assert_eq!(err.to_string(), "The brief is stale.");

    let (a, b) = tokio::join!(
        f.call("video_glance", json!({}), &context),
        f.call("video_glance", json!({}), &context)
    );
    let (preview, err) = match (a, b) {
        (Ok(preview), Err(err)) | (Err(err), Ok(preview)) => (preview, err),
        other => panic!("Expected one preview and one refusal, got {other:?}"),
    };
    assert_eq!(err.to_string(), "Use the existing preview.");
    verify_pngs(&preview, 3, 384);
    assert_eq!(report(&preview)["samples"], json!([0.25, 1.75, 2.75]));

    fs::write(f.folder.join(SOURCE), b"Damaged movie")?;
    context["session"] = json!(uuid());
    context["glance"]["source"] = capture_video_input(&f.folder, SOURCE, "source")?;
    let err = f
        .call("video_glance", json!({}), &context)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("Could not decode"), "{err}");
    let err = f
        .call("video_glance", json!({}), &context)
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "Use the existing preview.");
    Ok(())
}

#[tokio::test]
async fn glance_reserves_a_session_even_when_the_brief_has_no_public_citations() -> Result<()> {
    let f = Fixture::new()?;
    f.save_brief(true).await?;
    let context = json!({"session": uuid(), "glance": {
        "brief": "story",
        "source": capture_video_input(&f.folder, SOURCE, "source")?,
        "transcript": capture_video_input(&f.folder, TRANSCRIPT, "json")?
    }});
    let preview = f.call("video_glance", json!({}), &context).await?;
    assert_eq!(report(&preview)["samples"], json!([]));
    assert_eq!(preview["content"].as_array().unwrap().len(), 1);
    let err = f
        .call("video_glance", json!({}), &context)
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "Use the existing preview.");
    Ok(())
}
