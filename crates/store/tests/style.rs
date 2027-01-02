use std::{
    fs,
    io::{self, Read},
    thread,
};

use anyhow::Context;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use storybench_core::{Result, read_json, status, write_json};
use storybench_store::{Store, StyleUpload, detached_uploads};
use tempfile::TempDir;

const LINK: &str = "https://example.com/brand";
const CONTENT: &[u8] = b"creative material";
const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

fn workspace() -> Result<(TempDir, Store)> {
    let dir = tempfile::tempdir()?;
    let store = Store::new(dir.path())?;
    Ok((dir, store))
}

fn id(value: &Value) -> &str {
    value["id"].as_str().unwrap()
}

fn reference_url(url: &str) -> Value {
    json!({"title": " Brand ", "role": "requirement", "instructions": " Study labels. ", "url": url})
}

fn upload_input(name: &str) -> Value {
    json!({"title": "Brand", "role": "requirement", "name": name})
}

fn analyzed(store: &Store, scope: Option<&str>, reference: &Value) -> Result<Value> {
    let mut prepared = store.reference(scope, "prepare", reference, "user")?;
    prepared["findings"] = " Deep blue inline labels. ".into();
    store.reference(scope, "analyze", &prepared, "agent")
}

fn proposal(reference: &Value, specimens: Value) -> Value {
    json!({
        "style": {"visuals": "Deep blue", "privacy": "Blur faces"},
        "summary": "Match reference",
        "sources": [{"id": reference["id"], "version": reference["version"]}],
        "specimens": specimens
    })
}

fn screenshot(field: &str, name: &str, ready: bool) -> StyleUpload {
    StyleUpload {
        field: field.into(),
        name: name.into(),
        ready,
        bytes: STANDARD.decode(PNG).unwrap(),
    }
}

#[test]
fn scoped_references_require_current_versions_and_explicit_preparation() -> Result<()> {
    let (_dir, store) = workspace()?;
    let project = store.create(&json!({"name": "Demo"}), "user")?;
    let scope = Some(id(&project));
    for invalid in [
        "file:///private.txt",
        "https://user:pass@example.com",
        "javascript:alert(1)",
        "mailto:other",
        "https:///example.com",
        "https://example.com\\hidden",
    ] {
        assert_eq!(
            status(
                &store
                    .reference(scope, "add", &reference_url(invalid), "user")
                    .unwrap_err()
            ),
            400,
            "{invalid}"
        );
    }
    let reference = store.reference(
        scope,
        "add",
        &reference_url(" HTTPS://EXAMPLE.COM:443/brand "),
        "user",
    )?;
    assert_eq!(reference["url"], LINK);
    assert_eq!(reference["title"], "Brand");
    assert_eq!(reference["instructions"], "Study labels.");
    assert_eq!(reference["status"], "new");
    assert_eq!(
        status(
            &store
                .reference(scope, "analyze", &reference, "agent")
                .unwrap_err()
        ),
        409
    );
    assert_eq!(
        status(
            &store
                .propose(scope, &proposal(&reference, json!([])), "agent")
                .unwrap_err()
        ),
        409
    );
    assert_eq!(
        status(
            &store
                .reference(None, "prepare", &reference, "user")
                .unwrap_err()
        ),
        409
    );
    let found = analyzed(&store, scope, &reference)?;
    assert_eq!(found["findings"], "Deep blue inline labels.");
    assert_eq!(
        status(
            &store
                .reference(scope, "remove", &reference, "user")
                .unwrap_err()
        ),
        409
    );
    assert_eq!(
        status(&store.reference_path(scope, id(&reference)).unwrap_err()),
        404
    );
    let mut edit = found.clone();
    edit["role"] = "example".into();
    let edit = store.reference(scope, "edit", &edit, "user")?;
    assert_eq!(edit["status"], "new");
    assert!(!edit.as_object().unwrap().contains_key("findings"));
    assert_eq!(
        status(
            &store
                .propose(scope, &proposal(&found, json!([])), "agent")
                .unwrap_err()
        ),
        409
    );
    let mut ready = store.reference(scope, "prepare", &edit, "user")?;
    ready["findings"] = "😀".repeat(2001).into();
    assert_eq!(
        status(
            &store
                .reference(scope, "analyze", &ready, "agent")
                .unwrap_err()
        ),
        400
    );
    assert_eq!(
        store.get(id(&project))?["references"][0]["version"],
        ready["version"]
    );
    assert!(
        store
            .update(id(&project), &json!({"references": []}), "user", None)
            .is_err()
    );
    assert!(
        store
            .configure(&json!({"proposal": null}), "user", None)
            .is_err()
    );
    Ok(())
}

#[test]
fn global_uploads_do_not_overwrite_and_refresh_on_external_changes() -> Result<()> {
    let (_dir, store) = workspace()?;
    let project = store.create(&json!({"name": "Style references"}), "user")?;
    assert_ne!(project["folder"], "Style references");
    let (a, b) = thread::scope(|scope| {
        let upload = || store.upload_reference(None, &upload_input("brand.pdf"), CONTENT);
        let a = scope.spawn(upload);
        let b = scope.spawn(upload);
        (a.join().unwrap().unwrap(), b.join().unwrap().unwrap())
    });
    assert_ne!(a["path"], b["path"]);
    assert_eq!(a["size"], CONTENT.len());
    let a_path = store.reference_path(None, id(&a))?;
    let b_path = store.reference_path(None, id(&b))?;
    let source = analyzed(&store, None, &a)?;
    let pending = store.propose(None, &proposal(&source, json!([])), "agent")?;
    assert_eq!(store.settings()?["proposal"]["stale"], false);
    fs::write(&a_path, "edited on disk")?;
    let settings = store.settings()?;
    let changed = settings["references"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == a["id"])
        .unwrap();
    assert_eq!(changed["status"], "new");
    assert_ne!(changed["version"], source["version"]);
    assert!(changed.get("findings").is_none());
    assert!(changed.get("stamp").is_none());
    assert_eq!(settings["proposal"]["stale"], true);
    assert_eq!(
        status(&store.decide(None, id(&pending), "approve").unwrap_err()),
        409
    );
    store.decide(None, id(&pending), "dismiss")?;
    fs::remove_file(&a_path)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&b_path, &a_path)?;
    assert_eq!(
        status(&store.reference_path(None, id(&a)).unwrap_err()),
        404
    );
    let settings = store.settings()?;
    let missing = settings["references"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == a["id"])
        .unwrap();
    assert_eq!(missing["status"], "missing");
    assert_eq!(missing["size"], 0);
    assert!(store.reference(None, "prepare", missing, "user").is_err());
    store.reference(None, "remove", &b, "user")?;
    assert_eq!(fs::read(&b_path)?, CONTENT);
    assert_eq!(
        detached_uploads(&store.root, &store.settings()?["references"])?,
        json!({"files": 1, "bytes": CONTENT.len()})
    );
    assert!(
        store
            .upload_reference(None, &upload_input("../escape.png"), CONTENT)
            .is_err()
    );
    Ok(())
}

#[test]
fn workspace_upload_interrupts_and_production_conflicts_leave_no_candidate() -> Result<()> {
    struct Interrupted(bool);

    impl Read for Interrupted {
        fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
            if self.0 {
                return Err(io::Error::other("upload cancelled"));
            }
            self.0 = true;
            output[..CONTENT.len()].copy_from_slice(CONTENT);
            Ok(CONTENT.len())
        }
    }

    let (_dir, store) = workspace()?;
    let input = upload_input("brand.pdf");
    let err = store
        .upload_reference(None, &input, Interrupted(false))
        .unwrap_err();
    assert!(err.to_string().contains("upload cancelled"));
    let reserved = store.root.join("Style references");
    assert_eq!(fs::read_dir(&reserved)?.count(), 0);
    assert_eq!(store.settings()?["references"], json!([]));
    fs::remove_dir(&reserved)?;
    let project = store.create(&json!({"name": "Legacy"}), "user")?;
    fs::rename(
        store.root.join(project["folder"].as_str().unwrap()),
        &reserved,
    )?;
    let err = store.upload_reference(None, &input, CONTENT).unwrap_err();
    assert!(err.to_string().contains("production directory"));
    assert!(!reserved.join("brand.pdf").exists());
    assert_eq!(
        detached_uploads(&store.root, &json!([]))?,
        json!({"files": 0, "bytes": 0})
    );
    Ok(())
}

#[test]
fn project_proposals_bind_specimens_and_inheritance_and_preserve_privacy() -> Result<()> {
    let (_dir, store) = workspace()?;
    let project = store.create(&json!({"name": "Pitch"}), "user")?;
    let project_id = id(&project);
    let scope = Some(project_id);
    store.update(
        project_id,
        &json!({"style": {"voice": "Measured", "privacy": "Blur email"}}),
        "user",
        None,
    )?;
    let reference = store
        .upload_reference(scope, &upload_input("example.png"), CONTENT)
        .context("uploading a project reference")?;
    let path = store
        .reference_path(scope, id(&reference))
        .context("locating the uploaded reference")?;
    let source =
        analyzed(&store, scope, &reference).context("preparing and analyzing the reference")?;
    let draft = store
        .add_file(
            project_id,
            &json!({"kind": "draft", "name": "preview.mp4"}),
            CONTENT,
            "user",
        )
        .context("adding the draft specimen")?;
    let input = proposal(
        &source,
        json!([{"projectId": project_id, "fileId": draft["id"]}]),
    );
    let foreign = proposal(
        &source,
        json!([{"projectId": "other", "fileId": draft["id"]}]),
    );
    assert_eq!(
        status(&store.propose(scope, &foreign, "agent").unwrap_err()),
        400
    );
    let asset = proposal(
        &source,
        json!([{"projectId": project_id, "fileId": reference["fileId"]}]),
    );
    assert_eq!(
        status(&store.propose(scope, &asset, "agent").unwrap_err()),
        409
    );
    let mut blank = input.clone();
    blank["style"] = json!({"voice": " \u{feff} "});
    assert_eq!(
        status(&store.propose(scope, &blank, "agent").unwrap_err()),
        400
    );
    let first = store
        .propose(scope, &input, "agent")
        .context("creating the first proposal")?;
    assert_eq!(first["stale"], false);
    assert!(first.get("seal").is_none());
    assert!(store.get(project_id)?["style"].get("visuals").is_none());
    store.configure(&json!({"style": {"voice": "Different"}}), "user", None)?;
    assert_eq!(store.get(project_id)?["proposal"]["stale"], true);
    assert_eq!(
        status(&store.decide(scope, id(&first), "approve").unwrap_err()),
        409
    );
    let next = store
        .propose(scope, &input, "agent")
        .context("replacing the stale proposal")?;
    assert_eq!(
        status(&store.decide(scope, id(&first), "dismiss").unwrap_err()),
        409
    );
    store.update(
        project_id,
        &json!({"brief": "Independent edit"}),
        "user",
        None,
    )?;
    store
        .decide(scope, id(&next), "approve")
        .context("approving the current proposal")?;
    let after = store
        .get(project_id)
        .context("reading the approved style")?;
    assert_eq!(after["proposal"], Value::Null);
    assert_eq!(
        after["style"],
        json!({"voice": "Measured", "visuals": "Deep blue", "privacy": "Blur email\nBlur faces"})
    );
    fs::remove_file(&path)?;
    assert_eq!(
        store
            .get(project_id)
            .context("reading the missing reference")?["references"][0]["status"],
        "missing"
    );
    fs::write(&path, "new")?;
    let restored = &store.get(project_id).with_context(|| {
        let warnings = store.list().map(|list| list["warnings"].clone());
        format!("reading the restored reference, library warnings {warnings:?}")
    })?["references"][0];
    assert_eq!(restored["status"], "new");
    assert!(restored.get("findings").is_none());
    assert_ne!(restored["fileId"], reference["fileId"]);
    assert_eq!(store.reference_path(scope, id(&reference))?, path);
    Ok(())
}

#[test]
fn shared_style_changes_invalidate_output_proposals() -> Result<()> {
    let (_dir, store) = workspace()?;
    let output = store.create(&json!({"name": "Talks", "projectOnly": true, "initial": {"name": "Keynote", "mode": "slides"}}), "user")?;
    let scope = Some(id(&output));
    let shared = output["productionId"].as_str().unwrap();
    let reference = store.reference(scope, "add", &reference_url(LINK), "user")?;
    let input = proposal(&analyzed(&store, scope, &reference)?, json!([]));
    let pending = store.propose(scope, &input, "agent")?;
    assert_eq!(store.get(id(&output))?["proposal"]["stale"], false);
    let catalog_stale = || -> Result<Value> {
        let catalog = store.catalog("")?;
        let row = catalog["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == output["id"])
            .context("finding the production in the catalog")?;
        Ok(row["proposal"]["stale"].clone())
    };
    assert_eq!(catalog_stale()?, false);
    store.update(
        shared,
        &json!({"style": {"visuals": "Must use green"}}),
        "user",
        None,
    )?;
    assert_eq!(store.get(id(&output))?["proposal"]["stale"], true);
    assert_eq!(catalog_stale()?, true);
    assert_eq!(
        status(&store.decide(scope, id(&pending), "approve").unwrap_err()),
        409
    );
    Ok(())
}

#[test]
fn global_specimens_invalidate_on_disk_change() -> Result<()> {
    let (_dir, store) = workspace()?;
    let project = store.create(&json!({"name": "Specimen"}), "user")?;
    let draft = store.add_file(
        id(&project),
        &json!({"kind": "draft", "name": "preview.mp4"}),
        CONTENT,
        "user",
    )?;
    let source = analyzed(
        &store,
        None,
        &store.reference(None, "add", &reference_url(LINK), "user")?,
    )?;
    let pending = store.propose(
        None,
        &proposal(
            &source,
            json!([{"projectId": project["id"], "fileId": draft["id"]}]),
        ),
        "agent",
    )?;
    assert_eq!(pending["stale"], false);
    fs::write(store.path(id(&project), id(&draft))?, "changed preview")?;
    assert_eq!(store.settings()?["proposal"]["stale"], true);
    assert_eq!(
        status(&store.decide(None, id(&pending), "approve").unwrap_err()),
        409
    );
    store.decide(None, id(&pending), "dismiss")?;
    assert!(store.settings()?["proposal"].is_null());
    Ok(())
}

#[test]
fn legacy_settings_and_productions_load_and_global_approval_survives_restart() -> Result<()> {
    let (_dir, store) = workspace()?;
    let project = store.create(&json!({"name": "Legacy"}), "user")?;
    let manifest = store
        .root
        .join(project["folder"].as_str().unwrap())
        .join(".storybench.json");
    let mut legacy = read_json(&manifest)?;
    legacy.as_object_mut().unwrap().shift_remove("references");
    legacy.as_object_mut().unwrap().shift_remove("proposal");
    legacy["style"]["delegation"] = "Old routing".into();
    write_json(&manifest, &legacy)?;
    let settings = store.root.join(".storybench/settings.json");
    write_json(
        &settings,
        &json!({
            "style": {"voice": "Measured", "delegation": "Old routing"},
            "policy": {"workDays": 3, "draftDays": 20, "automatic": false},
            "proposal": {"style": {"delegation": "Old proposed routing"}}
        }),
    )?;
    let initial = store.settings()?;
    assert_eq!(initial["style"], json!({"voice": "Measured"}));
    assert_eq!(initial["references"], json!([]));
    assert!(initial["proposal"].is_null());
    let project_data = store.get(id(&project))?;
    assert!(project_data["proposal"].is_null());
    assert_eq!(project_data["references"], json!([]));
    let reference = store.reference(None, "add", &reference_url(LINK), "user")?;
    let input = proposal(&analyzed(&store, None, &reference)?, json!([]));
    let pending = store.propose(None, &input, "agent")?;
    store.configure(&json!({"policy": {"workDays": 5}}), "user", None)?;
    let another = Store::new(&store.root)?;
    another.decide(None, id(&pending), "approve")?;
    let cfg = store.settings()?;
    assert_eq!(
        cfg["style"],
        json!({"voice": "Measured", "visuals": "Deep blue", "privacy": "Blur faces"})
    );
    assert_eq!(
        cfg["policy"],
        json!({"workDays": 5, "draftDays": 20, "automatic": false})
    );
    assert!(cfg["proposal"].is_null());
    assert_eq!(store.get(id(&project))?["style"], json!({}));
    Ok(())
}

#[test]
fn old_javascript_proposal_seal_stays_approvable() -> Result<()> {
    let (_dir, store) = workspace()?;
    // The seal was generated with the JS SHA-256 dependency array and JSON.stringify.
    let settings = json!({
        "style": {"voice": "Measured", "privacy": "Blur emails"},
        "policy": {"workDays": 7, "draftDays": 30, "automatic": false},
        "references": [{
            "id": "legacy-reference", "version": "legacy-version", "title": "Brand", "role": "example",
            "instructions": "", "url": "https://example.com/", "status": "analyzed", "findings": "Deep blue \u{2028} and teal\nThink small."
        }],
        "proposal": {
            "id": "legacy-proposal", "createdAt": "2026-01-02T03:04:05.678Z", "style": {"visuals": "Deep blue", "privacy": "Blur faces"},
            "summary": "Match reference", "sources": [{"id": "legacy-reference", "version": "legacy-version"}], "specimens": [],
            "seal": "a739115792a64a60c5f0479f848cc67f864b76f6afc9fb4b1bb35c53cc4035fe"
        }
    });
    write_json(&store.root.join(".storybench/settings.json"), &settings)?;
    assert_eq!(store.settings()?["proposal"]["stale"], false);
    store.decide(None, "legacy-proposal", "approve")?;
    assert_eq!(
        store.settings()?["style"]["privacy"],
        "Blur emails\nBlur faces"
    );
    Ok(())
}

#[test]
fn profile_screenshots_follow_field_scope_preparation_and_versions() -> Result<()> {
    let (_dir, store) = workspace()?;
    let video = store.create(&json!({"name": "Reports", "projectOnly": true, "initial": {"name": "Walkthrough", "mode": "video"}}), "user")?;
    let shared = video["productionId"].as_str().unwrap();
    let deck = store.create_output(
        shared,
        &json!({"name": "Companion", "mode": "slides"}),
        "user",
    )?;
    let other = store.create(&json!({"name": "Other project"}), "user")?;
    let style = json!({"visuals": "Keep our margins."});
    let mut request = json!({"style": style, "expectedStyle": {}, "remove": [], "prepare": []});
    assert!(
        store
            .save_style_profile(
                Some(shared),
                &request,
                vec![
                    screenshot("visuals", "Example.png", true),
                    screenshot("other", "Other.png", true)
                ]
            )
            .is_err()
    );
    assert!(
        store
            .save_style_profile(
                Some(shared),
                &request,
                vec![screenshot("visuals", "file.jpg", true)]
            )
            .is_err()
    );
    assert!(
        store
            .save_style_profile(
                Some(shared),
                &request,
                vec![screenshot("visuals", "../example.png", true)]
            )
            .is_err()
    );
    assert_eq!(store.get(shared)?["files"], json!([]));
    let before = store.get(shared)?["revision"].as_u64().unwrap();
    store.save_style_profile(
        Some(shared),
        &request,
        vec![
            screenshot("visuals", "Example.png", true),
            screenshot("voice", "Example.png", false),
        ],
    )?;
    let parent = store.get(shared)?;
    assert_eq!(parent["revision"].as_u64(), Some(before + 1));
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        for file in parent["files"].as_array().unwrap() {
            let path = store.path(shared, id(file))?;
            assert_eq!(path.metadata()?.file_attributes() & 0x100, 0);
        }
        assert_eq!(Store::new(&store.root)?.get(shared)?, parent);
    }
    let a = &parent["references"][0];
    let b = &parent["references"][1];
    assert_ne!(a["path"], b["path"]);
    assert_eq!(a["styleField"], "visuals");
    assert_eq!(b["styleField"], "voice");
    let shot = store.style_screenshots(id(&deck), Some(id(a)))?;
    assert_eq!(shot["mimeType"], "image/png");
    assert_eq!(shot["bytes"], PNG);
    assert_eq!(shot["item"]["scope"], "project");
    assert_eq!(shot["item"]["text"], style["visuals"]);
    assert_eq!(
        status(
            &store
                .style_screenshots(id(&other), Some(id(a)))
                .unwrap_err()
        ),
        404
    );
    assert_eq!(
        status(
            &store
                .style_screenshots(id(&video), Some(id(b)))
                .unwrap_err()
        ),
        409
    );
    request["remove"] = json!([a]);
    assert_eq!(
        status(
            &store
                .save_style_profile(Some(shared), &request, vec![])
                .unwrap_err()
        ),
        409
    );
    request["expectedStyle"] = style.clone();
    request["remove"] = json!([]);
    request["prepare"] = json!([b]);
    store.save_style_profile(Some(shared), &request, vec![])?;
    assert!(
        store.style_screenshots(id(&video), Some(id(b)))?["item"]
            .get("text")
            .is_none()
    );
    request["remove"] = json!([b]);
    request["prepare"] = json!([]);
    assert_eq!(
        status(
            &store
                .save_style_profile(Some(shared), &request, vec![])
                .unwrap_err()
        ),
        409
    );
    let path = store.reference_path(Some(shared), id(a))?;
    fs::write(&path, "changed image")?;
    assert_eq!(
        status(&store.style_screenshots(id(&deck), Some(id(a))).unwrap_err()),
        409
    );
    let refreshed = store.get(shared)?;
    assert_eq!(refreshed["references"][0]["status"], "new");
    request["remove"] = json!([refreshed["references"][0]]);
    store.save_style_profile(Some(shared), &request, vec![])?;
    assert!(path.is_file());
    assert_eq!(
        store
            .style_screenshots(id(&deck), None)?
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(store.get(shared)?["style"], style);
    Ok(())
}

#[test]
fn global_screenshots_are_visible_and_detach_without_removing_bytes() -> Result<()> {
    let (_dir, store) = workspace()?;
    let project = store.create(&json!({"name": "Demo"}), "user")?;
    let style = json!({"visuals": "Use blue.", "voice": "Measured"});
    let mut request = json!({"style": style, "expectedStyle": {}, "remove": [], "prepare": []});
    store.save_style_profile(
        None,
        &request,
        vec![screenshot("visuals", "Global.PNG", true)],
    )?;
    let settings = store.settings()?;
    let reference = &settings["references"][0];
    let shot = store.style_screenshots(id(&project), Some(id(reference)))?;
    assert_eq!(shot["item"]["scope"], "global");
    assert_eq!(shot["item"]["text"], "Use blue.");
    let path = store.reference_path(None, id(reference))?;
    request["expectedStyle"] = json!({"voice": "Measured", "visuals": "Use blue."});
    request["remove"] = json!([reference]);
    store.save_style_profile(None, &request, vec![])?;
    assert_eq!(store.style_screenshots(id(&project), None)?, json!([]));
    assert_eq!(STANDARD.encode(fs::read(path)?), PNG);
    assert_eq!(
        status(
            &store
                .configure(
                    &json!({"policy": {"workDays": 0}}),
                    "user",
                    Some(&json!({}))
                )
                .unwrap_err()
        ),
        409
    );
    assert_eq!(store.settings()?["policy"]["workDays"], 7);
    Ok(())
}

#[test]
fn a_disconnected_output_can_dismiss_its_stale_proposal() -> Result<()> {
    let (_dir, store) = workspace()?;
    let output = store.create(&json!({"name": "Talks", "projectOnly": true, "initial": {"name": "Keynote", "mode": "slides"}}), "user")?;
    let scope = Some(id(&output));
    let shared = store.get(output["productionId"].as_str().unwrap())?;
    let reference = store.reference(scope, "add", &reference_url(LINK), "user")?;
    let input = proposal(&analyzed(&store, scope, &reference)?, json!([]));
    let pending = store.propose(scope, &input, "agent")?;
    let parent_folder = store.root.join(shared["folder"].as_str().unwrap());
    fs::rename(parent_folder, store.root.join(".disconnected"))?;
    let disconnected = store.get(id(&output))?;
    assert_eq!(disconnected["disconnected"], true);
    assert_eq!(disconnected["proposal"]["stale"], true);
    assert_eq!(
        status(&store.propose(scope, &input, "agent").unwrap_err()),
        409
    );
    assert_eq!(
        status(&store.decide(scope, id(&pending), "approve").unwrap_err()),
        409
    );
    store.decide(scope, id(&pending), "dismiss")?;
    assert!(store.get(id(&output))?["proposal"].is_null());
    Ok(())
}

#[test]
fn retention_protects_active_work_references_and_global_draft_specimens() -> Result<()> {
    let (_dir, store) = workspace()?;
    let project = store.create(&json!({"name": "Protection"}), "user")?;
    let project_id = id(&project);
    store.configure(
        &json!({"policy": {"automatic": true, "workDays": 0.0, "draftDays": 0}}),
        "user",
        None,
    )?;
    let work = store.add_file(
        project_id,
        &json!({"kind": "work", "name": "mockup.png"}),
        CONTENT,
        "user",
    )?;
    let held = store.reference(
        Some(project_id),
        "add",
        &json!({"title": "Brand", "role": "requirement", "fileId": work["id"]}),
        "user",
    )?;
    let draft = store.add_file(
        project_id,
        &json!({"kind": "draft", "name": "mockup.mp4"}),
        CONTENT,
        "user",
    )?;
    store.add_file(
        project_id,
        &json!({"kind": "draft", "name": "later.mp4"}),
        CONTENT,
        "user",
    )?;
    let source = analyzed(
        &store,
        None,
        &store.reference(None, "add", &reference_url(LINK), "user")?,
    )?;
    let input = proposal(
        &source,
        json!([{"projectId": project["id"], "fileId": draft["id"]}]),
    );
    let pending = store.propose(None, &input, "agent")?;
    assert_eq!(store.cleanup(true, Some("automatic"))?["bytes"], 0);
    fs::write(store.path(project_id, id(&draft))?, "replaced")?;
    assert_eq!(store.list()?["proposal"]["stale"], true);
    assert_eq!(
        status(&store.decide(None, id(&pending), "approve").unwrap_err()),
        409
    );
    store.reference(Some(project_id), "remove", &held, "user")?;
    assert_eq!(
        store.cleanup(false, None)?["items"][0]["fileId"],
        work["id"]
    );
    Ok(())
}
