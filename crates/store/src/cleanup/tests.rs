use super::*;
use storybench_core::status;
use tempfile::{Builder, TempDir};

fn open() -> Result<(TempDir, Store)> {
    let dir = Builder::new().prefix("storybench-cleanup-").tempdir()?;
    let store = Store::new(dir.path())?;
    Ok((dir, store))
}
fn id(p: &Value) -> &str {
    s(&p["id"])
}
fn add(store: &Store, p: &Value, kind: &str, name: &str) -> Result<Value> {
    store.add_file(
        id(p),
        &json!({"kind":kind,"name":name}),
        name.as_bytes(),
        "user",
    )
}
fn sweep(store: &Store, at: i64, purged: &mut Vec<String>) -> Result<Value> {
    let mut purge = |ids: &[String]| {
        purged.extend_from_slice(ids);
        Ok(())
    };
    store.run(|root| clean_workspace(root, true, Some("automatic"), Some(&mut purge), at))
}

#[test]
fn signed_cleanup_reserves_expiring_work_and_rechecks_late_edits() -> Result<()> {
    let (_dir, store) = open()?;
    let p = store.create(&json!({"name":"Series"}), "user")?;
    let draft = add(&store, &p, "draft", "cut.mp4")?;
    let release = store.release(id(&p), id(&draft), &json!({}), "user", None)?;
    let spare = add(&store, &p, "asset", "spare.webp")?;
    let pinned = add(&store, &p, "asset", "pinned.png")?;
    let changed = add(&store, &p, "asset", "changed.jpg")?;
    let work = add(&store, &p, "work", "render.tmp")?;
    let source = add(&store, &p, "source", "original.mp4")?;
    store.configure(
        &json!({"policy":{"workDays":0,"automatic":true}}),
        "user",
        None,
    )?;
    let preview = store.consumption(id(&p), id(&release))?;
    assert_eq!(rows(&preview["items"]).len(), 4);
    let used = store.deliverable(
        id(&p),
        id(&release),
        &json!({"consumed":true,"consumedAt":"2020-01-01","cleanupDigest":preview["digest"]}),
        "user",
        preview["revision"].as_u64(),
    )?;
    assert!(
        rows(&used["assetCleanup"]["items"])
            .iter()
            .all(|item| item.as_object().unwrap().len() == 1)
    );
    let end = to_millis(&used["assetCleanup"]["dueAt"]).unwrap();
    assert_eq!(
        end - to_millis(&used["assetCleanup"]["scheduledAt"]).unwrap(),
        GRACE_PERIOD
    );
    assert_eq!(store.cleanup(true, None)?["items"], json!([]));
    store.pin(id(&p), id(&pinned), true, "user")?;
    fs::write(store.path(id(&p), id(&changed))?, "external edit")?;
    let new_asset = add(&store, &p, "asset", "later.png")?;
    let mut purged = Vec::new();
    assert_eq!(sweep(&store, end - 1, &mut purged)?["items"], json!([]));
    let removed = sweep(&store, end, &mut purged)?;
    assert_eq!(removed["bytes"], n(&spare["size"]) + n(&work["size"]));
    assert!(purged.is_empty());
    for file in [&release, &draft, &new_asset, &source, &pinned, &changed] {
        assert!(store.path(id(&p), id(file))?.exists());
    }
    for file in [&spare, &work] {
        assert!(store.path(id(&p), id(file)).is_err());
    }
    assert_eq!(sweep(&store, end + 1, &mut purged)?["items"], json!([]));
    Ok(())
}

#[test]
fn changed_schedules_and_new_active_drafts_cannot_expand_old_approvals() -> Result<()> {
    for edit in ["tamper", "new-draft", "replace-release"] {
        let (_dir, store) = open()?;
        let p = store.create(&json!({"name":"Release"}), "user")?;
        let release = add(&store, &p, "release", "film.mp4")?;
        let asset = add(&store, &p, "asset", "logo.png")?;
        let preview = store.consumption(id(&p), id(&release))?;
        let used = store.deliverable(
            id(&p),
            id(&release),
            &json!({"consumed":true,"cleanupDigest":preview["digest"]}),
            "user",
            preview["revision"].as_u64(),
        )?;
        let due = to_millis(&used["assetCleanup"]["dueAt"]).unwrap();
        let other = add(&store, &p, "asset", "later.png")?;
        match edit {
            "tamper" => {
                let manifest = store.project_folder(id(&p))?.join(MANIFEST);
                let mut disk = read_json(&manifest)?;
                let forged = pick(lookup_file(&disk, id(&other))?, &["id", "stamp"]);
                rows_mut(&mut disk["files"][0]["assetCleanup"]["items"]).push(forged);
                write_json(&manifest, &disk)?;
            }
            "new-draft" => {
                let new = add(&store, &p, "draft", "short.mp4")?;
                store.deliverable(id(&p), id(&new), &json!({"retired":true}), "user", None)?;
            }
            _ => fs::write(store.path(id(&p), id(&release))?, "new movie")?,
        }
        let removed = sweep(&store, due, &mut Vec::new())?;
        assert_eq!(removed["bytes"], 0, "{edit}");
        let project = store.get(id(&p))?;
        assert!(
            lookup_file(&project, id(&release))?
                .get("assetCleanup")
                .is_none()
        );
        for file in [&asset, &other] {
            assert!(store.path(id(&p), id(file))?.exists());
        }
    }
    Ok(())
}

#[test]
fn independent_production_retirement_removes_only_the_signed_folder() -> Result<()> {
    let (_dir, store) = open()?;
    let owner = store.create(
        &json!({"name":"Atlas","projectOnly":true,"brief":"Voice"}),
        "user",
    )?;
    let local = store.create_output(id(&owner), &json!({"name":"Film","mode":"video"}), "user")?;
    let sibling =
        store.create_output(id(&owner), &json!({"name":"Deck","mode":"slides"}), "user")?;
    let local_folder = store.project_folder(id(&local))?;
    fs::write(local_folder.join(".hidden"), "internal")?;
    let err = store
        .retire_production(id(&local), true, Some(1), &[id(&owner).into()])
        .unwrap_err();
    assert_eq!(status(&err), 409);
    let retired = store.retire_production(id(&local), true, Some(1), &[])?;
    let due = to_millis(&retired["retirementDueAt"]).unwrap();
    let mut purged = Vec::new();
    store.update(id(&sibling), &json!({"brief":"independent"}), "user", None)?;
    store.update(id(&owner), &json!({"name":"Renamed"}), "user", None)?;
    let parent = store.get(id(&owner))?;
    assert!(
        store
            .retire_project(id(&owner), true, parent["revision"].as_u64(), &[])
            .is_err()
    );
    sweep(&store, due - 1, &mut purged)?;
    store.run(|root| clean_workspace(root, true, Some("automatic"), None, due))?;
    assert!(local_folder.exists());
    let result = sweep(&store, due, &mut purged)?;
    assert_eq!(result["warnings"], json!([]));
    assert_eq!(purged, [id(&local)]);
    assert!(!local_folder.exists());
    assert_eq!(store.get(id(&owner))?["outputIds"], json!([id(&sibling)]));
    assert_eq!(
        store.project_brief(id(&owner), None, "user")?["brief"],
        "Voice"
    );
    Ok(())
}

#[test]
fn project_retirement_includes_hidden_entries_and_pauses_when_inventory_changes() -> Result<()> {
    for change in [false, true] {
        let (_dir, store) = open()?;
        let child = store.create(
            &json!({"name":"Atlas","projectOnly":true,"initial":{"name":"Episode","mode":"video"}}),
            "user",
        )?;
        let owner = store.get(s(&child["productionId"]))?;
        let asset = add(&store, &child, "source", "input.mov")?;
        store.pin(id(&child), id(&asset), true, "user")?;
        let folder = store.project_folder(id(&child))?;
        fs::create_dir(folder.join(".hidden"))?;
        fs::write(folder.join(".hidden/kept"), "before")?;
        let other = store.create(&json!({"name":"Independent"}), "user")?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(store.project_folder(id(&other))?, folder.join("linked"))?;
        let retired = store.retire_project(id(&owner), true, owner["revision"].as_u64(), &[])?;
        let due = to_millis(&retired["retirementDueAt"]).unwrap();
        if change {
            fs::write(folder.join(".hidden/new"), "after")?;
        }
        let mut purged = Vec::new();
        let result = sweep(&store, due, &mut purged)?;
        if change {
            assert_eq!(rows(&result["warnings"]).len(), 1);
            let paused = store.get(id(&owner))?;
            assert!(yes(&paused["retired"]) && !has(&paused, "retirementDueAt"));
            let restored =
                store.retire_project(id(&owner), false, paused["revision"].as_u64(), &[])?;
            assert_eq!(restored["retired"], false);
            assert!(purged.is_empty() && folder.exists());
        } else {
            assert_eq!(result["warnings"], json!([]));
            assert_eq!(purged, [id(&owner), id(&child)]);
            assert!(!folder.exists());
        }
        assert!(store.project_folder(id(&other))?.exists());
    }
    Ok(())
}

#[test]
fn cleanup_preview_changes_after_pin_and_only_registered_work_expires() -> Result<()> {
    let (_dir, store) = open()?;
    let p = store.create(&json!({"name":"Work"}), "user")?;
    let base = "Pipeline/Video/Train/content/2026-03-demo/work";
    let folder = store.project_folder(id(&p))?.join(base);
    fs::create_dir_all(&folder)?;
    for name in [
        "cut.mp4",
        "audio.wav",
        "source-masked.mp4",
        "transcript.txt",
    ] {
        fs::write(folder.join(name), "bytes")?;
    }
    store.configure(&json!({"policy":{"workDays":0}}), "user", None)?;
    assert_eq!(store.cleanup(false, None)?["bytes"], 0);
    for name in ["source-masked.mp4", "transcript.txt"] {
        assert!(
            store
                .register_work(id(&p), &format!("{base}/{name}"))
                .is_err()
        );
    }
    let cut = store.register_work(id(&p), &format!("{base}/cut.mp4"))?;
    let preview = store.cleanup(false, None)?;
    let digest = sha256(preview["items"].to_string());
    store.pin(id(&p), id(&cut), true, "user")?;
    assert_eq!(
        status(&store.cleanup(true, Some(&digest)).unwrap_err()),
        409
    );
    store.pin(id(&p), id(&cut), false, "user")?;
    assert_eq!(store.cleanup(true, Some(&digest))?["bytes"], 5);
    assert!(!folder.join("cut.mp4").exists());
    assert!(folder.join("audio.wav").exists() && folder.join("source-masked.mp4").exists());
    Ok(())
}
