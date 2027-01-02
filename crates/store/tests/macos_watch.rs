//! A single workspace monitor has to invalidate both sides of a move even
//! when the file keeps its size, name and modification time. Exercise the
//! same public Store contract on every desktop platform.
use anyhow::Result;
use serde_json::json;
use std::{fs, io::Write};
use storybench_store::Store;

#[cfg(unix)]
#[test]
fn a_burst_and_an_open_writer_are_both_visible_on_the_first_poll() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let north = store.create(&json!({"name":"North"}), "user")?;
    let south = store.create(&json!({"name":"South"}), "user")?;
    let assets = |p: &serde_json::Value| {
        store
            .root
            .join(p["folder"].as_str().unwrap())
            .join("Assets")
    };
    let batch = assets(&north);
    let frame = assets(&south).join("Frame.txt");
    // More distinct vnodes than a single kevent64 read. Leave the other
    // production's writer open so delivery cannot depend on close.
    for i in 0..260 {
        fs::write(batch.join(format!("Clip-{i:03}.txt")), b"one")?;
    }
    fs::write(&frame, b"take")?;
    let mut writer = fs::OpenOptions::new().write(true).open(&frame)?;
    let before = store.changes_since(None)?;
    for i in 0..260 {
        fs::write(batch.join(format!("Clip-{i:03}.txt")), b"longer")?;
    }
    fs::write(assets(&south).join(".editor"), "temporary")?;
    writer.write_all(b"edit")?;
    let after = store.changes_since(before["cursor"].as_u64())?;
    let rows = after["changes"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "{after}");
    for project in [&north, &south] {
        assert!(rows.iter().any(|row| row["id"] == project["id"]));
    }
    assert_eq!(
        store.changes_since(after["cursor"].as_u64())?["changes"],
        json!([])
    );
    drop(writer);
    store.close();
    temp.close()?;
    Ok(())
}

#[test]
fn first_read_sees_in_place_edits_and_both_sides_of_a_move() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let reader = Store::new(temp.path())?;
    let peer = Store::new(temp.path())?;
    let north = reader.create(&json!({"name":"North"}), "user")?;
    let south = reader.create(&json!({"name":"South"}), "user")?;
    let source = reader
        .root
        .join(north["folder"].as_str().unwrap())
        .join("Assets");
    let target = reader
        .root
        .join(south["folder"].as_str().unwrap())
        .join("Assets");
    let file = source.join("Frame.txt");
    let moved = target.join("Frame.txt");
    fs::write(&file, b"take")?;
    let start = reader.changes_since(None)?["cursor"].as_u64().unwrap();
    assert_eq!(
        peer.search("frame.txt", "", "")?["items"][0]["projectId"],
        north["id"]
    );
    assert_eq!(reader.changes_since(Some(start))?["changes"], json!([]));

    let modified = file.metadata()?.modified()?;
    {
        let mut handle = fs::OpenOptions::new().write(true).open(&file)?;
        handle.write_all(b"edit")?;
        handle.set_times(fs::FileTimes::new().set_modified(modified))?;
    }
    let edit = reader.changes_since(Some(start))?;
    assert_eq!(edit["changes"].as_array().unwrap().len(), 1);
    assert_eq!(edit["changes"][0]["id"], north["id"]);
    let cursor = edit["cursor"].as_u64().unwrap();
    assert_eq!(peer.changes_since(Some(cursor))?["changes"], json!([]));

    fs::rename(&file, &moved)?;
    let changed = peer.changes_since(Some(cursor))?;
    let rows = changed["changes"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    for project in [&north, &south] {
        assert!(rows.iter().any(|row| row["id"] == project["id"]));
    }
    let found = reader.search("frame.txt", "", "")?;
    assert_eq!(found["total"], 1);
    assert_eq!(found["items"][0]["projectId"], south["id"]);
    assert_eq!(
        reader.changes_since(changed["cursor"].as_u64())?["changes"],
        json!([])
    );

    reader.close();
    let staged = target.join(".replacement");
    fs::write(&staged, b"replacement")?;
    fs::rename(staged, &moved)?;
    let catalog = peer.catalog("")?;
    let row = catalog["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == south["id"])
        .unwrap();
    assert_eq!(row["stats"]["bytes"], 11);
    fs::remove_file(&moved)?;
    assert_eq!(peer.search("frame.txt", "", "")?["total"], 0);
    peer.close();
    fs::write(file, b"offline")?;
    assert_eq!(
        reader.search("frame.txt", "", "")?["items"][0]["projectId"],
        north["id"]
    );
    Ok(())
}
