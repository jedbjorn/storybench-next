use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use storybench_core::{Result, status, write_json};
use storybench_store::{Store, templates};
use storybench_video::{
    call, capture_video_input, create_video_timeline, edit_video_timeline, has_authored_beats,
    load_video_timeline, query_video_transcript, read_brief_for_timeline, story_for, video_story,
    video_timeline_diff,
};
use tokio_util::sync::CancellationToken;

fn files(dir: &Path) -> Result<()> {
    fs::create_dir(dir.join("Source"))?;
    fs::create_dir(dir.join("Work"))?;
    fs::write(dir.join("Source/movie.mp4"), "source bytes")?;
    Ok(())
}

#[test]
fn edit_plan_retains_ids_and_fails_atomically() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    files(dir)?;
    let plan = json!([
        {"section":"Opening","src":[2,4],"visual":"Wide","headline":"Original opening","detail":"Keep speaker"},
        {"section":"Context","src":[6,8],"visual":"Crop"},
        {"section":"Result","src":[11,12]},
        {"section":"Credits","src":[14,16]}
    ]);
    write_json(&dir.join("Work/plan.json"), &plan)?;
    let first = create_video_timeline(
        dir,
        "long-cut",
        &json!({"source":"Source/movie.mp4","plan":"Work/plan.json"}),
    )?;
    let rows = &first["segments"];
    let second = edit_video_timeline(
        dir,
        "long-cut",
        &json!({"baseRevision":1,"edits":[
            {"op":"update","id":rows[0]["id"],"patch":{"headline":"New opening","detail":null}},
            {"op":"update","id":rows[2]["id"],"patch":{"src":[10.5,12]}},
            {"op":"remove","id":rows[1]["id"]},
            {"op":"move","id":rows[3]["id"],"after":rows[0]["id"]},
            {"op":"insert","after":null,"segment":{"src":[1,2],"section":"Cold open"}}
        ]}),
    )?;
    assert_eq!(second["revision"], 2);
    for (out, original) in [(1, 0), (2, 3), (3, 2)] {
        assert_eq!(second["segments"][out]["id"], rows[original]["id"]);
    }
    assert!(second["segments"][1].get("detail").is_none());
    assert_eq!(load_video_timeline(dir, "long-cut", Some(1))?, first);
    assert_eq!(
        storybench_core::read_json(&dir.join("Work/plan.json"))?,
        plan
    );
    assert_eq!(
        video_timeline_diff(&first, &second)["counts"],
        json!({"added":1,"removed":1,"updated":2,"moved":2,"reusedSourceRanges":2})
    );
    assert_eq!(
        edit_video_timeline(dir, "long-cut", &json!({"baseRevision":2,"edits":[]}))?,
        second
    );
    let stale = edit_video_timeline(dir, "long-cut", &json!({"baseRevision":1})).unwrap_err();
    assert_eq!(status(&stale), 409);
    assert!(stale.to_string().contains("revision 2"));
    let bad = edit_video_timeline(
        dir,
        "long-cut",
        &json!({"baseRevision":2,"edits":[
        {"op":"remove","id":rows[0]["id"]},{"op":"remove","id":"unknown"}]}),
    )
    .unwrap_err();
    assert_eq!(status(&bad), 404);
    assert_eq!(load_video_timeline(dir, "long-cut", None)?, second);
    Ok(())
}

#[test]
fn input_rebinding_and_visual_index_changes_affect_reuse() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    files(dir)?;
    let source = "Source/movie.mp4";
    assert!(
        create_video_timeline(
            dir,
            "bad",
            &json!({"source":"../movie.mp4","segments":[{"src":[0,1]}]})
        )
        .unwrap_err()
        .to_string()
        .contains("portable")
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(dir.join("Source"), dir.join("Alias"))?;
        assert!(
            capture_video_input(dir, "Alias/movie.mp4", "source")
                .unwrap_err()
                .to_string()
                .contains("symbolic link")
        );
    }
    let before = create_video_timeline(
        dir,
        "new-cut",
        &json!({"source":source,"segments":[{"src":[0,1]}]}),
    )?;
    fs::write(dir.join(source), "new source bytes")?;
    let stale = edit_video_timeline(dir, "new-cut", &json!({"baseRevision":1})).unwrap_err();
    assert_eq!(status(&stale), 409);
    let after = edit_video_timeline(dir, "new-cut", &json!({"baseRevision":1,"source":source}))?;
    assert_eq!(before["segments"], after["segments"]);
    assert_eq!(
        video_timeline_diff(&before, &after)["inputs"],
        json!(["source"])
    );
    assert_eq!(
        video_timeline_diff(&before, &after)["counts"]["reusedSourceRanges"],
        0
    );
    fs::write(dir.join("Source/other.webm"), "second source")?;
    let sources = json!([source, "Source/other.webm"]);
    for bad in [
        json!({"src":[0,1]}),
        json!({"src":[0,1],"sourceIndex":2}),
        json!({"duration":1,"sourceIndex":0}),
    ] {
        assert!(
            create_video_timeline(
                dir,
                "bad-index",
                &json!({"sources":sources,"segments":[bad]})
            )
            .is_err()
        );
    }
    let visual = create_video_timeline(
        dir,
        "visual",
        &json!({"sources":sources,"segments":[{"id":"one","src":[0,1],"sourceIndex":0}]}),
    )?;
    assert_eq!(visual["source"], visual["sources"][0]);
    assert!(
        edit_video_timeline(dir, "visual", &json!({"baseRevision":1,"source":source})).is_err()
    );
    let updated = edit_video_timeline(
        dir,
        "visual",
        &json!({"baseRevision":1,"edits":[{"op":"update","id":"one","patch":{"sourceIndex":1}}]}),
    )?;
    let diff = video_timeline_diff(&visual, &updated);
    assert_eq!(
        diff["changes"][0],
        json!({"id":"one","fields":["sourceIndex"],"fromSourceIndex":0,"sourceIndex":1})
    );
    assert_eq!(diff["counts"]["reusedSourceRanges"], 0);
    let insert = edit_video_timeline(
        dir,
        "visual",
        &json!({"baseRevision":2,"edits":[{"op":"update","id":"one","patch":{"duration":1.5}}]}),
    )?;
    assert_eq!(insert["segments"][0], json!({"id":"one","duration":1.5}));
    Ok(())
}

#[test]
fn simultaneous_edits_share_the_revision_lock() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    files(dir)?;
    create_video_timeline(
        dir,
        "edit",
        &json!({"source":"Source/movie.mp4","segments":[{"id":"s","src":[0,1]}]}),
    )?;
    std::thread::scope(|scope| {
        let requests = (0..4)
            .map(|i| {
                scope.spawn(move ||edit_video_timeline(dir,"edit",&json!({
            "baseRevision":1,"edits":[{"op":"update","id":"s","patch":{"headline":format!("v{i}")}}]
        })))
            })
            .collect::<Vec<_>>();
        let mut writes = 0;
        for handle in requests {
            match handle.join().unwrap() {
                Ok(_) => writes += 1,
                Err(e) => assert_eq!(status(&e), 409, "{e}"),
            }
        }
        assert_eq!(writes, 1);
    });
    assert_eq!(load_video_timeline(dir, "edit", None)?["revision"], 2);
    Ok(())
}

#[test]
fn transcript_ranges_include_overlaps_and_search_crosses_segments() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    files(dir)?;
    let transcript = json!({"duration":5,"audio":"irrelevant.wav","segments":[
        {"start":0.4,"end":1.2,"text":"Keep this","words":[{"word":"Keep","start":0.4,"end":0.8},{"word":"this","start":0.9,"end":1.2,"p":0.95}]},
        {"start":1.3,"end":2.1,"text":"Part, please","words":[{"word":"Part,","start":1.3,"end":1.5},{"word":"please","start":1.6,"end":2.1}]}
    ]});
    let file = dir.join("Work/words.json");
    write_json(&file, &transcript)?;
    let input = capture_video_input(dir, "Work/words.json", "json")?;
    let page = query_video_transcript(
        dir,
        &input,
        &json!({"view":"words","start":0.8,"end":1.6,"limit":2}),
    )?;
    assert_eq!(page["total"], 4);
    assert_eq!(page["nextOffset"], 2);
    assert_eq!(page["items"][0]["word"], "Keep");
    assert_eq!(page["items"][1]["p"], 0.95);
    let found = query_video_transcript(dir, &input, &json!({"search":"THIS ｐａｒｔ"}))?;
    assert_eq!(
        found["items"],
        json!([{"start":0.9,"end":1.5,"text":"this Part,"}])
    );
    assert!(!found.to_string().contains("irrelevant"));
    fs::write(file, "[]")?;
    assert_eq!(
        status(&query_video_transcript(dir, &input, &json!({})).unwrap_err()),
        409
    );
    Ok(())
}

#[test]
fn story_excludes_scaffolding_and_bounds_escaped_json() {
    for name in ["blank", "walkthrough", "youtube", "hype"] {
        let beats = templates()[name]["beats"]
            .as_array()
            .unwrap()
            .iter()
            .map(|title| json!({"title":title}))
            .collect::<Vec<_>>();
        let project = json!({"template":name,"beats":beats,"brief":"  Teaching a beginner   "});
        assert!(!has_authored_beats(&project));
        assert_eq!(
            video_story(&project),
            json!({"brief":"Teaching a beginner"})
        );
    }
    let beats = (0..60)
        .map(|i| {
            json!({"title":format!("Row {i}"),"body":"\u{1}".repeat(9000),
        "speakerNotes":"🎬".repeat(3000),"assets":["one","two","three"]})
        })
        .collect::<Vec<_>>();
    let project = json!({"brief":"x".repeat(5000),"files":[{"path":"private.json"}],"beats":beats,
        "shortBeats":[{"title":"A","episode":1},{"title":"B","episode":2}]});
    let story = video_story(&project);
    assert_eq!(story["truncated"], true);
    assert_eq!(story["beats"][19]["title"], "Row 19");
    assert_eq!(story["beats"][0]["assets"], json!(["one", "two"]));
    assert!(story.to_string().encode_utf16().count() <= 10000);
    assert!(!story.to_string().contains("private.json"));
    assert_eq!(
        story_for(&project, Some("short"), Some(2))["beats"],
        json!([{"title":"B","episode":2}])
    );
}

async fn brief(store: &Store, project: &Value, mut args: Value) -> Result<Value> {
    args["projectId"] = project["id"].clone();
    args["brief"] = json!("summary");
    call(
        store,
        "video_brief",
        args,
        &Value::Null,
        CancellationToken::new(),
    )
    .await
}

#[tokio::test]
async fn grounded_brief_never_persists_private_or_superseded_quotes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let project = store.create(&json!({"name":"Brief","template":"blank"}), "user")?;
    let folder = store.project_folder(project["id"].as_str().unwrap())?;
    let transcript = "Work/remarks.json";
    let lines = [
        (1., "Three jars spoiled."),
        (5., "Four jars spoiled."),
        (9., "Code 4821."),
        (13., "Start again."),
        (17., "We tested ten jars."),
    ];
    let segments = lines
        .into_iter()
        .map(|(start, line)| {
            let words = line
                .split_whitespace()
                .enumerate()
                .map(|(i, word)| {
                    json!({"word":word,
            "start":start+i as f64/4.,"end":start+(i+1) as f64/4.})
                })
                .collect::<Vec<_>>();
            json!({"start":start,"end":start+words.len() as f64/4.,"words":words,"text":line})
        })
        .collect::<Vec<_>>();
    write_json(
        &folder.join(transcript),
        &json!({"duration":22,"segments":segments}),
    )?;
    let entries = json!([
        {"kind":"claim","text":"Ten jars were tested.","cite":[{"start":16.9,"end":18.2,"quote":"we tested ten jars."}]},
        {"kind":"correction","text":"Four jars spoiled.","cite":[{"start":5,"end":6,"quote":"Four jars spoiled."}],
            "supersedes":[{"start":0.9,"end":1.8,"quote":"Three jars spoiled."}]},
        {"kind":"private","reason":"personal","cite":[{"start":8.9,"end":10.1,"quote":"4821."}]},
        {"kind":"avoid","cite":[{"start":12.9,"end":14,"quote":"Start again."}]}
    ]);
    let save = json!({"transcript":transcript,"change":{"entries":entries}});
    let mut bad = save.clone();
    bad["change"]["entries"][0]["text"] = json!("Use code 4821.");
    assert!(
        brief(&store, &project, bad)
            .await
            .unwrap_err()
            .to_string()
            .contains("repeats restricted evidence")
    );
    let mut bad = save.clone();
    bad["change"]["entries"][0]["cite"][0]["quote"] = json!("Made up");
    assert!(
        brief(&store, &project, bad)
            .await
            .unwrap_err()
            .to_string()
            .contains("does not match")
    );
    let saved = brief(&store, &project, save.clone()).await?;
    assert_eq!(
        saved,
        json!({"brief":"summary","briefRevision":1,"transcript":transcript,"stale":false,"entries":4})
    );
    let filtered = brief(
        &store,
        &project,
        json!({"kind":"correction","search":"FOUR","includeQuotes":true}),
    )
    .await?;
    assert_eq!(
        filtered["items"][0]["cite"],
        json!([{"start":5,"end":5.75,"quote":"Four jars spoiled."}])
    );
    let disk = fs::read_to_string(folder.join(".storybench-video/briefs/summary.json"))?;
    for quote in ["4821", "Three jars spoiled", "Start again"] {
        assert!(!disk.contains(quote));
    }
    let no_match = read_brief_for_timeline(
        &folder,
        "summary",
        &json!({"transcript":{"path":"other.json","fingerprint":"other"}}),
    )?;
    assert_eq!(no_match["reason"], "timelineTranscriptMismatch");
    assert_eq!(no_match["entries"], json!([]));
    write_json(
        &folder.join(transcript),
        &json!([{"start":3,"end":6,"text":"Half, then half again."}]),
    )?;
    let stale = brief(&store, &project, json!({})).await?;
    assert_eq!(stale["reason"], "transcriptChanged");
    assert_eq!(stale["items"], json!([]));
    assert_eq!(
        status(&brief(&store, &project, save).await.unwrap_err()),
        409
    );
    let mut old = json!({"transcript":transcript,"change":{"baseRevision":1,"entries":[
        {"kind":"claim","text":"Halve twice.","cite":[{"start":3,"end":6,"quote":"half"}]}]}});
    assert!(
        brief(&store, &project, old.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("repeats")
    );
    old["change"]["entries"][0]["cite"][0]["quote"] = json!("half again");
    assert_eq!(brief(&store, &project, old).await?["briefRevision"], 2);
    Ok(())
}

#[tokio::test]
async fn partial_words_cannot_hide_complete_or_repeated_segment_quotations() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let project = store.create(&json!({"name":"Brief","template":"blank"}), "user")?;
    let folder = store.project_folder(project["id"].as_str().unwrap())?;
    let transcript = "Work/segments.json";
    let save = json!({"transcript":transcript,"change":{"entries":[
        {"kind":"claim","text":"Cheering.","cite":[{"start":0,"end":3,"quote":"go, go"}]}
    ]}});
    write_json(
        &folder.join(transcript),
        &json!([{"start":0,"end":3,"text":"Go, go! Chicago, go, go!"}]),
    )?;
    let repeated = brief(&store, &project, save.clone()).await.unwrap_err();
    assert!(repeated.to_string().contains("quote repeats"), "{repeated}");
    write_json(
        &folder.join(transcript),
        &json!([{"start":0,"end":3,"text":"Chicago, go, go!"}]),
    )?;
    brief(&store, &project, save).await?;
    let saved = brief(&store, &project, json!({"includeQuotes":true})).await?;
    assert_eq!(
        saved["items"][0]["cite"],
        json!([{"start":0,"end":3,"quote":"go, go"}])
    );
    Ok(())
}
