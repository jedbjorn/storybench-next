use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use storybench_core::{
    Result, directory, error, file_name, fingerprint_handle, fingerprint_path, link_count, uuid,
};
use storybench_store::Store;

use super::{array, check, length_is, page, truthy};

const LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

fn upload_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            }
        })
}

pub(crate) fn read_handle(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    options.open(path)
}

struct Inbox {
    dir: PathBuf,
    ids: HashSet<String>,
    cutoff: SystemTime,
}

struct Entry {
    id: String,
    name: String,
    size: u64,
    path: PathBuf,
    stamp: String,
    hash: String,
    time: SystemTime,
}

impl Inbox {
    fn open(store: &Store, scope: &str) -> Result<Self> {
        check(
            scope == "library" || upload_id(scope),
            "Invalid inbox scope.",
        )?;
        if scope != "library" {
            store.project_folder(scope)?;
        }
        let dir = directory(&directory(&store.root, ".storybench")?, "inbox")?;
        let cutoff = SystemTime::now() - LIFETIME;
        let mut ids = HashSet::new();
        for row in fs::read_dir(&dir)? {
            let row = row?;
            let file_name = row.file_name();
            let Some((id, extension)) = file_name.to_str().and_then(|name| name.split_once('.'))
            else {
                continue;
            };
            if !upload_id(id) || !matches!(extension, "json" | "data") {
                continue;
            }
            let path = row.path();
            let info = match fs::symlink_metadata(&path) {
                Ok(info) => info,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => return Err(err.into()),
            };
            if !info.is_file() || link_count(&path)? != 1 {
                continue;
            }
            if info.modified()? <= cutoff {
                let _ = fs::remove_file(path);
            } else if extension == "json" {
                ids.insert(id.to_owned());
            }
        }
        Ok(Self { dir, ids, cutoff })
    }

    fn lookup(&self, scope: &str, id: &str) -> Option<Entry> {
        self.ids
            .contains(id)
            .then(|| self.receipt(scope, id).ok())
            .flatten()
    }

    fn receipt(&self, scope: &str, id: &str) -> Result<Entry> {
        let metadata = self.dir.join(format!("{id}.json"));
        let receipt = read_handle(&metadata)?;
        let info = receipt.metadata()?;
        let time = info.modified()?;
        check(
            info.is_file()
                && link_count(&metadata)? == 1
                && fingerprint_path(&metadata)? == fingerprint_handle(&receipt)?
                && info.len() <= 4096
                && time > self.cutoff,
            "Invalid upload.",
        )?;
        let row: Value = serde_json::from_reader(receipt.take(4096))?;
        let text = |key| row[key].as_str().unwrap_or_default();
        let hash = text("hash");
        check(
            text("id") == id
                && text("scopeId") == scope
                && hash.len() == 64
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "Invalid upload.",
        )?;
        let name = file_name(text("name"))?;
        let path = self.dir.join(format!("{id}.data"));
        let data = fs::symlink_metadata(&path)?;
        let stamp = fingerprint_path(&path)?;
        check(
            data.is_file() && link_count(&path)? == 1 && stamp == text("stamp"),
            "Invalid upload.",
        )?;
        Ok(Entry {
            id: id.into(),
            name: name.into(),
            size: data.len(),
            path,
            stamp,
            hash: hash.into(),
            time,
        })
    }
}

fn create_private(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

pub fn stage_inbox(store: &Store, scope: &str, name: &str, mut reader: impl Read) -> Result<Value> {
    file_name(name)?;
    let state = Inbox::open(store, scope)?;
    let id = uuid();
    let path = state.dir.join(format!("{id}.data"));
    let metadata = state.dir.join(format!("{id}.json"));
    let mut output = create_private(&path)?;
    let mut receipt_created = false;
    let result = (|| {
        let mut hash = Sha256::new();
        let mut buffer = [0; 64 * 1024];
        loop {
            let count = match reader.read(&mut buffer) {
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                result => result?,
            };
            if count == 0 {
                break;
            }
            hash.update(&buffer[..count]);
            output.write_all(&buffer[..count])?;
        }
        output.sync_all()?;
        drop(output);
        let info = fs::symlink_metadata(&path)?;
        check(info.is_file() && link_count(&path)? == 1, "Invalid upload.")?;
        let mut receipt = create_private(&metadata)?;
        receipt_created = true;
        serde_json::to_writer(
            &mut receipt,
            &json!({
                "id": id, "scopeId": scope, "name": name, "hash": format!("{:x}", hash.finalize()),
                "stamp": fingerprint_path(&path)?
            }),
        )?;
        receipt.sync_all()?;
        Ok(json!({"id": id, "name": name, "size": info.len()}))
    })();
    if result.is_err() {
        let _ = fs::remove_file(path);
        if receipt_created {
            let _ = fs::remove_file(metadata);
        }
    }
    result
}

pub fn purge_inbox(store: &Store, scopes: &[String]) -> Result<()> {
    let state = Inbox::open(store, "library")?;
    for id in &state.ids {
        if let Some(entry) = scopes.iter().find_map(|scope| state.lookup(scope, id)) {
            fs::remove_file(entry.path)?;
            fs::remove_file(state.dir.join(format!("{id}.json")))?;
        }
    }
    Ok(())
}

pub fn list_inbox(store: &Store, scope: &str, options: &Value) -> Result<Value> {
    let offset = options.get("offset").map_or(Some(0), Value::as_u64);
    let limit = options.get("limit").map_or(Some(20), Value::as_u64);
    check(
        offset.is_some_and(|n| n <= 9_007_199_254_740_991)
            && limit.is_some_and(|n| (1..=100).contains(&n)),
        "Invalid inbox page.",
    )?;
    let state = Inbox::open(store, scope)?;
    let mut rows: Vec<_> = state
        .ids
        .iter()
        .filter_map(|id| state.lookup(scope, id))
        .collect();
    rows.sort_by(|a, b| b.time.cmp(&a.time).then_with(|| a.id.cmp(&b.id)));
    Ok(page(
        rows.into_iter()
            .map(|row| json!({"id": row.id, "name": row.name, "size": row.size})),
        offset.unwrap_or_default(),
        limit.unwrap_or_default(),
    ))
}

fn destination(store: &Store, scope: &str, id: &str) -> Result<Value> {
    let child = scope != "library" && scope != id;
    if child {
        let project = store.get(scope)?;
        check(
            truthy(&project["projectOnly"])
                && array(&project["outputIds"])
                    .iter()
                    .any(|output| output == id),
            "Choose a production in this project.",
        )?;
    }
    let target = store.get(id)?;
    check(
        !truthy(&target["disconnected"]) && (!child || target["productionId"] == scope),
        "Choose a connected production.",
    )?;
    Ok(target)
}

struct UploadReader {
    file: File,
    stamp: String,
    changed: bool,
}

impl Read for UploadReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = self.file.read(buf)?;
        if count == 0
            && !buf.is_empty()
            && fingerprint_handle(&self.file).map_err(io::Error::other)? != self.stamp
        {
            self.changed = true;
            return Err(io::Error::other("Upload changed. Select the file again."));
        }
        Ok(count)
    }
}

fn duplicate(
    store: &Store,
    target: &Value,
    entry: &Entry,
    hashes: &mut HashMap<(PathBuf, String), String>,
) -> Result<Option<Value>> {
    for file in array(&target["files"]) {
        if file["size"].as_u64() != Some(entry.size)
            || !matches!(file["kind"].as_str(), Some("asset" | "source"))
        {
            continue;
        }
        let path = store.path(
            target["id"].as_str().unwrap_or_default(),
            file["id"].as_str().unwrap_or_default(),
        )?;
        let info = fs::symlink_metadata(&path)?;
        check(info.is_file(), "File changed during import.")?;
        let stamp = fingerprint_path(&path)?;
        let key = (path.clone(), stamp.clone());
        if !hashes.contains_key(&key) {
            let mut handle = read_handle(&path)?;
            check(
                fingerprint_handle(&handle)? == stamp,
                "File changed during import.",
            )?;
            let mut hash = Sha256::new();
            io::copy(&mut handle, &mut hash)?;
            check(
                fingerprint_handle(&handle)? == stamp,
                "File changed during import.",
            )?;
            hashes.insert(key.clone(), format!("{:x}", hash.finalize()));
        }
        if hashes.get(&key) == Some(&entry.hash) {
            return Ok(Some(file.clone()));
        }
    }
    Ok(None)
}

pub fn import_inbox(store: &Store, scope: &str, items: &Value) -> Result<Value> {
    check(length_is(items, 1, 100), "Choose 1–100 uploads.")?;
    let state = Inbox::open(store, scope)?;
    let mut targets = HashMap::new();
    let mut hashes = HashMap::new();
    let mut rows = Vec::new();
    let (mut imported, mut duplicates, mut failed) = (0, 0, 0);
    for item in array(items) {
        let id = item["id"].as_str().unwrap_or_default();
        let key = item["productionId"].as_str().unwrap_or_default();
        let kind = item["kind"].as_str().unwrap_or_default();
        let mut row = json!({});
        if upload_id(id) {
            row["id"] = json!(id);
        }
        if upload_id(key) {
            row["productionId"] = json!(key);
        }
        let result = (|| {
            check(
                upload_id(key) && matches!(kind, "asset" | "source"),
                "Choose a production and source or asset.",
            )?;
            check(
                item.as_object().is_some_and(|obj| {
                    obj.keys()
                        .all(|k| matches!(k.as_str(), "id" | "productionId" | "kind"))
                }),
                "Use an upload ID, production ID and kind only.",
            )?;
            check(upload_id(id), "Invalid upload ID.")?;
            let entry = state
                .lookup(scope, id)
                .ok_or_else(|| error(400, "Upload unavailable. Select the file again."))?;
            if !targets.contains_key(key) {
                targets.insert(key, destination(store, scope, key)?);
            }
            let target = targets.get_mut(key).expect("destination loaded");
            check(
                !truthy(&target["projectOnly"]) || kind == "asset",
                "Choose an asset for a shared project file.",
            )?;
            if let Some(existing) = duplicate(store, target, &entry, &mut hashes)? {
                return Ok((existing, "duplicate"));
            }
            let file = read_handle(&entry.path)?;
            check(
                fingerprint_handle(&file)? == entry.stamp,
                "Upload changed. Select the file again.",
            )?;
            let mut reader = UploadReader {
                file,
                stamp: entry.stamp,
                changed: false,
            };
            let added = store.add_file(
                key,
                &json!({"name": entry.name, "kind": kind}),
                &mut reader,
                "agent",
            );
            check(!reader.changed, "Upload changed. Select the file again.")?;
            let file = added?;
            target["files"]
                .as_array_mut()
                .expect("store files")
                .push(file.clone());
            let path = store.path(key, file["id"].as_str().unwrap_or_default())?;
            let stamp = fingerprint_path(&path)?;
            hashes.insert((path, stamp), entry.hash);
            Ok::<_, anyhow::Error>((file, "imported"))
        })();
        match result {
            Ok((file, status)) => {
                if status == "imported" {
                    imported += 1
                } else {
                    duplicates += 1
                }
                row["status"] = json!(status);
                row["fileId"] = file["id"].clone();
                row["path"] = file["path"].clone();
            }
            Err(err) => {
                failed += 1;
                let message = err.to_string();
                let safe = !message.contains(store.root.to_string_lossy().as_ref())
                    && !err
                        .chain()
                        .any(|cause| cause.is::<io::Error>() || cause.is::<serde_json::Error>());
                row["status"] = json!("failed");
                row["error"] = json!(if safe {
                    &message
                } else {
                    "File unavailable. Retry the import."
                });
            }
        }
        rows.push(row);
    }
    Ok(json!({"items": rows, "imported": imported, "duplicates": duplicates, "failed": failed}))
}
