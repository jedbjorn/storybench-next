use std::{fs, path::Path};

use serde_json::{Value, json};
use storybench_core::{Result, status, uuid};
use storybench_store::Store;

use super::*;

fn markdown(title: &str) -> String {
    ARC_TEMPLATE.replace("# Arc title", &format!("# {title}"))
}

fn deck() -> Value {
    json!({
        "baseRevision": 0, "name": "Deck options", "model": "fixture",
        "inputs": {"kind": "slides", "sources": []},
        "documents": [markdown("Show the example"), markdown("Start with the problem")],
    })
}

fn video(folder: &Path) -> Result<Value> {
    fs::create_dir(folder.join("Source"))?;
    fs::write(folder.join("Source/demo.mp4"), b"fixture footage")?;
    let source = crate::capture_video_input(folder, "Source/demo.mp4", "source")?;
    Ok(json!({
        "baseRevision": 0, "name": "Edit options", "model": "fixture", "inputs": {"sources": [source]},
        "documents": [markdown("One"), markdown("Two"), markdown("Three")],
    }))
}

#[test]
fn renders_canonical_documents_and_editable_beats() -> Result<()> {
    let source = markdown("Keep the *point*")
        .replace(
            "One short paragraph about the proposed story.",
            "**Keep** A & B and `<clip>`.",
        )
        .replace("Describe the opening.", "> Show the result first.")
        .replace(
            "1. First beat.\n2. Next beat.",
            "2) Dr. Smith greets the class. Show the audience.\n3) End in the workshop.",
        );
    let arc = render_arc(&source, false)?;
    assert_eq!(arc["title"], "Keep the point");
    assert_eq!(arc["summary"], "Keep A & B and <clip>.");
    assert_eq!(
        arc["beats"][1],
        json!({"title": "Dr. Smith greets the class.", "body": "Show the audience."})
    );
    assert_eq!(
        arc["sections"][0]["html"],
        "<p><strong>Keep</strong> A &amp; B and <code>&lt;clip&gt;</code>.</p>\n"
    );
    assert_eq!(
        arc["sections"][2]["html"],
        "<ol start=\"2\">\n<li>Dr. Smith greets the class. Show the audience.</li>\n<li>End in the workshop.</li>\n</ol>\n"
    );
    assert_eq!(render_arc(arc["markdown"].as_str().unwrap(), false)?, arc);
    Ok(())
}

#[test]
fn rejects_disallowed_markdown_instead_of_discarding_it() {
    for (form, reason) in [
        ("visible <!-- hidden -->", "raw HTML or comments"),
        ("[external](javascript:alert(1))", "cannot contain links"),
        ("Read //example.com", "cannot contain links"),
        (
            "[hidden]: https://example.com\n\nVisible",
            "hidden link definitions",
        ),
        ("![image](local.png)", "cannot contain images"),
        ("- [x] hidden note", "plain list items"),
        ("> [!class1]\n> Hidden converter directive", "plain quotes"),
        ("clip.mp4", "standalone video references"),
        ("visible &#8203;", "invisible control"),
        ("Visible. {onclick='unsafe'}", "custom attributes"),
    ] {
        let source = ARC_TEMPLATE.replace("Describe the opening.", form);
        let failure = render_arc(&source, false).unwrap_err();
        assert_eq!(status(&failure), 400);
        assert!(failure.to_string().contains(reason), "{form}: {failure}");
    }
    let hidden = markdown("One").replace("# One", "---\ntitle: One # two\ntags: []\n---");
    assert!(
        render_arc(&hidden, false)
            .unwrap_err()
            .to_string()
            .contains("comments")
    );
}

#[test]
fn pair_is_validated_before_publishing_and_browser_payload_omits_pins() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let folder = dir.path();
    let id = uuid();
    let long = video(folder)?;
    let mut shorts = json!({"baseRevision": 1, "documents": long["documents"]});
    assert_eq!(
        status(&save_arc_round(folder, &id, &long, Some(&shorts)).unwrap_err()),
        409
    );
    assert!(!folder.join("Arcs").exists());
    assert_eq!(arc_index(folder, &id, None)?["revision"], 0);
    shorts["baseRevision"] = json!(0);
    let mut broken = shorts.clone();
    broken["documents"][1] = json!("# Missing sections");
    assert!(save_arc_round(folder, &id, &long, Some(&broken)).is_err());
    assert!(!folder.join("Arcs").exists());
    let saved = save_arc_round(folder, &id, &long, Some(&shorts))?;
    assert_eq!(saved["revision"], 1);
    assert_eq!(saved["companion"]["revision"], 1);
    let short = saved["companion"]["round"]["id"].as_str().unwrap();
    let production = json!({"id": id, "mode": "video", "revision": 8, "beats": []});
    let opened = read_story_options(folder, &production, Some(short), None)?;
    assert_eq!(opened["storyFormat"], "short");
    assert_eq!(opened["both"], true);
    let browser = browser_arcs(&opened, &production)?;
    assert_eq!(
        browser["round"]["inputs"]["sources"],
        json!(["Source/demo.mp4"])
    );
    assert!(!browser.to_string().contains("fingerprint"));
    assert_eq!(
        browser["story"],
        json!({"revision": 8, "count": 0, "hasAuthoredBeats": false})
    );
    fs::write(folder.join("Source/demo.mp4"), b"changed evidence")?;
    let stale = read_arc_state(folder, &id, Some(short), Some("short"))?;
    assert_eq!(stale["round"]["stale"], true);
    assert!(
        stale["round"]["reason"]
            .as_str()
            .unwrap()
            .contains("Source footage changed")
    );
    Ok(())
}

#[test]
fn deck_discussion_edits_a_round_and_store_restores_the_original_story() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::new(dir.path())?;
    let project = store.create(&json!({"name": "Demo deck", "mode": "slides"}), "user")?;
    let id = project["id"].as_str().unwrap();
    store.update(id, &json!({"beats": [{"title": "Original", "body": "Keep the hook.", "speakerNotes": "Wait."}]}), "user", None)?;
    let folder = store.project_folder(id)?;
    let mut owner = json!({"cwd": folder, "workers": [], "mode": "slides", "provider": "fixture", "version": 4});
    let saved = discuss_arcs(
        &mut owner,
        &json!({"projectId": id, "baseRevision": 0, "documents": deck()["documents"]}),
    )?;
    assert_eq!(owner["version"], 5);
    assert_eq!(owner["revisedArcs"], saved["round"]);
    let parent = saved["round"].as_str().unwrap();
    let revise = json!({"projectId": id, "baseRevision": 1, "round": parent, "documents": [markdown("Use a callback")]});
    assert_eq!(status(&discuss_arcs(&mut owner, &revise).unwrap_err()), 409);
    owner["revisedArcs"] = Value::Null;
    let revised = discuss_arcs(&mut owner, &revise)?;
    let round = revised["round"].as_str().unwrap();
    assert_eq!(
        read_arc_state(&folder, id, Some(round), None)?["round"]["parent"],
        parent
    );
    assert!(
        resolve_arcs(
            &folder,
            id,
            &json!({"scope": "arcs", "escalate": true, "round": round})
        )
        .is_err()
    );

    // GET Story reconciles the newly visible Markdown before the browser
    // submits the production revision with its choice.
    let project = store.get(id)?;
    let pick = json!({"action": "choose", "revision": 2, "round": round, "index": 0, "projectRevision": project["revision"]});
    let failure = decide_arc(&store, id, &pick).unwrap_err();
    assert_eq!(status(&failure), 409);
    assert!(failure.to_string().contains("keep or replace"));
    let mut replace = pick;
    replace["story"] = json!("replace");
    let chosen = decide_arc(&store, id, &replace)?;
    let newer = store.get(id)?;
    assert_eq!(chosen["storyMode"], "replace");
    assert_eq!(newer["beats"][0]["title"], "Open");
    let restore = json!({
        "action": "restore", "revision": 3, "projectRevision": newer["revision"],
        "round": round, "version": chosen["versions"][0]["id"],
    });
    let restored = decide_arc(&store, id, &restore)?;
    assert_eq!(restored["chosen"], Value::Null);
    assert_eq!(store.get(id)?["beats"], project["beats"]);
    Ok(())
}

#[test]
fn rollback_preserves_the_index_unless_the_story_write_already_published() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let folder = dir.path();
    let id = uuid();
    let initial = save_arc_round(folder, &id, &deck(), None)?;
    let project = json!({"id": id, "mode": "slides", "revision": 1, "beats": [{"title": "Original"}], "files": []});
    let pick = json!({
        "action": "choose", "round": initial["round"]["id"], "index": 0,
        "revision": 1, "projectRevision": 1, "story": "replace"
    });
    let mut apply = |_: &Value, _: &str| Err(anyhow::anyhow!("manifest write failed"));
    assert!(store::decide(folder, &id, &pick, &project, &mut apply, &|| true).is_err());
    assert_eq!(arc_index(folder, &id, None)?["revision"], 1);
    assert!(store::decide(folder, &id, &pick, &project, &mut apply, &|| false).is_err());
    let index = arc_index(folder, &id, None)?;
    assert_eq!(index["revision"], 2);
    assert_eq!(index["versions"][0]["first"], "Original");
    Ok(())
}

#[test]
fn selected_series_uses_separate_episode_numbers_and_detects_a_changed_choice() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let folder = dir.path();
    let id = uuid();
    let mut next = video(folder)?;
    let first = markdown("A series");
    let part = &first[first.find("## Open").unwrap()..first.find("## Why this arc").unwrap()];
    next["documents"][0] =
        json!(first.replace("## Why this arc", &format!("{part}## Why this arc")));
    let saved = save_arc_round(folder, &id, &next, None)?;
    let round = saved["round"]["id"].as_str().unwrap();
    let project = json!({"id": id, "mode": "video", "revision": 1, "beats": [], "files": []});
    let pick = json!({
        "action": "choose", "round": round, "indexes": [0, 2], "revision": 1,
        "projectRevision": 1, "story": "replace",
    });
    let chosen = store::decide(
        folder,
        &id,
        &pick,
        &project,
        &mut |beats, title| {
            assert_eq!(title, "A series + Three");
            assert_eq!(beats[0]["episode"], 1);
            assert_eq!(beats[4]["episode"], 2);
            assert_eq!(beats[8]["episode"], 3);
            Ok(())
        },
        &|| true,
    )?;
    assert_eq!(chosen["chosen"]["indexes"], json!([0, 2]));
    let selection = resolve_arcs(
        folder,
        &id,
        &json!({"scope": "first-cut", "round": round, "episode": 3}),
    )?;
    assert_eq!(selection["selection"]["title"], "Three");
    let plan = json!({"arc": selection, "context": {}});
    check_arc_choice(&plan, folder, &id)?;
    let dismiss = json!({"action": "dismiss", "round": round, "revision": 2});
    store::decide(
        folder,
        &id,
        &dismiss,
        &project,
        &mut |_, _| unreachable!(),
        &|| true,
    )?;
    assert_eq!(
        status(&check_arc_choice(&plan, folder, &id).unwrap_err()),
        409
    );
    Ok(())
}

#[test]
fn scoped_visual_worker_requires_a_preview_and_saves_both_formats() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let folder = dir.path();
    let id = uuid();
    let data = video(folder)?;
    let mut plan = json!({
        "context": {"name": "Test", "scope": "arcs", "storyFormat": "both", "visual": true},
        "arc": resolve_arcs(folder, &id, &json!({"scope": "arcs", "storyFormat": "both"}))?,
        "sources": data["inputs"]["sources"], "version": {},
    });
    let mut job = json!({"plan": plan, "project": id, "info": {"model": "fixture", "started": true}, "aborted": true});
    let input = json!({"documents": data["documents"], "shortDocuments": [markdown("Short A"), markdown("Short B"), markdown("Short C")]});
    assert_eq!(status(&submit_pitches(&mut job, &input).unwrap_err()), 403);
    job["aborted"] = json!(false);
    assert_eq!(
        submit_pitches(&mut job, &input)?["validatedShorts"][1],
        "Short B"
    );
    assert!(
        save_pitches(&mut plan, &mut job, folder)
            .unwrap_err()
            .to_string()
            .contains("video_scout")
    );
    job["samples"] = json!([{"id": "v-00000000000000000000", "sourceIndex": 0, "time": 0.4}]);
    save_pitches(&mut plan, &mut job, folder)?;
    assert!(job.get("pitches").is_none());
    assert!(job.get("shortPitches").is_none());
    let report = job["info"]["report"].as_str().unwrap();
    assert!(report.contains("Long videos\nA. One") && report.contains("Shorts\nA. Short A"));
    assert_eq!(arc_index(folder, &id, Some("short"))?["revision"], 1);
    Ok(())
}

#[test]
fn pinned_draft_round_rejects_timeline_edits_and_reuses_its_evidence() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let folder = dir.path();
    let id = uuid();
    let mut next = video(folder)?;
    let source = "Source/demo.mp4";
    let name = "existing";
    fs::create_dir_all(folder.join("Drafts/Video"))?;
    fs::create_dir_all(folder.join("Work/Video/Renders").join(name))?;
    fs::write(folder.join("Drafts/Video/existing.mp4"), b"fixture render")?;
    fs::write(
        folder.join("Work/Video/Renders/existing/render.json"),
        b"{}",
    )?;
    let version = crate::create_video_timeline(
        folder,
        name,
        &json!({"source": source, "segments": [{"src": [0.0000001, 1.0]}]}),
    )?;
    let pins = capture_arc_draft(folder, name)?;
    next["inputs"]["from"] = json!(name);
    next["draft"] = pins["draft"].clone();
    next["render"] = json!({
        "manifest": pins["manifest"], "timeline": name, "revision": 1,
        "timelineFingerprint": crate::render::json_hash(&version),
    });
    let saved = save_arc_round(folder, &id, &next, None)?;
    let round = &saved["round"];
    let escalate = json!({"scope": "arcs", "round": round["id"], "escalate": true});
    let plan = resolve_arcs(folder, &id, &escalate)?;
    assert_eq!(plan["priorDraft"]["draft"], round["draft"]);
    assert_eq!(plan["priorDraft"]["render"], round["render"]);
    assert_eq!(plan["previous"][1]["title"], "Two");

    let mut changed = version;
    changed["segments"][0]["headline"] = json!("Edited after the render");
    fs::write(
        folder.join(".storybench-video/timelines/existing/1.json"),
        serde_json::to_string(&changed)?,
    )?;
    let stale = read_arc_state(folder, &id, round["id"].as_str(), None)?;
    assert_eq!(stale["round"]["stale"], true);
    assert!(
        stale["round"]["reason"]
            .as_str()
            .unwrap()
            .contains("timeline changed")
    );
    assert_eq!(
        status(&resolve_arcs(folder, &id, &escalate).unwrap_err()),
        409
    );
    Ok(())
}

#[cfg(unix)]
#[test]
fn a_linked_or_modified_document_cannot_back_a_choice() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let folder = dir.path();
    let id = uuid();
    let saved = save_arc_round(folder, &id, &deck(), None)?;
    let path = folder.join(saved["round"]["documents"][0]["path"].as_str().unwrap());
    let link = folder.join("linked.md");
    fs::hard_link(&path, &link)?;
    let state = read_arc_state(folder, &id, None, None)?;
    assert_eq!(state["round"]["documents"], json!([]));
    fs::remove_file(&link)?;
    assert_eq!(
        read_arc_state(folder, &id, None, None)?["round"]["stale"],
        false
    );
    fs::write(path, markdown("An out-of-band edit"))?;
    let stale = read_arc_state(folder, &id, None, None)?;
    assert_eq!(stale["round"]["stale"], true);
    assert_eq!(stale["round"]["documents"], json!([]));
    assert_eq!(
        save_arc_round(
            folder,
            &id,
            &json!({
                "baseRevision": 1, "name": "Replacement", "model": "fixture",
                "inputs": {"kind": "slides", "sources": []}, "documents": [markdown("New option")],
            }),
            None
        )?["revision"],
        2
    );
    Ok(())
}
