//! Freshness and exactness checks. No machine-dependent timing assertions.
use std::{fs, io::Write, path::Path};

use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value, json};
use storybench_store::Store;

fn project(store: &Store, name: &str) -> Result<Value> {
    store.create(&json!({"name":name}), "user")
}

fn row<'a>(catalog: &'a Value, project: &Value) -> &'a Value {
    catalog["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == project["id"])
        .unwrap()
}

fn overwrite(path: &Path) -> Result<()> {
    let modified = path.metadata()?.modified()?;
    let mut file = fs::OpenOptions::new().write(true).open(path)?;
    file.write_all(b"edit")?;
    file.set_times(fs::FileTimes::new().set_modified(modified))?;
    Ok(())
}

#[test]
fn first_poll_sees_late_files_and_replaced_subtrees() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = project(&store, "Travel")?;
    let other = project(&store, "Untouched")?;
    let base = store.root.join(p["folder"].as_str().unwrap());
    let nested = base.join("Assets/Deep");
    fs::create_dir(&nested)?;
    for i in 0..2100 {
        fs::write(nested.join(format!("Story-{i:04}.txt")), b"test")?;
    }
    let old = store.catalog("")?;
    let revision = row(&old, &p)["revision"].as_u64().unwrap();
    let path = nested.join("Story-2099.txt");
    let page = store.search("story-", "", "")?;
    assert_eq!(page["total"], 2100);
    assert_eq!(page["items"].as_array().unwrap().len(), 30);
    assert_eq!(page["items"][0]["name"], "Story-2099.txt");
    overwrite(&path)?;
    let changes = store.changes()?;
    assert_eq!(row(&changes, &p)["revision"], revision + 1);
    assert_eq!(row(&changes, &other)["revision"], other["revision"]);
    assert_eq!(changes, store.changes()?);
    assert_eq!(row(&store.catalog("")?, &p)["stats"]["bytes"], 8400);
    fs::rename(&nested, base.join(".moved"))?;
    fs::create_dir(&nested)?;
    fs::write(nested.join("New.txt"), b"new")?;
    assert_eq!(store.search("story-", "", "")?["total"], 0);
    assert_eq!(store.search("new.txt", "", "")?["total"], 1);
    assert_eq!(row(&store.changes()?, &p)["revision"], revision + 2);
    let data: Value = serde_json::from_slice(&fs::read(base.join(".storybench.json"))?)?;
    assert!(data.get("shortBeats").is_none());
    fs::remove_file(nested.join("New.txt"))?;
    assert_eq!(store.search("new.txt", "", "")?["total"], 0);
    assert_eq!(row(&store.changes()?, &p)["revision"], revision + 3);
    Ok(())
}

#[test]
fn independent_index_writers_and_offline_edits() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let peer = Store::new(temp.path())?;
    let p = project(&store, "North")?;
    let id = p["id"].as_str().unwrap();
    let root = store.root.join(p["folder"].as_str().unwrap());
    let written = root.join("Assets/Before.txt");
    let renamed = root.join("Assets/After.txt");
    fs::write(&written, b"test")?;
    let hit = store.search("before", "", "")?;
    let file_id = hit["items"][0]["id"].as_str().unwrap();
    assert_eq!(store.path(id, file_id)?, written);
    assert_eq!(peer.changes()?, store.changes()?);
    fs::rename(&written, &renamed)?;
    assert_eq!(peer.search("after", "", "")?["total"], 1);
    assert_eq!(store.search("before", "", "")?["total"], 0);
    assert!(store.path(id, file_id).is_err());
    peer.update(id, &json!({"name":"South"}), "user", None)?;
    assert_eq!(
        store.search("after", "", "")?["items"][0]["projectName"],
        "South"
    );
    assert_eq!(store.changes()?, peer.changes()?);
    let revision = row(&store.changes()?, &p)["revision"].as_u64().unwrap();
    store.close();
    peer.close();
    overwrite(&renamed)?;
    let reopened = Store::new(temp.path())?;
    assert_eq!(row(&reopened.changes()?, &p)["revision"], revision + 1);
    assert_eq!(row(&reopened.catalog("")?, &p)["stats"]["files"], 1);
    Ok(())
}

#[test]
fn safe_whole_numbers_in_existing_manifests() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = project(&store, "Atlas")?;
    let folder = store.root.join(p["folder"].as_str().unwrap());
    fs::write(folder.join("Assets/File.txt"), b"hello")?;
    let before = store.catalog("")?;
    let path = folder.join(".storybench.json");
    let raw = fs::read_to_string(&path)?;
    let rewritten = raw
        .replace("\"revision\": 2", "\"revision\": 2e0")
        .replace("\"format\": 1", "\"format\": 1.0")
        .replace("\"size\": 5", "\"size\": 5.0");
    assert_ne!(raw, rewritten);
    fs::write(&path, &rewritten)?;
    assert_eq!(store.catalog("")?, before);
    assert_eq!(fs::read_to_string(&path)?, rewritten);
    fs::write(
        &path,
        rewritten.replace("\"revision\": 2e0", "\"revision\": 2.5"),
    )?;
    assert_eq!(store.search("file", "", "")?["total"], 0);
    assert_eq!(store.catalog("")?["warnings"].as_array().unwrap().len(), 1);
    Ok(())
}

#[test]
fn repairs_missing_and_stale_sqlite_rows_while_warm() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = project(&store, "Backup")?;
    let folder = store.root.join(p["folder"].as_str().unwrap());
    for name in ["File-a.txt", "File-b.txt", "File-c.txt"] {
        fs::write(folder.join("Assets").join(name), b"test")?;
    }
    let before = store.search("file-", "", "")?;
    assert_eq!(before["total"], 3);
    let path = store.root.join(".storybench/index.sqlite");
    let manifest = fs::read(folder.join(".storybench.json"))?;
    {
        let db = Connection::open(&path)?;
        db.execute("DELETE FROM terms WHERE rowid=1", [])?;
        db.execute("UPDATE terms SET search='injected' WHERE rowid=2", [])?;
        db.execute("DELETE FROM files WHERE rowid=3", [])?;
    }
    assert_eq!(store.search("file-", "", "")?, before);
    assert_eq!(store.search("injected", "", "")?["total"], 0);
    {
        let db = Connection::open(&path)?;
        db.execute("UPDATE files SET data=json_set(data,'$.name','wrong')", [])?;
        db.execute("DELETE FROM productions", [])?;
    }
    let repaired = store.search("file-", "", "")?;
    assert_eq!(repaired, before);
    assert_eq!(store.catalog("")?["warnings"], json!([]));
    let db = Connection::open(&path)?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM terms", [], |r| r.get::<_, i64>(0))?,
        3
    );
    assert_eq!(fs::read(folder.join(".storybench.json"))?, manifest);
    Ok(())
}

#[cfg(unix)]
#[test]
fn changes_through_an_external_hard_link_are_visible_immediately() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = project(&store, "Linked")?;
    let folder = store.root.join(p["folder"].as_str().unwrap());
    let file = folder.join("Assets/Linked.txt");
    let alias = temp.path().join("outside");
    fs::write(&file, "test")?;
    fs::hard_link(&file, &alias)?;
    let revision = row(&store.changes()?, &p)["revision"].as_u64().unwrap();
    overwrite(&alias)?;
    assert_eq!(row(&store.changes()?, &p)["revision"], revision + 1);
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn recovery_after_a_locked_index_keeps_unaffected_watches() -> Result<()> {
    use std::{
        ffi::CString,
        io::Read,
        os::{fd::FromRawFd, unix::ffi::OsStrExt},
    };

    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let root = &store.root;
    let a = project(&store, "North")?;
    let b = project(&store, "South")?;
    let assets = |p: &Value| root.join(p["folder"].as_str().unwrap()).join("Assets");
    let file = assets(&a).join("Frame.png");
    fs::write(&file, "image")?;
    store.catalog("")?;
    let db = Connection::open(root.join(".storybench/index.sqlite"))?;
    db.execute_batch("BEGIN IMMEDIATE")?;
    fs::write(&file, "replacement")?;
    let fallback = store.catalog("")?;
    assert!(
        fallback["warnings"]
            .to_string()
            .contains("Library index unavailable")
    );
    assert_eq!(row(&fallback, &a)["stats"]["bytes"], 11);
    db.execute_batch("ROLLBACK")?;
    // Observe actual directory opens, with no sleeps or throughput threshold.
    let directory_open = |path: &Path| -> Result<fs::File> {
        let name = CString::new(path.as_os_str().as_bytes())?;
        // SAFETY: the successful call transfers one owned nonblocking fd.
        let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        assert!(fd >= 0);
        let file = unsafe { fs::File::from_raw_fd(fd) };
        // SAFETY: the path buffer and descriptor are live for the call.
        assert!(unsafe { libc::inotify_add_watch(fd, name.as_ptr(), libc::IN_OPEN) } >= 0);
        Ok(file)
    };
    let mut unaffected = directory_open(&assets(&b))?;
    assert_eq!(store.catalog("")?["warnings"], json!([]));
    let mut affected = directory_open(&assets(&a))?;
    fs::write(&file, "again")?;
    assert_eq!(row(&store.catalog("")?, &a)["stats"]["bytes"], 5);
    let mut buf = [0; 1024];
    assert!(affected.read(&mut buf)? > 0);
    for _ in 0..2 {
        store.catalog("")?;
    }
    for stream in [&mut affected, &mut unaffected] {
        assert_eq!(
            stream.read(&mut buf).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
    Ok(())
}

#[test]
fn existing_feedback_uses_ecmascript_whitespace() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = project(&store, "Pitch")?;
    let id = p["id"].as_str().unwrap();
    let file = store.add_file(
        id,
        &json!({"kind":"draft","mode":"video","name":"One.mp4"}),
        &b"bytes"[..],
        "user",
    )?;
    store.update(
        id,
        &json!({"notes":[{"fileId":file["id"], "text":"\u{85}Cut"}]}),
        "user",
        None,
    )?;
    assert_eq!(store.search("\u{85}cut", "", "")?["total"], 1);
    let path = store
        .root
        .join(p["folder"].as_str().unwrap())
        .join(".storybench.json");
    let mut raw: Value = serde_json::from_slice(&fs::read(&path)?)?;
    assert_eq!(raw["notes"][0]["text"], "\u{85}Cut");
    raw["notes"][0]["text"] = json!("\u{feff}Cut");
    fs::write(&path, serde_json::to_vec(&raw)?)?;
    assert_eq!(store.search("cut", "", "")?["total"], 0);
    assert_eq!(store.catalog("")?["warnings"].as_array().unwrap().len(), 1);
    Ok(())
}

#[test]
fn cached_feedback_retains_the_last_utf16_unit() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = project(&store, "Review")?;
    let id = p["id"].as_str().unwrap();
    let draft = store.add_file(
        id,
        &json!({"kind":"draft","mode":"video","name":"One.mp4"}),
        &b"bytes"[..],
        "user",
    )?;
    let file_id = draft["id"].as_str().unwrap();
    let prefix = "a".repeat(119);
    let title = format!("{prefix}🦦");
    store.deliverable(id, file_id, &json!({"title":title}), "user", None)?;
    let full = store.update(
        id,
        &json!({"notes":[{"fileId":file_id,"text":"Review"}]}),
        "user",
        None,
    )?;
    let escaped = format!(r#""title":"{prefix}\ud83e""#);
    assert!(storybench_store::feedback_prompt(&full).contains(&escaped));
    for selected in ["", id, ""] {
        let state = store.catalog(selected)?;
        let wire = String::from_utf8(Store::catalog_json(&state))?;
        assert_eq!(wire.matches(&escaped).count(), 1);
        assert_eq!(wire.contains(&title), selected == id);
    }

    store.close();
    let reopened = Store::new(temp.path())?;
    let wire = String::from_utf8(Store::catalog_json(&reopened.catalog_with_cursor("")?))?;
    assert!(wire.contains(&escaped));
    let literal = format!("{prefix}�");
    reopened.deliverable(id, file_id, &json!({"title":literal}), "user", None)?;
    let state = reopened.catalog("")?;
    assert_eq!(
        row(&state, &p)["stats"]["feedback"]["reviews"][0]["title"],
        literal
    );
    assert_eq!(Store::catalog_json(&state), serde_json::to_vec(&state)?);
    Ok(())
}

#[test]
fn accounting_list_primes_search_without_hiding_external_changes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = project(&store, "Travel")?;
    let id = p["id"].as_str().unwrap();
    let draft = store.add_file(
        id,
        &json!({"kind":"draft","mode":"video","name":"One.mp4"}),
        &b"bytes"[..],
        "user",
    )?;
    let cut = store.release(
        id,
        draft["id"].as_str().unwrap(),
        &json!({"title":"Short"}),
        "user",
        None,
    )?;
    store.deliverable(
        id,
        cut["id"].as_str().unwrap(),
        &json!({"format":"short","consumed":true}),
        "user",
        None,
    )?;
    let dir = store
        .root
        .join(p["folder"].as_str().unwrap())
        .join("Assets");
    fs::write(dir.join("Before.png"), "image")?;
    let costs = store.output_catalog()?;
    let all = store.list()?;
    let releases = |p: &Value| {
        storybench_store::release_deliverables(p)
            .into_iter()
            .map(|(f, kind)| (f["id"].clone(), kind))
            .collect::<Vec<_>>()
    };
    assert_eq!(releases(row(&costs, &p)), releases(row(&all, &p)));
    assert_eq!(releases(row(&costs, &p)), [(cut["id"].clone(), "short")]);
    assert!(!store.root.join(".storybench/index.sqlite").exists());
    fs::rename(dir.join("Before.png"), dir.join("After.png"))?;
    assert_eq!(store.search("Before.png", "", "")?["total"], 0);
    assert_eq!(store.search("After.png", "", "")?["total"], 1);
    assert_eq!(store.search("One.mp4", "shorts", "consumed")?["total"], 1);
    Ok(())
}

#[test]
fn short_literal_pages_follow_sqlite_order_and_retirement() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let a = project(&store, "A")?;
    let b = project(&store, "B")?;
    for p in [&a, &b] {
        let dir = store
            .root
            .join(p["folder"].as_str().unwrap())
            .join("Assets");
        for i in 0..22 {
            fs::write(dir.join(format!("🐾-Spur-{i:02}.txt")), "test")?;
        }
    }
    let assert_pages = |expected| -> Result<()> {
        let long = store.search("spur-", "", "")?;
        assert_eq!(long["total"], expected);
        for term in ["🐾", "Sp", "🐾-"] {
            assert_eq!(store.search(term, "", "")?, long);
        }
        Ok(())
    };
    assert_pages(44)?;
    let dir = store
        .root
        .join(a["folder"].as_str().unwrap())
        .join("Assets");
    fs::rename(dir.join("🐾-Spur-10.txt"), dir.join("🐾-Spur-renamed.txt"))?;
    assert_pages(44)?;
    assert_eq!(
        store.search("Sp", "", "")?["items"][0]["name"],
        "🐾-Spur-renamed.txt"
    );
    let id = a["id"].as_str().unwrap();
    let revision = store.get(id)?["revision"].as_u64();
    store.retire_project(id, true, revision, &[])?;
    assert_pages(22)?;
    store.close();
    assert_pages(22)?;
    Ok(())
}

#[test]
fn inventory_follows_manifest_moves_and_empty_directories() -> Result<()> {
    use anyhow::Context;

    let temp = tempfile::tempdir().context("create inventory workspace")?;
    let store = Store::new(temp.path()).context("open inventory workspace")?;
    let changes = store.changes().context("prime empty inventory")?;
    assert_eq!(changes["projects"], json!([]));
    let p = project(&store, "Anchor").context("create Anchor")?;
    let base = store.root.join(p["folder"].as_str().unwrap());
    fs::write(base.join("Assets/Map.txt"), "test").context("write Map.txt")?;
    let maps = || store.search("Map", "", "");
    assert_eq!(maps().context("index Anchor")?["total"], 1);
    let renamed = store.root.join("Renamed");
    fs::rename(&base, &renamed)
        .with_context(|| format!("rename watched production {base:?} to {renamed:?}"))?;
    let catalog = store.catalog("").context("catalog after moving Anchor")?;
    assert_eq!(row(&catalog, &p)["folder"], "Renamed");

    // A move of a populated intermediate directory must also work while
    // subscribed. Check the first read at both the old and new locations.
    let gallery = renamed.join("Assets/Gallery");
    let archive = renamed.join("Assets/Archive");
    fs::create_dir_all(gallery.join("Deep")).context("create nested gallery")?;
    fs::write(gallery.join("Deep/Frame.txt"), "one").context("populate nested gallery")?;
    assert_eq!(store.search("Gallery/Deep", "", "")?["total"], 1);
    fs::rename(&gallery, &archive)
        .with_context(|| format!("move watched subtree {gallery:?} to {archive:?}"))?;
    assert_eq!(store.search("Gallery/Deep", "", "")?["total"], 0);
    assert_eq!(store.search("Archive/Deep", "", "")?["total"], 1);
    fs::write(archive.join("Deep/Frame.txt"), "longer").context("edit moved frame")?;
    let after = store.catalog("").context("catalog after nested edit")?;
    assert_eq!(row(&after, &p)["stats"]["bytes"], 10);

    let manifest = renamed.join(".storybench.json");
    let saved = renamed.join(".saved");
    fs::rename(&manifest, &saved).context("hide manifest in renamed production")?;
    assert_eq!(maps().context("search without manifest")?["total"], 0);
    let empty = store.changes().context("poll without manifest")?;
    assert_eq!(empty["projects"], json!([]));
    fs::rename(saved, manifest).context("restore manifest")?;
    assert_eq!(
        maps().context("search after restoring manifest")?["total"],
        1
    );
    fs::rename(&renamed, store.root.join(".hidden"))
        .with_context(|| format!("hide renamed production {renamed:?}"))?;
    assert_eq!(
        maps().context("search after hiding production")?["total"],
        0
    );
    Ok(())
}
