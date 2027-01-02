use std::fs;

use anyhow::Result;
use rusqlite::Connection;
use serde_json::json;
use storybench_store::Store;

// Detect actual opens (including the manifest and the Assets directory)
// without relying on scan timings or altering the Store's own watches.
#[cfg(target_os = "linux")]
fn watch_opens(path: &std::path::Path) -> Result<impl FnMut() -> Result<bool> + use<>> {
    use std::{
        ffi::CString,
        io::{ErrorKind, Read},
        os::{fd::FromRawFd, unix::ffi::OsStrExt},
    };

    let path = CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: the successful call transfers one owned nonblocking descriptor.
    let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    assert!(fd >= 0);
    let mut stream = unsafe { fs::File::from_raw_fd(fd) };
    // SAFETY: both the descriptor and terminated path are live for the call.
    assert!(unsafe { libc::inotify_add_watch(fd, path.as_ptr(), libc::IN_OPEN) } >= 0);
    Ok(move || match stream.read(&mut [0; 4096]) {
        Ok(size) => Ok(size > 0),
        Err(err) if err.kind() == ErrorKind::WouldBlock => Ok(false),
        Err(err) => Err(err.into()),
    })
}

fn peer_rename(lock: bool) -> Result<()> {
    let temp = tempfile::tempdir()?;
    let reader = Store::new(temp.path())?;
    let peer = Store::new(temp.path())?;
    let a = reader.create(&json!({"name":"North"}), "user")?;
    let b = reader.create(&json!({"name":"South"}), "user")?;
    let assets = reader
        .root
        .join(a["folder"].as_str().unwrap())
        .join("Assets");
    let other = reader.root.join(b["folder"].as_str().unwrap());
    fs::write(assets.join("Before.txt"), "one")?;
    fs::write(other.join("Assets/Quartz.txt"), "two")?;
    let since = reader.changes_since(None)?["cursor"].as_u64();
    let untouched = reader.search("qu", "", "")?;
    assert_eq!(untouched["total"], 1);
    assert_eq!(peer.search("before", "", "")?["total"], 1);
    fs::rename(assets.join("Before.txt"), assets.join("After.txt"))?;
    let after = peer.search("after", "", "")?;
    assert_eq!(after["total"], 1);

    if lock {
        let db = Connection::open(reader.root.join(".storybench/index.sqlite"))?;
        db.execute_batch("BEGIN IMMEDIATE")?;
        let fallback = reader.catalog("")?;
        assert!(
            fallback["warnings"]
                .to_string()
                .contains("Library index unavailable")
        );
        assert_eq!(fallback["projects"].as_array().unwrap().len(), 2);
        db.execute_batch("ROLLBACK")?;
    }

    #[cfg(target_os = "linux")]
    let mut opened = watch_opens(&other)?;
    let feed = reader.changes_since(since)?;
    assert_eq!(feed["reset"], false);
    assert_eq!(feed["changes"].as_array().unwrap().len(), 1);
    assert_eq!(feed["changes"][0]["id"], a["id"]);
    assert!(
        feed["changes"][0]["pages"]
            .as_array()
            .unwrap()
            .contains(&json!("assets"))
    );
    assert_eq!(reader.search("before", "", "")?["total"], 0);
    assert_eq!(reader.search("af", "", "")?, after);
    assert_eq!(reader.search("qu", "", "")?, untouched);
    assert_eq!(reader.catalog("")?["warnings"], json!([]));
    assert_eq!(
        reader.changes_since(feed["cursor"].as_u64())?["changes"],
        json!([])
    );
    #[cfg(target_os = "linux")]
    assert!(!opened()?, "reader reopened the unrelated production");

    fs::write(other.join("Assets/Opal.txt"), "three")?;
    assert_eq!(reader.search("opal", "", "")?["total"], 1);
    #[cfg(target_os = "linux")]
    assert!(opened()?, "reader did not reconcile an actual edit");
    Ok(())
}

#[test]
fn independently_indexed_rename_keeps_other_observations() -> Result<()> {
    peer_rename(false)
}

#[test]
fn retry_after_locked_peer_refresh_keeps_other_observations() -> Result<()> {
    peer_rename(true)
}

#[test]
fn matching_production_rows_do_not_hide_changed_files_or_rowids() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = store.create(&json!({"name":"Library"}), "user")?;
    let assets = store
        .root
        .join(p["folder"].as_str().unwrap())
        .join("Assets");
    fs::write(assets.join("Quartz.txt"), "one")?;
    let expected = store.search("qu", "", "")?;
    assert_eq!(expected["total"], 1);
    let since = store.changes_since(None)?["cursor"].as_u64();
    let db = Connection::open(store.root.join(".storybench/index.sqlite"))?;
    db.execute("UPDATE files SET rowid=rowid+100", [])?;
    assert_eq!(store.search("qu", "", "")?, expected);
    assert_eq!(store.search("quartz", "", "")?, expected);
    db.execute("UPDATE files SET data=json_set(data,'$.name','wrong')", [])?;
    assert_eq!(store.search("qu", "", "")?, expected);
    db.execute("UPDATE files SET search='injected'", [])?;
    assert_eq!(store.search("injected", "", "")?["total"], 0);
    assert_eq!(store.search("quartz", "", "")?, expected);
    assert_eq!(store.changes_since(since)?["changes"], json!([]));
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn sqlite_commit_during_verification_cannot_publish_stale_hits() -> Result<()> {
    for query in ["qu", "quartz"] {
        commit_during_verification(query)?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn commit_during_verification(query: &str) -> Result<()> {
    let temp = tempfile::tempdir()?;
    let reader = Store::new(temp.path())?;
    let a = reader.create(&json!({"name":"Atlas"}), "user")?;
    let z = reader.create(&json!({"name":"Zephyr"}), "user")?;
    let first = reader.root.join(a["folder"].as_str().unwrap());
    let last = reader.root.join(z["folder"].as_str().unwrap());
    assert!(first < last);
    fs::write(first.join("Assets/Quartz.txt"), "one")?;
    let expected = reader.search("qu", "", "")?;
    assert_eq!(expected["total"], 1);
    fs::write(last.join("Assets/Opal.txt"), "two")?;

    // The open of the later manifest places the commit after verification
    // of Atlas. This writer already changed the journal fingerprint. The
    // complementary late-BEGIN case uses a synchronous walk in library.rs.
    let db = Connection::open(reader.root.join(".storybench/index.sqlite"))?;
    db.execute_batch("BEGIN IMMEDIATE; UPDATE files SET data=json_set(data,'$.name','wrong')")?;
    let mut opened = watch_opens(&last.join(".storybench.json"))?;
    let result = std::thread::scope(|scope| -> Result<_> {
        let search = scope.spawn(|| reader.search(query, "", ""));
        while !opened()? {
            assert!(!search.is_finished(), "search skipped the changed manifest");
            std::thread::yield_now();
        }
        db.execute_batch("COMMIT")?;
        search.join().unwrap()
    })?;
    assert_eq!(result, expected);
    assert_eq!(reader.search("qu", "", "")?, expected);
    assert_eq!(reader.search("quartz", "", "")?, expected);
    assert_eq!(reader.search("opal", "", "")?["total"], 1);
    assert_eq!(reader.catalog("")?["warnings"], json!([]));
    Ok(())
}

#[test]
fn wal_writer_reuses_a_cached_rowid_and_leaves_the_main_file_untouched() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path())?;
    let p = store.create(&json!({"name":"Atlas"}), "user")?;
    let assets = store
        .root
        .join(p["folder"].as_str().unwrap())
        .join("Assets");
    fs::write(assets.join("Quartz.txt"), "one")?;
    fs::write(assets.join("Opal.txt"), "two")?;
    let quartz = store.search("qu", "", "")?;
    let opal = store.search("opal", "", "")?;
    assert_eq!(quartz["total"], 1);
    assert_eq!(opal["total"], 1);

    let path = store.root.join(".storybench/index.sqlite");
    let db = Connection::open(&path)?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0")?;
    assert_eq!(store.catalog("")?["warnings"], json!([]));
    let before = fs::read(&path)?;
    db.execute_batch(
        "BEGIN IMMEDIATE;
         UPDATE files SET rowid=-rowid;
         UPDATE files SET rowid=3+rowid;
         COMMIT",
    )?;
    assert_eq!(fs::read(path)?, before);
    assert_eq!(store.search("qu", "", "")?, quartz);
    assert_eq!(store.search("quartz", "", "")?, quartz);
    assert_eq!(store.search("op", "", "")?, opal);
    assert_eq!(store.search("opal", "", "")?, opal);
    assert_eq!(store.catalog("")?["warnings"], json!([]));
    let mismatches: i64 = db.query_row(
        "SELECT count(*) FROM files f LEFT JOIN terms t ON t.rowid=f.rowid
         WHERE f.search IS NOT t.search",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(mismatches, 0);
    Ok(())
}
