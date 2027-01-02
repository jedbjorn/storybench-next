use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use storybench_core::{Result, runtime_env, status, write_json};
use storybench_store::Store;
use storybench_video::{
    assignment, call, finish_stage, load_video_timeline, plan_iteration, read_video_render_manifest,
};
use tokio_util::sync::CancellationToken;

struct Fixture {
    store: Store,
    project: Value,
    dir: PathBuf,
    _tmp: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Result<Self> {
        let tmp = tempfile::tempdir()?;
        let store = Store::new(tmp.path())?;
        let project = store.create(&json!({"name":"Production","template":"blank"}), "user")?;
        let dir = store.project_folder(project["id"].as_str().unwrap())?;
        Ok(Self {
            store,
            project,
            dir,
            _tmp: tmp,
        })
    }
    fn id(&self) -> &str {
        self.project["id"].as_str().unwrap()
    }
    fn ff(&self, args: &[&str]) -> Result<()> {
        let output = Command::new("ffmpeg")
            .current_dir(&self.dir)
            .env_clear()
            .envs(runtime_env())
            .args(["-v", "error", "-nostdin", "-filter_threads", "2"])
            .args(args)
            .output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    }
    fn speech(&self) -> Result<()> {
        let mut bytes = Vec::new();
        for index in 0..64000 {
            let time = index as f64 / 16000.;
            let sample = if index / 16000 % 2 == 0 {
                (10000. * (std::f64::consts::TAU * 440. * time).sin()).round() as i16
            } else {
                0
            };
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        fs::write(self.dir.join("Work/source.pcm"), bytes)?;
        self.ff(&[
            "-f",
            "s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-i",
            "Work/source.pcm",
            "Work/audio.wav",
        ])?;
        self.ff(&[
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=64x64:r=25:d=4",
            "-i",
            "Work/audio.wav",
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-c:a",
            "aac",
            "Source/recording.mp4",
        ])?;
        write_json(
            &self.dir.join("Work/words.json"),
            &json!({"duration":4,"segments":[
                {"start":0.3,"end":0.9,"text":"opening","words":[{"word":"opening","start":0.3,"end":0.9}]},
                {"start":2.2,"end":2.6,"text":"result","words":[{"word":"result","start":2.2,"end":2.6}]}
            ]}),
        )?;
        Ok(())
    }
    fn visual(&self) -> Result<()> {
        self.ff(&[
            "-f",
            "lavfi",
            "-i",
            "color=red:s=64x64:d=2:r=25",
            "-an",
            "-threads",
            "2",
            "-c:v",
            "libx264",
            "Source/red.mp4",
        ])?;
        self.ff(&[
            "-f",
            "lavfi",
            "-i",
            "color=blue:s=96x48:d=1:r=25",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=600:sample_rate=48000:duration=1",
            "-c:a",
            "aac",
            "-threads",
            "2",
            "-c:v",
            "libx264",
            "Source/blue.mp4",
        ])?;
        Ok(())
    }
    fn visual_request(name: &str) -> Value {
        json!({"name":name,"sources":["Source/red.mp4","Source/blue.mp4"],"shots":[{"sourceIndex":0,"src":[0.2,0.8]},
            {"sourceIndex":1,"src":[0.2,0.8]}],"width":96,"height":64,"fps":25})
    }
    async fn dispatch(&self, name: &str, mut args: Value, ctx: &Value) -> Result<Value> {
        args["projectId"] = self.project["id"].clone();
        call(&self.store, name, args, ctx, CancellationToken::new()).await
    }
    async fn invoke(&self, name: &str, args: Value) -> Result<Value> {
        self.dispatch(name, args, &Value::Null).await
    }
    async fn plan(&self, args: &Value) -> Result<Value> {
        self.plan_for_review(args, &Value::Null).await
    }
    async fn plan_for_review(&self, args: &Value, review: &Value) -> Result<Value> {
        plan_iteration(
            &self.dir,
            &self.store.get(self.id())?,
            args,
            review,
            CancellationToken::new(),
        )
        .await
    }
    async fn finish(
        &self,
        plan: &mut Value,
        role: &str,
        report: &str,
        receipt: &Value,
    ) -> Result<Value> {
        let mut job = json!({"project":self.id(),"info":{"role":role,"report":report,"iterationId":"iteration-1"},"receipt":receipt});
        finish_stage(
            plan,
            &mut job,
            &self.store,
            &self.dir,
            CancellationToken::new(),
        )
        .await?;
        Ok(job["info"].take())
    }
    fn file(&self, id: &Value) -> Result<Value> {
        let project = self.store.get(self.id())?;
        Ok(project["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["id"] == *id)
            .unwrap()
            .clone())
    }
}

#[tokio::test]
async fn pcm_windows_transcript_and_bad_boundaries_match_saved_revisions() -> Result<()> {
    let f = Fixture::new()?;
    f.speech()?;
    let first = f
        .invoke(
            "video_timeline",
            json!({"timeline":"demo","change":{"op":"create","source":"Source/recording.mp4",
        "audio":"Work/audio.wav","transcript":"Work/words.json","segments":[
        {"id":"opening","src":[0.6,1.5]},{"id":"result","src":[2.4,4.1]}]}}),
        )
        .await?;
    write_json(&f.dir.join("Work/prior.json"), &first["items"])?;
    let hits = f
        .invoke(
            "video_transcript",
            json!({"timeline":"demo","search":"result","plan":"Work/prior.json"}),
        )
        .await?;
    assert_eq!(
        hits["priorRanges"]["items"],
        json!([[0.6, 1.5], [2.4, 4.1]])
    );
    assert_eq!(
        hits["items"],
        json!([{"start":2.2,"end":2.6,"text":"result"}])
    );
    let query = json!({"timeline":"demo","targets":[0.8,1.6],"radius":0.6});
    let (a, b) = tokio::join!(
        f.invoke("video_audio_analysis", query.clone()),
        f.invoke("video_audio_analysis", query)
    );
    let a = a?;
    let b = b?;
    assert_ne!(a["reused"], b["reused"]);
    assert_eq!(a["items"], json!([{"start":1,"end":2},{"start":3,"end":4}]));
    assert!(a["cuts"][0]["energy"]["rmsDb"].as_f64().unwrap() > -15.);
    assert_eq!(a["cuts"][0]["word"]["word"], "opening");
    assert!(a["cuts"][0]["suggested"]["time"].as_f64().unwrap() > 1.);
    assert_eq!(a["cuts"][1]["energy"], json!({"rmsDb":-96,"peakDb":-96}));
    assert_eq!(a["cuts"][1]["suggested"]["shift"], 0);
    let validation = f
        .invoke("video_validate_timeline", json!({"timeline":"demo"}))
        .await?;
    assert_eq!(validation["boundsValid"], false);
    assert_eq!(validation["audioAnalysis"]["reused"], true);
    assert_eq!(validation["items"][0]["code"], "outsideSource");
    assert_eq!(validation["boundaries"]["insideWord"], 2);
    assert_eq!(validation["boundaries"]["quiet"], 1);
    let change=f.invoke("manual_video",json!({"operation":"video_timeline","parameters":{"timeline":"demo","change":{
        "op":"edit","baseRevision":1,"edits":[
            {"op":"update","id":"opening","patch":{"src":[1.1,1.5]}},{"op":"update","id":"result","patch":{"src":[2.1,4]}}]}}})).await?;
    assert_eq!(change["revision"], 2);
    let checked = f
        .invoke("video_validate_timeline", json!({"timeline":"demo"}))
        .await?;
    assert_eq!(checked["boundsValid"], true);
    assert_eq!(checked["boundaries"]["activeAudio"], 1);
    assert_eq!(checked["boundaries"]["endpoint"], 1);
    assert_eq!(
        f.invoke(
            "video_validate_timeline",
            json!({"timeline":"demo","revision":1})
        )
        .await?["boundsValid"],
        false
    );
    let mixed=f.invoke("video_timeline",json!({"timeline":"mixed","change":{"op":"create","source":first["source"],"audio":first["audio"],
        "segments":[{"src":[0,1.3]},{"duration":2},{"src":[1.3,4]}]}})).await?;
    assert_eq!(mixed["duration"], 6);
    assert_eq!(mixed["pictureInserts"], 1);
    let mixed = f
        .invoke("video_validate_timeline", json!({"timeline":"mixed"}))
        .await?;
    assert_eq!(mixed["boundaries"]["continuous"], 0);
    assert_eq!(mixed["boundaries"]["quiet"], 2);
    let suspect = f
        .invoke(
            "video_rough_cut",
            json!({"name":"suspect","source":"Source/recording.mp4","transcript":"Work/words.json",
        "ranges":[[0.6,1.4]],"width":64,"height":64,"fps":25}),
        )
        .await?;
    assert_eq!(suspect["rendered"], false);
    assert_eq!(suspect["validation"]["boundaries"]["insideWord"], 1);
    assert!(!f.dir.join("Drafts/Video/suspect.mp4").exists());
    fs::write(f.dir.join("Work/audio.wav"), "changed")?;
    assert_eq!(
        status(
            &f.invoke("video_validate_timeline", json!({"timeline":"demo"}))
                .await
                .unwrap_err()
        ),
        409
    );
    Ok(())
}

#[tokio::test]
async fn opposite_phases_stay_active_and_disguised_playlist_is_rejected() -> Result<()> {
    let f = Fixture::new()?;
    f.ff(&[
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.25*sin(2*PI*440*t)|-0.25*sin(2*PI*440*t):s=16000:d=1",
        "Work/stereo.wav",
    ])?;
    let report = f
        .invoke(
            "video_audio_analysis",
            json!({"audio":"Work/stereo.wav","targets":[0.5]}),
        )
        .await?;
    assert_eq!(report["total"], 0);
    assert!(report["cuts"][0]["energy"]["rmsDb"].as_f64().unwrap() > -16.);
    assert_eq!(report["cuts"][0]["suggested"], Value::Null);
    fs::write(
        f.dir.join("Work/fake.wav"),
        "ffconcat version 1.0\nfile anything.wav\n",
    )?;
    let err = f
        .invoke("video_audio_analysis", json!({"audio":"Work/fake.wav"}))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("could not read local media"));
    Ok(())
}

#[tokio::test]
async fn delegated_speech_draft_requires_bound_brief_and_review_evidence() -> Result<()> {
    let f = Fixture::new()?;
    f.speech()?;
    let request = json!({"name":"cut","scope":"first-cut","source":"Source/recording.mp4","transcript":"Work/words.json","request":"Keep the opening."});
    let mut plan = f.plan(&request).await?;
    assert_eq!(
        plan["roles"],
        json!(["research", "design", "bulk", "review"])
    );
    assert_eq!(plan["context"]["brief"], "cut");
    let report = f
        .finish(
            &mut plan,
            "research",
            "**BLOCKED** missing brief",
            &Value::Null,
        )
        .await
        .unwrap_err();
    assert!(report.to_string().contains("blocker"));
    let missing = f
        .finish(&mut plan, "research", "Done", &Value::Null)
        .await
        .unwrap_err();
    assert_eq!(status(&missing), 409);
    let entries = json!([
        {"kind":"claim","text":"Opening","cite":[{"start":0.2,"end":1,"quote":"opening"}]},
        {"kind":"private","cite":[{"start":2.1,"end":2.9,"quote":"result"}]}
    ]);
    f.invoke(
        "video_brief",
        json!({"brief":"cut","transcript":"Work/words.json","change":{"entries":entries}}),
    )
    .await?;
    f.finish(&mut plan, "research", "Saved cut.", &Value::Null)
        .await?;
    assert_eq!(plan["briefRevision"], 1);
    assert!(!assignment(&plan, "design").contains("Source/recording.mp4"));
    f.finish(
        &mut plan,
        "design",
        "Use one establishing shot.",
        &Value::Null,
    )
    .await?;
    assert!(assignment(&plan, "bulk").contains("Use one establishing shot."));
    let mut args = json!({"name":"cut","source":"Source/recording.mp4","transcript":"Work/words.json","brief":"cut",
        "ranges":[[0,1.4],[1.8,3.2]],"width":64,"height":64,"fps":25});
    assert!(
        f.invoke("video_rough_cut", args.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("private exclusion")
    );
    assert!(load_video_timeline(&f.dir, "cut", None).is_err());
    args["ranges"] = json!([[0, 1.4], [3.3, 3.7]]);
    let draft = f.invoke("video_rough_cut", args).await?;
    assert_eq!(draft["registered"], true, "{draft}");
    assert_eq!(draft["media"]["frames"], 45);
    let bulk = f
        .finish(&mut plan, "bulk", "Registered.", &Value::Null)
        .await?;
    assert_eq!(bulk["designId"], "iteration-1");
    assert_eq!(
        bulk["outputHash"],
        read_video_render_manifest(&f.dir, "cut")?["sha256"]
    );
    let missing = f
        .finish(&mut plan, "review", "PASS", &Value::Null)
        .await
        .unwrap_err();
    assert!(missing.to_string().contains("did not inspect"));
    let review = f
        .invoke("video_review", json!({"name":"cut","times":[0,1.4]}))
        .await?;
    let report: Value = serde_json::from_str(review["content"][0]["text"].as_str().unwrap())?;
    assert_eq!(report["uncitedInCut"], 0);
    assert_eq!(report["exclusionWindowsChecked"], 1);
    let receipt = json!({"render":"cut","sha256":report["sha256"],"frames":[0,35]});
    let info = f.finish(&mut plan, "review", "PASS", &receipt).await?;
    assert_eq!(info["reviewFrames"], json!([0, 35]));
    let next = f
        .plan(&json!({"from":"cut","scope":"fix","name":"after","request":"Tighten."}))
        .await?;
    assert_eq!(next["roles"], json!(["bulk", "review"]));
    assert_eq!(next["briefRevision"], 1);
    let rejected = f
        .invoke(
            "video_revision",
            json!({"from":"cut","name":"after","patches":[{"id":"s1","src":[0.5,1.4]}]}),
        )
        .await?;
    assert_eq!(rejected["rendered"], false);
    assert_eq!(load_video_timeline(&f.dir, "cut", None)?["revision"], 1);
    Ok(())
}

#[tokio::test]
async fn visual_revision_reuses_segments_and_links_only_after_worker_handoff() -> Result<()> {
    let f = Fixture::new()?;
    f.visual()?;
    let first = f
        .invoke("video_rough_cut", Fixture::visual_request("first"))
        .await?;
    assert_eq!(first["registered"], true, "{first}");
    assert_eq!(first["peakDb"], -96);
    assert_eq!(first["media"]["frames"], 30);
    assert_eq!(first["reuse"], json!({"encoded":2,"reused":0,"total":2}));
    let original = fs::read(f.dir.join("Drafts/Video/first.mp4"))?;
    let validate = f
        .invoke("video_validate_timeline", json!({"timeline":"first"}))
        .await?;
    assert_eq!(validate["audioRequired"], false);
    assert_eq!(validate["sourceDurations"], json!([2, 1]));
    assert_eq!(validate["audioAnalysis"], Value::Null);
    assert!(
        f.invoke("video_audio_analysis", json!({"timeline":"first"}))
            .await
            .is_err()
    );
    let file_id = first["fileId"].as_str().unwrap();
    f.store
        .deliverable(f.id(), file_id, &json!({"format":"long"}), "user", None)?;
    let p = f.store.update(
        f.id(),
        &json!({"beats":[{"title":"Another video","episode":2}],
        "notes":[{"fileId":file_id,"text":"Move the blue shot first","time":0.6}]}),
        "user",
        None,
    )?;
    let inspection = f
        .invoke("video_revision", json!({"from":"first","start":0.6}))
        .await?;
    assert_eq!(inspection["items"][0]["id"], "s2");
    assert_eq!(inspection["items"][0]["previous"], "s1");
    assert_eq!(inspection["items"][0]["feedback"][0], p["notes"][0]["id"]);
    let companion = f
        .plan(&json!({"from":"first","scope":"edit","name":"another","storyFormat":"short"}))
        .await?;
    assert!(companion.get("replacement").is_none());
    let episode = f
        .plan(&json!({"from":"first","scope":"edit","name":"another","episode":2}))
        .await?;
    assert!(episode.get("replacement").is_none());
    let direct =
        json!({"from":"first","scope":"edit","name":"another","storyFormat":"long","episode":2});
    let mut same = direct.clone();
    same["sameCut"] = json!(true);
    assert_eq!(f.plan(&same).await?["replacement"]["id"], file_id);
    let file = f.file(&first["fileId"])?;
    let mut review = json!({"fileId":file_id,"time":0.6,"end":0.9,
        "changedAt":file.get("changedAt").unwrap_or(&file["createdAt"])});
    let focused = f.plan_for_review(&direct, &review).await?;
    assert_eq!(focused["replacement"]["id"], file_id);
    assert_eq!(
        focused["context"]["focus"],
        json!({"start":0.6,"end":0.9,"ids":["s2"],"count":1})
    );
    same["sameCut"] = json!(false);
    assert!(
        f.plan_for_review(&same, &review)
            .await?
            .get("replacement")
            .is_none()
    );
    review["changedAt"] = json!("earlier");
    let stale = f.plan_for_review(&direct, &review).await.unwrap_err();
    assert_eq!(status(&stale), 409);
    assert!(stale.to_string().contains("review changed"));
    let mut plan=f.plan(&json!({"from":"first","scope":"fix","name":"second","request":"Move the blue shot first."})).await?;
    assert_eq!(plan["replacement"]["id"], first["fileId"]);
    assert_eq!(plan["context"]["visual"], true);
    let patches = json!([{"id":"s2","after":null},{"id":"s1","src":[0.24,0.8]}]);
    let second = f
        .dispatch(
            "video_revision",
            json!({"from":"first","name":"second","patches":patches}),
            &json!({"stage":"bulk"}),
        )
        .await?;
    assert_eq!(second["registered"], true, "{second}");
    assert_eq!(second["reuse"], json!({"encoded":1,"reused":1,"total":2}));
    assert_eq!(second["media"]["frames"], 29);
    assert_eq!(second["diff"]["reusedSourceRanges"], 1);
    assert_eq!(second["peakDb"], -96);
    assert!(f.file(&second["fileId"])?.get("previousId").is_none());
    assert_eq!(f.file(&first["fileId"])?["retired"], false);
    f.finish(&mut plan, "bulk", "Done", &Value::Null).await?;
    let successor = f.file(&second["fileId"])?;
    assert_eq!(successor["previousId"], first["fileId"]);
    assert_eq!(successor["format"], "long");
    assert_eq!(f.file(&first["fileId"])?["retired"], true);
    assert_eq!(f.store.get(f.id())?["notes"][0]["fileId"], second["fileId"]);
    assert_eq!(fs::read(f.dir.join("Drafts/Video/first.mp4"))?, original);
    let outside = f
        .invoke(
            "video_revision",
            json!({"from":"second","name":"too-late","patches":[{"id":"s2","src":[0.25,1.4]}]}),
        )
        .await?;
    assert_eq!(outside["rendered"], false);
    assert_eq!(outside["validation"]["items"][0]["sourceIndex"], 1);
    assert_eq!(load_video_timeline(&f.dir, "first", None)?["revision"], 2);
    Ok(())
}

#[tokio::test]
async fn visual_replacement_preserves_staged_format_and_handles_missing_predecessor() -> Result<()>
{
    let f = Fixture::new()?;
    f.visual()?;
    let first = f
        .invoke("video_rough_cut", Fixture::visual_request("original"))
        .await?;
    f.store.release(
        f.id(),
        first["fileId"].as_str().unwrap(),
        &json!({"format":"short"}),
        "user",
        None,
    )?;
    let next = f
        .invoke(
            "video_revision",
            json!({"from":"original","name":"revised","patches":[{"id":"s1","src":[0.24,0.8]}]}),
        )
        .await?;
    let file = f.file(&next["fileId"])?;
    assert_eq!(file["previousId"], first["fileId"], "{next}");
    assert_eq!(file["format"], "short");
    fs::remove_file(f.dir.join("Drafts/Video/revised.mp4"))?;
    let last = f
        .invoke(
            "video_revision",
            json!({"from":"revised","name":"last","patches":[{"id":"s1","src":[0.28,0.8]}]}),
        )
        .await?;
    assert_eq!(last["registered"], true);
    assert!(
        last["warning"]
            .as_str()
            .unwrap()
            .contains("not linked as a replacement")
    );
    assert!(f.file(&last["fileId"])?.get("previousId").is_none());
    Ok(())
}

#[tokio::test]
async fn cancelled_changed_and_retimed_outputs_leave_original_notes_in_place() -> Result<()> {
    let f = Fixture::new()?;
    f.visual()?;
    let first = f
        .invoke("video_rough_cut", Fixture::visual_request("base"))
        .await?;
    let project = f.store.update(
        f.id(),
        &json!({"notes":[{"fileId":first["fileId"],"text":"Keep the timing"}]}),
        "user",
        None,
    )?;
    let mut fix = f
        .plan(&json!({"scope":"fix","from":"base","name":"edited"}))
        .await?;
    let rendered = f
        .invoke(
            "render_video",
            json!({"timeline":"base","revision":1,"name":"edited","inheritFrom":"base"}),
        )
        .await?;
    let path = f.dir.join(rendered["path"].as_str().unwrap());
    let mut bytes = fs::read(&path)?;
    bytes.extend_from_slice(b"swapped");
    fs::write(&path, bytes)?;
    let edited = f.store.add_local_file(
        f.id(),
        &json!({"name":"edited.mp4","kind":"draft","mode":"video"}),
        &path,
        "agent",
    )?;
    let changed = f
        .finish(&mut fix, "bulk", "Done", &Value::Null)
        .await
        .unwrap_err();
    assert!(
        changed.to_string().contains("Rendered video changed"),
        "{changed}"
    );
    assert!(f.file(&edited["id"])?.get("previousId").is_none());

    let mut redesign = f
        .plan(&json!({"scope":"redesign","from":"base","name":"retimed"}))
        .await?;
    let retimed = f
        .dispatch(
            "video_revision",
            json!({"from":"base","name":"retimed","patches":[{"id":"s1","src":[0.24,0.8]}]}),
            &json!({"stage":"bulk"}),
        )
        .await?;
    let cancel = CancellationToken::new();
    cancel.cancel();
    let mut job = json!({"project":f.id(),"info":{"role":"bulk","report":"Done"}});
    let stop = finish_stage(&mut redesign, &mut job, &f.store, &f.dir, cancel)
        .await
        .unwrap_err();
    assert_eq!(status(&stop), 499);
    let rejected = f
        .finish(&mut redesign, "bulk", "Done", &Value::Null)
        .await
        .unwrap_err();
    assert!(
        rejected.to_string().contains("changed timing or sound"),
        "{rejected}"
    );
    assert!(f.file(&retimed["fileId"])?.get("previousId").is_none());
    assert_eq!(f.file(&first["fileId"])?["retired"], false);
    assert_eq!(f.store.get(f.id())?["notes"], project["notes"]);
    Ok(())
}

#[tokio::test]
async fn single_source_audio_and_transcript_modes_match_their_draft_requirements() -> Result<()> {
    let f = Fixture::new()?;
    f.visual()?;
    write_json(
        &f.dir.join("Work/words.json"),
        &json!({"duration":2,"segments":[]}),
    )?;
    let mut cut = json!({"name":"silent","source":"Source/red.mp4","ranges":[[0.2,0.8]],"width":64,"height":64,"fps":25});
    let silent = f.invoke("video_rough_cut", cut.clone()).await?;
    assert_eq!(silent["registered"], true);
    assert_eq!(silent["peakDb"], -96);
    let trim = f
        .invoke(
            "video_revision",
            json!({"from":"silent","name":"silent-trim","patches":[{"id":"s1","src":[0.2,0.68]}]}),
        )
        .await?;
    assert_eq!(trim["media"]["frames"], 12);
    cut["name"] = json!("needs-audio");
    cut["transcript"] = json!("Work/words.json");
    let voice = f.invoke("video_rough_cut", cut).await?;
    assert_eq!(voice["rendered"], false);
    assert_eq!(voice["validation"]["audioRequired"], true);
    assert_eq!(voice["validation"]["audioAnalysis"], Value::Null);

    let arcs = f.plan(&json!({"scope":"arcs","name":"proposals","transcript":"Work/words.json","storyFormat":"both"})).await?;
    assert_eq!(arcs["roles"], json!(["research"]));
    assert_eq!(arcs["sources"], json!([]));
    let err = f
        .plan(&json!({"scope":"first-cut","name":"cut","transcript":"Work/words.json"}))
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("synchronized source video"),
        "{err}"
    );

    let blue = f.invoke("video_rough_cut",json!({"name":"blue","source":"Source/blue.mp4","ranges":[[0,1]],"width":96,"height":64,"fps":25})).await?;
    assert_eq!(blue["registered"], true, "{blue}");
    for scope in ["arcs", "fix"] {
        let result = f
            .plan(&json!({"scope":scope,"from":"blue","name":"next"}))
            .await
            .unwrap_err();
        assert!(
            result.to_string().contains("synchronized transcript"),
            "{result}"
        );
    }
    Ok(())
}
