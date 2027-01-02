use serde_json::{Value, json};
use std::{fs, path::PathBuf};
use storybench_core::{Result, status};
use storybench_store::Store;
use tempfile::{Builder, TempDir};

struct Library {
    _dir: TempDir,
    store: Store,
    id: String,
    outside: PathBuf,
    source: PathBuf,
}
impl Library {
    fn new() -> Result<Self> {
        let dir = Builder::new().prefix("storybench-import-").tempdir()?;
        let store = Store::new(dir.path().join("Library"))?;
        let p = store.create(&json!({"projectOnly":true,"name":"Series"}), "user")?;
        let id = p["id"].as_str().unwrap().to_owned();
        let outside = dir.path().join("Camera");
        fs::create_dir(&outside)?;
        let source = store.project_folder(&id)?.join("Source");
        Ok(Self {
            _dir: dir,
            store,
            id,
            outside,
            source,
        })
    }
    fn input(&self, paths: Value) -> Result<Value> {
        self.store
            .import_source(&self.id, &json!({"paths":paths}), "user", None)
    }
}
#[test]
fn same_device_moves_keep_hierarchy_skip_hidden_and_restamp_after_unlink() -> Result<()> {
    let l = Library::new()?;
    fs::create_dir_all(l.outside.join("Shoot/day2"))?;
    fs::create_dir_all(l.outside.join("Shoot/empty"))?;
    let first = l.outside.join("Shoot/Take.mov");
    let second = l.outside.join("Shoot/day2/B.wav");
    fs::write(&first, "take one")?;
    fs::write(&second, "sound")?;
    fs::write(l.outside.join("Shoot/.hidden"), "metadata")?;
    fs::write(l.source.join("Take.mov"), "existing")?;
    let paths = json!([first, l.outside.join("Shoot"), second]);
    let preview = l.store.plan_import(&paths)?;
    assert_eq!(preview["files"][0]["name"], "Take.mov");
    assert_eq!(preview["files"][1]["name"], "Shoot/day2/B.wav");
    assert_eq!(preview["skipped"][0]["reason"], "hidden");
    let result = l.store.import_source(
        &l.id,
        &json!({"paths":paths}),
        "user",
        Some(&preview["files"]),
    )?;
    assert_eq!(result["files"][0]["method"], "moved");
    assert_eq!(result["files"][0]["originalRemoved"], true);
    assert_eq!(result["files"][0]["path"], "Source/Take (2).mov");
    assert_eq!(result["bytes"], 13);
    assert_eq!(l.store.get(&l.id)?["revision"], result["revision"]);
    assert_eq!(fs::read_to_string(l.source.join("Take.mov"))?, "existing");
    assert_eq!(
        fs::read_to_string(l.source.join("Take (2).mov"))?,
        "take one"
    );
    assert_eq!(
        fs::read_to_string(l.source.join("Shoot/day2/B.wav"))?,
        "sound"
    );
    assert!(!first.exists() && !second.exists());
    assert!(l.outside.join("Shoot/empty").is_dir());
    assert!(!l.outside.join("Shoot/day2").exists());
    assert_eq!(
        fs::read_dir(l.store.root.join(".storybench/import"))?.count(),
        0
    );
    Ok(())
}

#[test]
fn verified_copy_checks_size_and_digest_before_unlinking_the_source() -> Result<()> {
    let l = Library::new()?;
    let original = l.outside.join("Clip.mov");
    fs::write(&original, "footage")?;
    let input = json!({"paths":[original],"folder":"recordings"});
    for (bytes, expected) in [("changed", "does not match"), ("cut", "incomplete")] {
        let error = l
            .store
            .import_source_with_options(&l.id, &input, "user", None, true, |path| {
                fs::write(path, bytes)?;
                Ok(())
            })
            .unwrap_err();
        assert_eq!(status(&error), 409);
        assert!(error.to_string().contains(expected));
        assert_eq!(fs::read_to_string(&original)?, "footage");
        assert_eq!(fs::read_dir(&l.source)?.count(), 0);
    }
    let file = l
        .store
        .import_source_with_options(&l.id, &input, "user", None, true, |_| Ok(()))?;
    assert_eq!(file["files"][0]["method"], "copied");
    assert!(!original.exists());
    assert_eq!(
        fs::read_to_string(l.source.join("recordings/Clip.mov"))?,
        "footage"
    );
    Ok(())
}

#[test]
fn agent_import_moves_files_directly_and_records_the_actor() -> Result<()> {
    let l = Library::new()?;
    let original = l.outside.join("Clip.mov");
    fs::write(&original, "footage")?;
    let input = json!({"paths":[l.outside],"folder":"shoot"});
    let result = l.store.import_source(&l.id, &input, "agent", None)?;
    assert_eq!(result["files"][0]["path"], "Source/shoot/Camera/Clip.mov");
    assert_eq!(result["files"][0]["originalRemoved"], true);
    assert_eq!(result["files"][0]["method"], "moved");
    assert_eq!(result["bytes"], 7);
    assert!(!original.exists());
    assert_eq!(
        fs::read_to_string(l.source.join("shoot/Camera/Clip.mov"))?,
        "footage"
    );
    let history = l.store.history(&l.id, 0)?;
    assert_eq!(history[1]["actor"], "agent");
    assert!(!l.store.root.join(".storybench/import-requests").exists());
    Ok(())
}

#[test]
fn direct_import_ignores_old_requests_and_preserves_selection_and_path_checks() -> Result<()> {
    let l = Library::new()?;
    let old = l.store.root.join(".storybench/import-requests");
    fs::create_dir(&old)?;
    let legacy = old.join("d212425f-2ba2-45ae-959e-54ebe6f19b97.json");
    let original = l.outside.join("Clip.mov");
    fs::write(&original, "footage")?;
    let contents =
        json!({"paths":[original],"projectId":l.id,"createdAt":"2020-01-01T00:00:00Z"}).to_string();
    fs::write(&legacy, &contents)?;
    let input = json!({"paths":[l.outside]});
    let selection = l.store.plan_import(&input["paths"])?;
    let extra = l.outside.join("Added.wav");
    fs::write(&extra, "audio")?;
    let error = l
        .store
        .import_source(&l.id, &input, "user", Some(&selection["files"]))
        .unwrap_err();
    assert_eq!(status(&error), 409);
    assert!(
        l.store
            .import_source(
                &l.id,
                &json!({"paths":[original],"folder":"../bad"}),
                "agent",
                None
            )
            .is_err()
    );
    assert!(original.is_file() && extra.is_file());
    assert_eq!(fs::read_dir(&l.source)?.count(), 0);
    let imported = l
        .store
        .import_source(&l.id, &json!({"paths":[extra]}), "agent", None)?;
    assert_eq!(imported["files"][0]["path"], "Source/Added.wav");
    assert!(original.is_file() && !extra.exists());
    assert_eq!(fs::read_to_string(legacy)?, contents);
    Ok(())
}

#[test]
fn import_inventory_matches_the_existing_path_and_identity_rules() -> Result<()> {
    let l = Library::new()?;
    let inside = l.source.join("Clip.mov");
    fs::write(&inside, "inside")?;
    let hidden = l.outside.join(".hidden");
    fs::write(&hidden, "hidden")?;
    for paths in [
        json!([inside]),
        json!([l.store.root]),
        json!([hidden]),
        json!(["relative.mov"]),
    ] {
        assert!(l.input(paths).is_err());
    }
    let first = l.outside.join("a");
    fs::write(&first, "first")?;
    fs::hard_link(&first, l.outside.join("b"))?;
    assert!(
        l.input(json!([first]))
            .unwrap_err()
            .to_string()
            .contains("other hard links")
    );
    fs::remove_file(l.outside.join("b"))?;
    fs::write(l.outside.join("b"), "second")?;
    assert!(
        l.store
            .plan_import_with_limit(&json!([l.outside]), 1)
            .is_err()
    );
    assert_eq!(
        l.store.plan_import_with_limit(&json!([l.outside]), 2)?["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(fs::read_to_string(inside)?, "inside");
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_directory_attribute_does_not_prevent_moves_but_unlink_errors_keep_the_original()
-> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;

    let l = Library::new()?;
    let original = l.outside.join("Writable.mov");
    fs::write(&original, b"recording")?;
    let initial = l.outside.metadata()?.permissions();
    let mut marked = initial.clone();
    marked.set_readonly(true);
    fs::set_permissions(&l.outside, marked)?;
    let result = l
        .store
        .import_source(&l.id, &json!({"paths":[original]}), "agent", None);
    fs::set_permissions(&l.outside, initial)?;
    let moved = result?;
    assert_eq!(moved["files"][0]["method"], "moved");
    assert_eq!(moved["files"][0]["originalRemoved"], true);
    assert!(!original.exists());
    assert_eq!(fs::read(l.source.join("Writable.mov"))?, b"recording");

    let blocked = l.outside.join("InUse.mov");
    fs::write(&blocked, b"in use")?;
    // Allow readers and writers, while another application holds the
    // original open without FILE_SHARE_DELETE.
    let handle = fs::OpenOptions::new()
        .read(true)
        .share_mode(0x01 | 0x02)
        .open(&blocked)?;
    let copied = l.store.import_source_with_options(
        &l.id,
        &json!({"paths":[blocked]}),
        "agent",
        None,
        true,
        |_| Ok(()),
    )?;
    drop(handle);
    assert_eq!(copied["files"][0]["originalRemoved"], false);
    assert!(
        copied["files"][0]["warning"]
            .as_str()
            .unwrap()
            .starts_with("Original kept")
    );
    assert_eq!(fs::read(blocked)?, b"in use");
    assert_eq!(fs::read(l.source.join("InUse.mov"))?, b"in use");
    Ok(())
}
