use rusqlite::Connection;
use serde_json::{Value, json};
use std::fs;
use storybench_core::{Result, read_json, write_json};
use storybench_store::Store;
use tempfile::{Builder, TempDir};

fn open() -> Result<(TempDir, Store)> {
    let dir = Builder::new().prefix("storybench-changes-").tempdir()?;
    let store = Store::new(dir.path())?;
    Ok((dir, store))
}
fn id(p: &Value) -> &str {
    p["id"].as_str().unwrap()
}
fn cursor(state: &Value) -> u64 {
    let value = state["cursor"].as_u64().unwrap();
    assert!(value <= 9_007_199_254_740_991);
    value
}
fn item<'a>(feed: &'a Value, entity: &str) -> &'a Value {
    assert_eq!(feed["reset"], false);
    feed["changes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == entity)
        .unwrap_or_else(|| panic!("Missing event for {entity}: {feed}"))
}
fn pages(row: &Value, included: &[&str], excluded: &[&str]) {
    let pages = row["pages"].as_array().unwrap();
    for &page in included {
        assert!(
            pages.iter().any(|name| name == page),
            "missing {page} in {row}"
        );
    }
    for &page in excluded {
        assert!(
            !pages.iter().any(|name| name == page),
            "unexpected {page} in {row}"
        );
    }
}
fn quiet(store: &Store, from: u64) -> Result<()> {
    for _ in 0..2 {
        assert_eq!(
            store.changes_since(Some(from))?,
            json!({"cursor":from,"reset":false,"changes":[]})
        );
    }
    Ok(())
}

#[test]
fn returned_style_and_cursor_cover_a_concurrent_change_and_revert() -> Result<()> {
    let (_dir, reader) = open()?;
    let writer = Store::new(&reader.root)?;
    let original = json!({"style":{"voice":"Original"}});
    let temporary = json!({"style":{"voice":"Temporary"}});
    writer.configure(&original, "user", None)?;
    let baseline = reader.catalog_with_cursor("")?;
    let mut last = cursor(&baseline);
    for _ in 0..10 {
        let snapshot = std::thread::scope(|scope| -> Result<_> {
            let write = scope.spawn(|| writer.configure(&temporary, "user", None));
            let snapshot = reader.catalog_with_cursor("")?;
            write.join().unwrap()?;
            Ok(snapshot)
        })?;
        writer.configure(&original, "user", None)?;
        let delta = reader.changes_since(Some(cursor(&snapshot)))?;
        if snapshot["style"] == baseline["style"] {
            assert_eq!(cursor(&snapshot), last);
            assert_eq!(delta["changes"], json!([]));
        } else {
            assert_eq!(snapshot["style"]["voice"], "Temporary");
            assert!(cursor(&snapshot) > last);
            pages(item(&delta, ""), &["style", "direction"], &["storage"]);
        }
        last = cursor(&delta);
    }
    quiet(&reader, last)
}

#[test]
fn shared_destinations_and_sibling_picker_follow_the_parent_roster() -> Result<()> {
    let (_dir, reader) = open()?;
    let writer = Store::new(&reader.root)?;
    let first = writer.create(
        &json!({"name":"Show","projectOnly":true,"initial":{"name":"One","mode":"video"}}),
        "user",
    )?;
    let parent = first["productionId"].as_str().unwrap();
    let start = cursor(&reader.catalog_with_cursor(parent)?);
    let second = writer.create_output(parent, &json!({"name":"Two","mode":"video"}), "user")?;
    let added = reader.changes_since(Some(start))?;
    let roster = ["overview", "assets", "navigation", "picker"];
    let other = ["review", "release", "direction", "story"];
    let parent_event = item(&added, parent);
    pages(parent_event, &roster, &other);
    let mut previous = cursor(&added);
    writer.update(id(&second), &json!({"name":"Revised"}), "user", None)?;
    let renamed = reader.changes_since(Some(previous))?;
    let row = item(&renamed, parent);
    assert_eq!(row["revision"], parent_event["revision"]);
    pages(row, &roster, &other);
    previous = cursor(&renamed);
    let manifest = reader.project_folder(id(&second))?.join(".storybench.json");
    for retired in [true, false] {
        let revision = writer.get(id(&second))?["revision"].as_u64();
        writer.retire_production(id(&second), retired, revision, &[])?;
        let change = reader.changes_since(Some(previous))?;
        pages(item(&change, parent), &roster, &other);
        previous = cursor(&change);
        assert_eq!(cursor(&reader.catalog_with_cursor(id(&first))?), previous);
        if retired {
            // External edits still reach the retired production's own row,
            // but it is no longer displayed in its sibling's picker.
            let mut hidden = read_json(&manifest)?;
            hidden["name"] = json!("Renamed while retired");
            write_json(&manifest, &hidden)?;
            let change = reader.changes_since(Some(previous))?;
            assert_eq!(change["changes"].as_array().unwrap().len(), 1);
            assert_eq!(change["changes"][0]["id"], id(&second));
            previous = cursor(&change);
        }
    }
    writer.update(id(&second), &json!({"brief":"Another edit"}), "agent", None)?;
    let change = reader.changes_since(Some(previous))?;
    if let Some(row) = change["changes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == parent)
    {
        pages(row, &["picker"], &["story", "assets", "overview"]);
    }
    pages(item(&change, id(&second)), &["brief"], &["assets"]);
    quiet(&reader, cursor(&change))
}

#[test]
fn archived_source_changes_identify_the_link_in_a_duplicate_heading() -> Result<()> {
    let (_dir, reader) = open()?;
    let writer = Store::new(&reader.root)?;
    let source = writer.create(
        &json!({"name":"Show","projectOnly":true,"initial":{"name":"One","mode":"video"}}),
        "user",
    )?;
    let parent = source["productionId"].as_str().unwrap();
    let duplicate = writer.create_output(
        parent,
        &json!({"name":"Copy","mode":"video","sourceId":id(&source)}),
        "user",
    )?;
    let mut current = writer.update(id(&source), &json!({"archived":true}), "user", None)?;
    let initial = reader.catalog_with_cursor(id(&duplicate))?;
    let selected = initial["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id(&duplicate))
        .unwrap();
    assert_eq!(selected["sourceId"], id(&source));
    let mut previous = cursor(&initial);
    for retired in [false, true] {
        let revision = current["revision"].as_u64();
        current = if retired {
            writer.retire_production(id(&source), true, revision, &[])?
        } else {
            writer.update(
                id(&source),
                &json!({"name":"Earlier report"}),
                "user",
                revision,
            )?
        };
        let delta = reader.changes_since(Some(previous))?;
        // The source row identifies the affected duplicate without
        // invalidating every other production's sidebar or Story tiles.
        let change = item(&delta, selected["sourceId"].as_str().unwrap());
        assert_eq!(change["parentId"], parent);
        pages(change, &["brief", "assets", "review", "direction"], &[]);
        pages(
            item(&delta, parent),
            &["overview", "assets"],
            &["navigation", "picker", "story", "review"],
        );
        let compact = reader.catalog_with_cursor("")?;
        let owner = compact["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == parent)
            .unwrap();
        let link = owner["production"]["outputs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == selected["sourceId"]);
        assert_eq!(
            link.map(|row| &row["name"]),
            (!retired).then_some(&current["name"])
        );
        previous = cursor(&delta);
        assert_eq!(cursor(&compact), previous);
    }
    quiet(&reader, previous)
}

#[test]
fn sibling_cover_time_and_badges_refresh_only_shared_controls() -> Result<()> {
    let (_dir, reader) = open()?;
    let writer = Store::new(&reader.root)?;
    let first = writer.create(
        &json!({"name":"Show","projectOnly":true,"initial":{"name":"One","mode":"video"}}),
        "user",
    )?;
    let parent = first["productionId"].as_str().unwrap();
    let second = writer.create_output(parent, &json!({"name":"Two","mode":"video"}), "user")?;
    let draft = writer.add_file(
        id(&second),
        &json!({"kind":"draft","mode":"video","name":"Cut.mp4"}),
        b"first".as_slice(),
        "agent",
    )?;
    let before = reader.catalog_with_cursor(id(&first))?;
    let tile = |state: &Value| {
        state["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == id(&second))
            .unwrap()
            .clone()
    };
    let old = tile(&before);
    assert_eq!(old["stats"]["cover"]["id"], id(&draft));
    assert_eq!(old["files"], json!([]));
    fs::write(writer.path(id(&second), id(&draft))?, "other")?;
    let replacement = reader.changes_since(Some(cursor(&before)))?;
    let excluded = ["review", "story", "assets", "overview", "release"];
    pages(item(&replacement, parent), &["picker"], &excluded);
    let snapshot = reader.catalog_with_cursor(id(&first))?;
    let updated = tile(&snapshot);
    assert_eq!(old["stats"]["cover"], updated["stats"]["cover"]);
    assert_ne!(old["revision"], updated["revision"]);
    assert_eq!(cursor(&replacement), cursor(&snapshot));
    let manifest = reader.project_folder(id(&second))?.join(".storybench.json");
    let mut external = read_json(&manifest)?;
    external["updatedAt"] = json!("2095-06-02T03:04:05.000Z");
    write_json(&manifest, &external)?;
    let time = reader.changes_since(Some(cursor(&replacement)))?;
    pages(item(&time, parent), &["picker"], &excluded);
    writer.update(
        id(&second),
        &json!({"notes":[{"fileId":id(&draft),"text":"Tighten this shot"}]}),
        "user",
        None,
    )?;
    let badge = reader.changes_since(Some(cursor(&time)))?;
    pages(item(&badge, parent), &["navigation", "picker"], &excluded);
    quiet(&reader, cursor(&badge))
}

#[test]
fn storage_follows_detached_upload_count_and_bytes_only() -> Result<()> {
    let (_dir, store) = open()?;
    let baseline = store.catalog_with_cursor("")?;
    let mut previous = cursor(&baseline);
    assert_eq!(baseline["detached"], json!({"files":0,"bytes":0}));
    let folder = store.root.join("Style references");
    fs::create_dir_all(&folder)?;
    fs::write(folder.join(".pending"), "staged")?;
    quiet(&store, previous)?;
    let path = folder.join("example.png");
    for content in ["first", "larger", ""] {
        if content.is_empty() {
            fs::remove_file(&path)?;
        } else {
            fs::write(&path, content)?;
        }
        let change = store.changes_since(Some(previous))?;
        assert_eq!(item(&change, "")["pages"], json!(["storage"]));
        let state = store.catalog_with_cursor("")?;
        assert_eq!(
            state["detached"],
            json!({"files": usize::from(!content.is_empty()), "bytes":content.len()})
        );
        previous = cursor(&change);
        assert_eq!(cursor(&state), previous);
        if !content.is_empty() {
            fs::write(&path, "x".repeat(content.len()))?;
        }
        quiet(&store, previous)?;
    }
    Ok(())
}

#[test]
fn snapshot_and_feed_agree_while_the_search_index_is_unavailable() -> Result<()> {
    let (_dir, reader) = open()?;
    let writer = Store::new(&reader.root)?;
    let first = writer.create(
        &json!({"name":"Show","projectOnly":true,"initial":{"name":"One","mode":"video"}}),
        "user",
    )?;
    let parent = first["productionId"].as_str().unwrap();
    let index = reader.root.join(".storybench/index.sqlite");
    fs::create_dir(&index)?;
    let initial = reader.catalog_with_cursor(id(&first))?;
    assert!(
        initial["warnings"]
            .to_string()
            .contains("Library index unavailable")
    );
    quiet(&reader, cursor(&initial))?;
    writer.update(id(&first), &json!({"name":"Revised"}), "user", None)?;
    let renamed = reader.catalog_with_cursor(parent)?;
    let delta = reader.changes_since(Some(cursor(&initial)))?;
    pages(
        item(&delta, parent),
        &["assets", "navigation", "picker"],
        &["release", "story"],
    );
    assert_eq!(cursor(&delta), cursor(&renamed));
    fs::remove_dir(&index)?;
    quiet(&reader, cursor(&renamed))?;
    assert_eq!(
        cursor(&reader.catalog_with_cursor(parent)?),
        cursor(&renamed)
    );
    Ok(())
}

#[test]
fn separate_clients_replay_and_coalesce_page_changes_without_touching_other_projects() -> Result<()>
{
    let (_dir, reader) = open()?;
    let p = reader.create(&json!({"name":"Film"}), "user")?;
    let other = reader.create(&json!({"name":"Unrelated"}), "user")?;
    let state = reader.catalog_with_cursor(id(&p))?;
    let start = cursor(&state);
    assert_eq!(state["projects"].as_array().unwrap().len(), 2);
    quiet(&reader, start)?;
    let writer = Store::new(&reader.root)?;
    writer.update(id(&p), &json!({"brief":"New story"}), "agent", None)?;
    let first = reader.changes_since(Some(start))?;
    let row = item(&first, id(&p));
    assert_ne!(id(row), id(&other));
    assert_eq!(row["revision"], 2);
    assert_eq!(first["changes"].as_array().unwrap().len(), 1);
    pages(
        row,
        &["home", "story", "history"],
        &["release", "review", "assets", "style"],
    );
    assert!(cursor(&first) > start);
    writer.update(id(&p), &json!({"style":{"voice":"Calm"}}), "user", None)?;
    let second = writer.changes_since(Some(cursor(&first)))?;
    pages(
        item(&second, id(&p)),
        &["direction", "story"],
        &["release", "review"],
    );
    let mut previous = reader.changes_since(Some(start))?;
    assert_eq!(previous["changes"].as_array().unwrap().len(), 1);
    assert_eq!(cursor(&previous), cursor(&second));
    assert_eq!(item(&previous, id(&p))["revision"], 3);
    pages(
        item(&previous, id(&p)),
        &["brief", "direction"],
        &["release"],
    );
    reader.close();
    assert_eq!(
        Store::new(&reader.root)?.changes_since(Some(start))?,
        previous
    );
    quiet(&reader, cursor(&second))?;
    let db = Connection::open(reader.root.join(".storybench/changes.sqlite"))?;
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM changes", [], |row| row
            .get::<_, i64>(0))?,
        2
    );
    drop(db);
    previous["changes"] = json!([]);
    assert_eq!(reader.changes_since(None)?, previous);
    Ok(())
}

#[test]
fn external_files_and_manifest_changes_survive_index_rebuilds_without_refresh_loops() -> Result<()>
{
    use anyhow::Context;

    let (_dir, store) = open().context("open change journal workspace")?;
    let child = store
        .create(
            &json!({
                "name":"Show","projectOnly":true,"initial":{"name":"Episode","mode":"video"}
            }),
            "user",
        )
        .context("create Show and Episode")?;
    let parent = child["productionId"].as_str().unwrap();
    let folder = store.project_folder(id(&child)).context("locate Episode")?;
    let take = folder.join("Assets/Take.mov");
    let mut last = cursor(&store.changes_since(None).context("prime change feed")?);
    for bytes in [b"take", b"edit"] {
        fs::write(&take, bytes).with_context(|| format!("write {}", take.display()))?;
        let feed = store
            .changes_since(Some(last))
            .context("poll after writing Take.mov")?;
        let row = item(&feed, id(&child));
        assert_eq!(row["parentId"], parent);
        assert_eq!(row["removed"], false);
        pages(
            row,
            &["assets", "overview", "story", "home", "storage"],
            &["review", "release"],
        );
        last = cursor(&feed);
        quiet(&store, last).context("idle polls after writing Take.mov")?;
    }
    fs::remove_file(&take).with_context(|| format!("delete {}", take.display()))?;
    let deleted = store
        .changes_since(Some(last))
        .context("poll after deleting Take.mov")?;
    pages(item(&deleted, id(&child)), &["assets"], &[]);
    last = cursor(&deleted);
    let meta = store.root.join(".storybench");
    fs::write(meta.join("unrelated.cache"), "cache").context("write unrelated cache")?;
    fs::remove_file(meta.join("index.sqlite")).context("remove warm index.sqlite")?;
    store
        .search("take", "", "")
        .context("rebuild deleted index")?;
    quiet(&store, last).context("idle polls after rebuilding index")?;
    let manifest = folder.join(".storybench.json");
    let mut data = read_json(&manifest).context("read Episode manifest")?;
    let revision = data["revision"].clone();
    data["brief"] = "External rewrite".into();
    write_json(&manifest, &data).context("replace Episode manifest")?;
    let updated = store
        .changes_since(Some(last))
        .context("poll after replacing manifest")?;
    assert_eq!(item(&updated, id(&child))["revision"], revision);
    pages(item(&updated, id(&child)), &["story"], &["release"]);
    write_json(&manifest, &data).context("repeat identical manifest replacement")?;
    quiet(&store, cursor(&updated)).context("idle polls after identical replacement")?;
    let renamed = store.root.join("Renamed");
    fs::rename(&folder, &renamed)
        .with_context(|| format!("rename watched production {folder:?} to {renamed:?}"))?;
    let moved = store
        .changes_since(Some(cursor(&updated)))
        .context("poll after Episode move")?;
    assert_eq!(item(&moved, id(&child))["removed"], false);
    fs::rename(&renamed, store.root.join(".removed"))
        .with_context(|| format!("hide renamed production {renamed:?}"))?;
    let removed = store
        .changes_since(Some(cursor(&moved)))
        .context("poll after hiding Episode")?;
    assert_eq!(item(&removed, id(&child))["removed"], true);
    assert_eq!(item(&removed, id(&child))["parentId"], parent);
    quiet(&store, cursor(&removed)).context("idle polls after hiding Episode")?;
    Ok(())
}

#[test]
fn published_story_and_decision_indexes_project_briefs_and_settings_invalidate_their_pages()
-> Result<()> {
    let (_dir, store) = open()?;
    let child = store.create(
        &json!({
            "name":"Show","projectOnly":true,"initial":{"name":"Episode","mode":"video"}
        }),
        "user",
    )?;
    let parent = child["productionId"].as_str().unwrap();
    let folder = store.project_folder(id(&child))?;
    let start = cursor(&store.changes_since(None)?);
    let arcs = folder.join(".storybench-video/arcs");
    let decisions = folder.join(".storybench-postures");
    fs::create_dir_all(&arcs)?;
    fs::create_dir(&decisions)?;
    fs::write(arcs.join("lock.db"), "irrelevant")?;
    fs::write(decisions.join("pending.json"), "irrelevant")?;
    quiet(&store, start)?;
    fs::write(arcs.join("index.json"), r#"{"revision":1}"#)?;
    let story = store.changes_since(Some(start))?;
    pages(
        item(&story, id(&child)),
        &["story"],
        &["home", "review", "direction"],
    );
    fs::write(decisions.join("index.json"), r#"{"revision":2}"#)?;
    let posture = store.changes_since(Some(cursor(&story)))?;
    pages(
        item(&posture, id(&child)),
        &["direction"],
        &["assets", "story"],
    );
    fs::write(
        store.project_folder(parent)?.join("PROJECT.md"),
        "Revised brief",
    )?;
    let brief = store.changes_since(Some(cursor(&posture)))?;
    pages(
        item(&brief, parent),
        &["brief", "story", "overview"],
        &["assets"],
    );
    store.configure(&json!({"style":{"voice":"Calm"}}), "user", None)?;
    let style = store.changes_since(Some(cursor(&brief)))?;
    pages(
        item(&style, ""),
        &["direction", "style"],
        &["review", "release"],
    );
    store.configure(&json!({"policy":{"workDays":3}}), "user", None)?;
    let policy = store.changes_since(Some(cursor(&style)))?;
    pages(
        item(&policy, ""),
        &["storage"],
        &["style", "story", "review", "release"],
    );
    quiet(&store, cursor(&policy))?;
    Ok(())
}

#[test]
fn existing_page_journal_can_publish_shared_controls_without_a_reset() -> Result<()> {
    let (_dir, reader) = open()?;
    let first = reader.create(
        &json!({"name":"Show","projectOnly":true,"initial":{"name":"One","mode":"video"}}),
        "user",
    )?;
    let parent = first["productionId"].as_str().unwrap();
    let latest = cursor(&reader.catalog_with_cursor(id(&first))?);
    reader.close();
    let db = Connection::open(reader.root.join(".storybench/changes.sqlite"))?;
    db.execute("UPDATE page_state SET pages=substr(pages, 1, 96)", [])?;
    drop(db);
    let change = reader.changes_since(Some(latest))?;
    assert_eq!(change["changes"].as_array().unwrap().len(), 1);
    assert_eq!(
        item(&change, parent)["pages"],
        json!(["navigation", "picker"])
    );
    quiet(&reader, cursor(&change))
}

#[test]
fn deleted_or_unavailable_journal_tells_existing_readers_to_reload_once() -> Result<()> {
    let (_dir, store) = open()?;
    let start = cursor(&store.changes_since(None)?);
    let p = store.create(&json!({"name":"New"}), "user")?;
    let events = store.changes_since(Some(start))?;
    assert_eq!(item(&events, id(&p))["removed"], false);
    let latest = cursor(&events);
    for stale in [0, latest + 1] {
        assert_eq!(
            store.changes_since(Some(stale))?,
            json!({"cursor":latest,"reset":true,"changes":[]})
        );
    }
    let file = store.root.join(".storybench/changes.sqlite");
    fs::remove_file(&file)?;
    let rebuilt = store.changes_since(Some(latest))?;
    assert_eq!(rebuilt["reset"], true);
    quiet(&store, cursor(&rebuilt))?;
    fs::remove_file(&file)?;
    fs::create_dir(&file)?;
    let fallback = store.changes_since(Some(cursor(&rebuilt)))?;
    assert_eq!(fallback["reset"], true);
    quiet(&store, cursor(&fallback))?;
    store.update(id(&p), &json!({"brief":"Active"}), "user", None)?;
    let update = store.changes_since(Some(cursor(&fallback)))?;
    pages(item(&update, id(&p)), &["story"], &[]);
    fs::remove_dir(&file)?;
    let restored = store.changes_since(Some(cursor(&update)))?;
    assert_eq!(restored["reset"], true);
    quiet(&store, cursor(&restored))?;
    Ok(())
}

#[test]
fn gaps_in_the_recorded_range_reset_only_clients_who_missed_a_row() -> Result<()> {
    let (_dir, store) = open()?;
    let start = cursor(&store.changes_since(None)?);
    let p = store.create(&json!({"name":"Film"}), "user")?;
    let first = store.changes_since(Some(start))?;
    store.update(id(&p), &json!({"brief":"Revised"}), "agent", None)?;
    let next = store.changes_since(Some(cursor(&first)))?;
    let db = Connection::open(store.root.join(".storybench/changes.sqlite"))?;
    db.execute(
        "DELETE FROM changes WHERE cursor=?1",
        [i64::try_from(cursor(&first))?],
    )?;
    drop(db);
    let missed = store.changes_since(Some(start))?;
    assert_eq!(missed["reset"], true);
    assert_eq!(cursor(&missed), cursor(&next));
    assert_eq!(store.changes_since(Some(cursor(&first)))?, next);
    quiet(&store, cursor(&next))?;
    Ok(())
}
