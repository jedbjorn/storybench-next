use serde_json::{Value, json};
use std::fs;
use storybench_core::{Result, read_json, status, write_json};
use storybench_store::{Store, cleanup_candidates, draft_format, release_info};
use tempfile::{Builder, TempDir};

struct Library {
    _dir: TempDir,
    store: Store,
    id: String,
}
fn id(value: &Value) -> &str {
    value["id"].as_str().unwrap()
}
fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap()
}
impl Library {
    fn open() -> Result<Self> {
        let dir = Builder::new().prefix("storybench-release-").tempdir()?;
        let store = Store::new(dir.path())?;
        let p = store.create(&json!({"name":"Film"}), "user")?;
        Ok(Self {
            _dir: dir,
            store,
            id: id(&p).to_owned(),
        })
    }
    fn add(&self, name: &str, kind: &str) -> Result<Value> {
        self.store.add_file(
            &self.id,
            &json!({"name":name,"kind":kind}),
            name.as_bytes(),
            "user",
        )
    }
    fn read(&self, file_id: &str) -> Result<String> {
        Ok(fs::read_to_string(self.store.path(&self.id, file_id)?)?)
    }
    fn edit(&self, file: &Value, patch: Value) -> Result<Value> {
        self.store
            .deliverable(&self.id, id(file), &patch, "user", None)
    }
    fn project(&self) -> Result<Value> {
        self.store.get(&self.id)
    }
}

#[test]
fn replacements_carry_open_notes_once_and_reject_circular_history() -> Result<()> {
    let l = Library::open()?;
    let first = l.add("First.mp4", "draft")?;
    let second = l.add("Second.mp4", "draft")?;
    let third = l.add("Third.mp4", "draft")?;
    let independent = l.add("Other.mp4", "draft")?;
    let p = l.store.update(
        &l.id,
        &json!({"notes":[
            {"fileId":id(&first),"text":"Shorten","time":3.0,"end":4.0},
            {"fileId":id(&first),"text":"Finished","resolved":true},
            {"fileId":id(&independent),"text":"Independent"}
        ]}),
        "user",
        None,
    )?;
    let note = &p["notes"][0];
    l.store
        .address(&l.id, id(note), true, "agent", p["revision"].as_u64())?;
    let patch = json!({"previousId":id(&first),"format":"short"});
    let err = l
        .store
        .deliverable(&l.id, id(&second), &patch, "agent", p["revision"].as_u64())
        .unwrap_err();
    assert_eq!(status(&err), 409);
    l.edit(&second, patch.clone())?;
    assert_eq!(status(&l.edit(&third, patch).unwrap_err()), 409);
    let next = l.edit(&third, json!({"previousId":id(&second)}))?;
    assert_eq!(next["format"], "short");
    let p = l.project()?;
    assert_eq!(p["notes"][0]["id"], note["id"]);
    assert_eq!(p["notes"][0]["fromFileId"], id(&first));
    assert_eq!(p["notes"][0]["fileId"], id(&third));
    assert_eq!(p["notes"][0]["addressed"], true);
    assert_eq!(p["notes"][1]["fileId"], id(&first));
    assert_eq!(p["notes"][2]["fileId"], id(&independent));
    assert!(
        l.edit(&first, json!({"previousId":id(&third)}))
            .unwrap_err()
            .to_string()
            .contains("itself")
    );
    assert!(
        l.store
            .update(&l.id, &json!({"notes":[]}), "user", None)
            .is_err()
    );
    Ok(())
}

#[test]
fn staged_movie_copies_sidecars_and_restores_only_the_last_review_version() -> Result<()> {
    let l = Library::open()?;
    let draft = l.add("Film.mov", "draft")?;
    let image = l.add("Cover.webp", "asset")?;
    let caption = l.add("Words.vtt", "asset")?;
    l.store.update(&l.id,&json!({"options":[{"fileId":id(&image),"title":"Cover","source":"canva","editUrl":"https://www.canva.com/d/123?tracking=private"}]}),"user",None)?;
    let patch = json!({"title":"Chosen","format":"short","titles":["Alternate","Chosen"],
        "description":"First\nSecond","thumbnailIds":[id(&image)],"thumbnailId":id(&image),"captionId":id(&caption)});
    assert!(l.edit(&draft, patch.clone()).is_err());
    assert!(
        l.store
            .release(&l.id, id(&draft), &patch, "agent", None)
            .is_err()
    );
    let first = l.store.release(&l.id, id(&draft), &patch, "user", None)?;
    assert_eq!(first["path"], "Release/Video/Chosen/Film.mov");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let package = l.store.project_folder(&l.id)?.join("Release/Video/Chosen");
        assert_eq!(package.metadata()?.permissions().mode() & 0o777, 0o700);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        for file in [&first, &draft, &image, &caption] {
            let path = l.store.path(&l.id, id(file))?;
            assert_eq!(path.metadata()?.file_attributes() & 0x100, 0);
        }
        assert_eq!(Store::new(&l.store.root)?.get(&l.id)?, l.project()?);
    }
    assert_eq!(first["canvaUrl"], "https://www.canva.com/d/123");
    assert_ne!(first["thumbnailId"], id(&image));
    assert_eq!(l.read(field(&first, "thumbnailId"))?, "Cover.webp");
    assert_eq!(l.read(field(&first, "captionId"))?, "Words.vtt");
    assert_eq!(l.read(field(&first, "titlesId"))?, "Chosen\nAlternate");
    assert_eq!(l.read(field(&first, "descriptionId"))?, "First\nSecond");
    assert_eq!(draft_format(&l.project()?, &draft), Some("short"));
    assert!(
        l.store
            .release(&l.id, id(&draft), &patch, "user", None)
            .is_err()
    );
    l.edit(&draft, json!({"retired":false}))?;
    let second = l.store.release(&l.id, id(&draft), &patch, "user", None)?;
    assert_eq!(second["path"], "Release/Video/Chosen (2)/Film.mov");
    l.edit(&first, json!({"retired":true}))?;
    assert_eq!(l.project()?["files"][0]["retired"], true);
    l.edit(&second, json!({"retired":true}))?;
    assert_eq!(l.project()?["files"][0]["retired"], false);
    l.edit(&first, json!({"retired":false}))?;
    assert_eq!(l.project()?["files"][0]["retired"], true);
    let used=l.edit(&first,json!({"consumed":true,"consumedAt":"2026-03-12","description":"Revised","url":"https://example.test/clip"}))?;
    assert_eq!(used["consumedAt"], "2026-03-12");
    assert_eq!(l.read(field(&first, "descriptionId"))?, "Revised");
    assert_eq!(l.read(field(&second, "descriptionId"))?, "First\nSecond");
    assert!(l.edit(&first, json!({"consumedAt":null})).is_err());
    assert!(l.edit(&first, json!({"consumedAt":"2025-02-29"})).is_err());
    for file in [&draft, &image, &caption] {
        fs::remove_file(l.store.path(&l.id, id(file))?)?;
    }
    let current = l.project()?;
    assert_eq!(current["files"][0]["sourceId"], id(&draft));
    assert_eq!(l.read(field(&first, "thumbnailId"))?, "Cover.webp");
    assert_eq!(l.read(field(&first, "captionId"))?, "Words.vtt");
    assert_eq!(current, l.project()?);
    Ok(())
}

#[test]
fn legacy_missing_markers_exclude_files_from_delivery_and_cleanup() -> Result<()> {
    let l = Library::open()?;
    let draft = l.add("Film.mov", "draft")?;
    let asset = l.add("Poster.png", "asset")?;
    let release = l
        .store
        .release(&l.id, id(&draft), &json!({"format":"short"}), "user", None)?;
    let manifest = l.store.project_folder(&l.id)?.join(".storybench.json");
    let mut disk = read_json(&manifest)?;
    let candidates = |p: &Value| cleanup_candidates(p, &release, &Value::Null);
    assert_eq!(candidates(&disk)["files"][0]["id"], id(&asset));
    assert_eq!(draft_format(&disk, &draft), Some("short"));
    let mark = |p: &mut Value, file: &Value| {
        let row = p["files"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|f| f["id"] == id(file))
            .unwrap();
        row["missing"] = json!("missing");
    };
    mark(&mut disk, &asset);
    assert_eq!(candidates(&disk), json!({"files":[],"blocked":""}));
    mark(&mut disk, &release);
    assert!(!candidates(&disk)["blocked"].as_str().unwrap().is_empty());
    assert_eq!(draft_format(&disk, &draft), None);
    write_json(&manifest, &disk)?;
    assert_eq!(l.store.release_list(&l.id, &json!({}))?["total"], 0);
    assert!(l.store.path(&l.id, id(&asset))?.is_file());
    for marker in [
        json!("missing"),
        json!(1),
        json!([]),
        json!({}),
        json!(true),
    ] {
        let mut f = release.clone();
        f["missing"] = marker;
        assert!(release_info(&f).is_none());
    }
    for marker in [json!(""), json!(0), json!(false), Value::Null] {
        let mut f = release.clone();
        f["missing"] = marker;
        assert!(release_info(&f).is_some());
    }
    Ok(())
}

#[test]
fn batch_edits_prepare_every_package_before_publication() -> Result<()> {
    let l = Library::open()?;
    let first = l.add("Main.mp4", "release")?;
    let second = l.add("Clip.mp4", "release")?;
    let caption = l.add("Words.srt", "asset")?;
    let page = l.store.release_list(&l.id, &json!({"limit":1}))?;
    assert_eq!(page["total"], 2);
    assert_eq!(page["nextOffset"], 1);
    let patch = json!([{"fileId":id(&first),"format":"long","titles":["One","Two","Three"],"captionId":id(&caption)},
        {"fileId":id(&second),"format":"short","description":"Cut"}]);
    let result = l
        .store
        .edit_releases(&l.id, page["revision"].as_u64(), &patch)?;
    assert_eq!(result["updated"], 2);
    assert_eq!(
        result["items"][0]["missing"],
        json!(["description", "thumbnailIds"])
    );
    assert_eq!(
        l.read(field(&result["items"][0], "captionId"))?,
        "Words.srt"
    );
    assert_eq!(l.read(field(&second, "descriptionId"))?, "Cut");
    let original = l.read(field(&first, "titlesId"))?;
    let path = l.store.path(&l.id, field(&second, "descriptionId"))?;
    fs::write(&path, "Outside edit")?;
    let revision = l.project()?["revision"].as_u64();
    let attempt = json!([{"fileId":id(&first),"titles":["Updated"]},{"fileId":id(&second),"description":"Replace"}]);
    let err = l
        .store
        .edit_releases(&l.id, revision, &attempt)
        .unwrap_err();
    assert_eq!(status(&err), 409);
    assert!(err.to_string().contains("outside Storybench"));
    assert_eq!(l.read(field(&first, "titlesId"))?, original);
    assert_eq!(fs::read_to_string(path)?, "Outside edit");
    assert_eq!(l.project()?["revision"].as_u64(), revision);
    assert!(
        l.store
            .update_release(&l.id, id(&first), &json!({"title":"Override"}), revision)
            .is_err()
    );
    Ok(())
}

#[test]
fn sample_deck_publishes_the_original_registered_files_and_detects_engine_edits() -> Result<()> {
    let l = Library::open()?;
    let sample = l.store.create_sample()?;
    let entry = sample["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["name"] == "index.html")
        .unwrap();
    assert_eq!(sample["mode"], "slides");
    let release = l
        .store
        .publish_deck(id(&sample), id(entry), sample["revision"].as_u64())?;
    assert_eq!(release["path"], "Release/Slides/First journey.zip");
    let archive = fs::read(l.store.path(id(&sample), id(&release))?)?;
    assert!(archive.starts_with(b"PK"));
    assert!(archive.windows(10).any(|window| window == b"index.html"));
    let engine = sample["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["name"] == "deck.js")
        .unwrap();
    fs::write(l.store.path(id(&sample), id(engine))?, "external edit")?;
    let err = l
        .store
        .publish_deck(id(&sample), id(entry), sample["revision"].as_u64())
        .unwrap_err();
    assert_eq!(status(&err), 409);
    let updated = l.store.get(id(&sample))?;
    let err = l
        .store
        .publish_deck(id(&sample), id(entry), updated["revision"].as_u64())
        .unwrap_err();
    assert!(err.to_string().contains("supported slide plugin"));
    Ok(())
}
