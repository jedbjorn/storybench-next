//! Exercise the public catalog/search paths on real files. Also run these
//! cases on Unix so the same first-poll behavior is checked on every host.
use anyhow::Result;
use serde_json::{Value, json};
use std::fs;
use storybench_store::Store;

#[test]
fn hidden_batches_do_not_mask_a_visible_rename_or_an_external_manifest() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let project = store.create(&json!({"name":"Frames"}), "user")?;
    let base = store.root.join(project["folder"].as_str().unwrap());
    let manifest = base.join(".storybench.json");
    let staged = base.join(".staged");
    let visible = base.join("Gallery");
    let frame = visible.join("Frame.txt");
    let initial = store.catalog("")?;
    fs::create_dir(&staged)?;
    fs::write(staged.join("Frame.txt"), "test")?;
    assert_eq!(store.catalog("")?, initial);

    fs::write(base.join(".journal"), "pending")?;
    fs::rename(&staged, &visible)?;
    assert_eq!(store.search("frame.txt", "", "")?["total"], 1);
    fs::write(&frame, "replacement")?;
    assert_eq!(store.catalog("")?["projects"][0]["stats"]["bytes"], 11);

    let mut data: Value = serde_json::from_slice(&fs::read(&manifest)?)?;
    data["name"] = json!("Renamed externally");
    storybench_core::write_json(&manifest, &data)?;
    assert_eq!(
        store.search("frame.txt", "", "")?["items"][0]["projectName"],
        "Renamed externally"
    );
    fs::rename(&visible, &staged)?;
    assert_eq!(store.search("frame.txt", "", "")?["total"], 0);
    fs::rename(&staged, &visible)?;
    assert_eq!(store.search("frame.txt", "", "")?["total"], 1);
    fs::remove_file(frame)?;
    assert_eq!(store.search("frame.txt", "", "")?["total"], 0);
    store.close();
    temp.close()?;
    Ok(())
}

#[test]
fn a_burst_larger_than_the_notification_buffer_recovers_on_the_first_poll() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let project = store.create(&json!({"name":"Burst"}), "user")?;
    let assets = store
        .root
        .join(project["folder"].as_str().unwrap())
        .join("Assets");
    store.catalog("")?;
    // The first hidden creation completes the outstanding read. Queue more
    // than 4 KiB of hidden names before the visible event on that same handle.
    for n in 0..100 {
        fs::write(assets.join(format!(".editor-{n:03}-temporary-file")), "")?;
    }
    let file = assets.join("Visible.txt");
    fs::write(&file, "new")?;
    assert_eq!(store.search("visible.txt", "", "")?["total"], 1);
    assert_eq!(store.catalog("")?["projects"][0]["stats"]["files"], 1);
    fs::rename(file, assets.join("After.txt"))?;
    assert_eq!(store.search("after.txt", "", "")?["total"], 1);
    store.close();
    temp.close()?;
    Ok(())
}
