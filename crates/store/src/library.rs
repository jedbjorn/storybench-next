use super::*;

mod watch;

use std::{
    hash::{DefaultHasher, Hash, Hasher},
    time::{Duration, Instant, SystemTime},
};

use rusqlite::{Connection, ErrorCode, OpenFlags, params};
use sha2::{Digest, Sha256};

use manifest::{Entry, into_public, inventory, read_manifest, reconcile_observed};
use projects::group_outputs;
use summary::{STAGES, index_files, matches_scope, search_categories};

const INDEX_VERSION: u32 = 1;
const SEARCH_LIMIT: usize = 30;

#[derive(Default)]
pub(super) struct LibraryIndex {
    observed: HashMap<String, Observation>,
    checked: Option<((u64, u64), Option<SystemTime>)>,
    monitor: watch::Monitor,
    inventory: Option<watch::Watches>,
    database: Option<String>,
    projects: Vec<Value>,
    by_folder: HashMap<String, usize>,
    literal: HashMap<String, LiteralIndex>,
    changes: Value,
}

struct Observation {
    snapshot: crate::changes::Projection,
    valid_until: Instant,
    verification: Verification,
    watches: watch::Watches,
    stamp: String,
    directories: Vec<(PathBuf, String)>,
    files: Vec<(PathBuf, String)>,
    next_file: usize,
    summary: String,
    pending: Option<Vec<DiskRow>>,
    style: Option<Arc<str>>,
    fixed_proposal: bool,
    incomplete: bool,
}

// All six fields of the stored fingerprint. Parse the reconciled value
// once so checking thousands of watched files requires no formatting.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Stamp {
    dev: u64,
    ino: u64,
    size: u64,
    modified: i128,
    changed: i128,
    links: u64,
}

impl Stamp {
    fn from_info(info: &Info) -> Self {
        let (dev, ino) = identity(info);
        #[cfg(unix)]
        let changed = {
            use std::os::unix::fs::MetadataExt;
            i128::from(info.ctime()) * 1_000_000_000 + i128::from(info.ctime_nsec())
        };
        #[cfg(windows)]
        let changed = info.identity.ctime_ns;
        Self {
            dev,
            ino,
            size: info.len(),
            modified: mtime(info),
            changed,
            links: links(info),
        }
    }

    fn parse(value: &str) -> Option<Self> {
        let mut fields = value.split('/');
        let stamp = Self {
            dev: fields.next()?.parse().ok()?,
            ino: fields.next()?.parse().ok()?,
            size: fields.next()?.parse().ok()?,
            modified: fields.next()?.parse().ok()?,
            changed: fields.next()?.parse().ok()?,
            links: fields.next()?.parse().ok()?,
        };
        fields.next().is_none().then_some(stamp)
    }
}

// A healthy watcher handles external updates immediately. At the periodic
// deadline, check its original path fingerprints before deciding whether a
// full reconciliation and new subscriptions are necessary.
#[derive(Default)]
struct Verification {
    directories: Vec<(PathBuf, String)>,
    files: Vec<(PathBuf, Stamp)>,
}

impl Verification {
    fn unchanged(&self) -> bool {
        // Check each parent before looking through it, as in the walker.
        self.directories.iter().all(|(path, stamp)| {
            stat(path).is_ok_and(|info| info.is_dir() && fingerprint(&info) == *stamp)
        }) && self.files.iter().all(|(path, stamp)| {
            stat(path).is_ok_and(|info| info.is_file() && Stamp::from_info(&info) == *stamp)
        })
    }
}

fn verification_deadline(folder: &str, now: Instant) -> Instant {
    let mut hash = DefaultHasher::new();
    folder.hash(&mut hash);
    now + Duration::from_millis(30_000 + hash.finish() % 30_000)
}

impl Observation {
    fn new(folder: &str) -> Self {
        Self {
            snapshot: Default::default(),
            valid_until: verification_deadline(folder, Instant::now()),
            verification: Verification::default(),
            directories: Vec::new(),
            watches: watch::Watches::default(),
            stamp: String::new(),
            files: Vec::new(),
            next_file: 0,
            summary: String::new(),
            pending: None,
            style: None,
            fixed_proposal: false,
            incomplete: false,
        }
    }

    fn observe_directory(&mut self, path: &Path) {
        #[cfg(test)]
        tests::visit(path, &mut self.watches);
        let watched = self.watches.add(path);
        match stat(path) {
            Ok(info) if info.is_dir() => {
                let paths = if watched {
                    &mut self.verification.directories
                } else {
                    &mut self.directories
                };
                paths.push((path.to_owned(), fingerprint(&info)));
            }
            _ => self.incomplete = true,
        }
    }

    fn capture_files(&mut self, base: &Path, project: &Value) {
        #[cfg(not(target_os = "macos"))]
        let parents: HashSet<_> = self
            .directories
            .iter()
            .map(|(path, _)| path.as_path())
            .collect();
        let mut capture = |relative: &str, stamp: &str| {
            let path = base.join(relative);
            // Darwin directory notifications cover membership only.
            #[cfg(target_os = "macos")]
            let watched = self.watches.add_file(&path, stamp);
            // A write via another hard link need not notify this parent.
            #[cfg(not(target_os = "macos"))]
            let watched = stamp.ends_with("/1")
                && path
                    .parent()
                    .is_some_and(|parent| !parents.contains(parent));
            if watched && let Some(expected) = Stamp::parse(stamp) {
                self.verification.files.push((path, expected));
            } else {
                self.files.push((path, stamp.to_owned()));
            }
        };
        for file in rows(&project["files"]) {
            if let Some(stamp) = file["stamp"].as_str() {
                capture(s(&file["path"]), stamp);
            }
        }
        if let Some(stamp) = project["briefStamp"].as_str() {
            capture("PROJECT.md", stamp);
        }
    }

    fn verify(&mut self, folder: &str, now: Instant) {
        // Retry degraded watches on the same staggered schedule. Their
        // directory and file fallback still runs in full on every poll.
        if !self.directories.is_empty() || !self.files.is_empty() || !self.verification.unchanged()
        {
            self.incomplete = true;
        } else {
            self.valid_until = verification_deadline(folder, now);
        }
    }

    // Replacing the hidden manifest also changes its parent's stamp.
    // Accept the new stamp only if a shallow listing still matches the walk.
    // Changes after the stat remain visible on the next verification.
    fn verify_root(
        &mut self,
        base: &Path,
        project: &Value,
        mut children: HashSet<PathBuf>,
    ) -> Result<()> {
        let info = stat(base)?;
        if !info.is_dir() {
            self.incomplete = true;
            return Ok(());
        }
        let mut files: HashSet<_> = rows(&project["files"])
            .iter()
            .map(|file| s(&file["path"]))
            .filter(|path| !path.contains('/'))
            .collect();
        if project["briefStamp"].is_string() {
            files.insert("PROJECT.md");
        }
        for entry in fs::read_dir(base)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if relative_path(&name).is_err() {
                continue;
            }
            let kind = entry.file_type()?;
            if (kind.is_dir() && !children.remove(&entry.path()))
                || (kind.is_file() && !files.remove(name.as_ref()))
            {
                self.incomplete = true;
                return Ok(());
            }
        }
        self.incomplete |= !children.is_empty() || !files.is_empty();
        if let Some((_, stamp)) = self
            .directories
            .first_mut()
            .filter(|(dir, _)| dir == base)
            .or_else(|| {
                self.verification
                    .directories
                    .first_mut()
                    .filter(|(dir, _)| dir == base)
            })
        {
            *stamp = fingerprint(&info);
        } else {
            self.incomplete = true;
        }
        Ok(())
    }

    fn current(&mut self, style: &str, budget: usize) -> bool {
        if self.incomplete
            || self.fixed_proposal
            || self
                .style
                .as_deref()
                .is_some_and(|previous| previous != style)
        {
            return false;
        }
        // The walker visits each parent before its descendants. Check in
        // that order and stop before probing a replaced directory's children.
        for (path, stamp) in &self.directories {
            if !stat(path).is_ok_and(|info| info.is_dir() && fingerprint(&info) == *stamp) {
                return false;
            }
        }
        // Unwatched files have to be checked even when the parent is
        // unchanged. The production reader always supplies the full budget.
        for _ in 0..budget.min(self.files.len()) {
            let (path, stamp) = &self.files[self.next_file];
            self.next_file = (self.next_file + 1) % self.files.len();
            if !stat(path).is_ok_and(|info| info.is_file() && fingerprint(&info) == *stamp) {
                return false;
            }
        }
        true
    }
}

// A suspended client can resume with every deadline due. Check independent
// productions concurrently in that case, keeping each tree parent-first.
// All checks finish under the same library lock before we read the index.
fn verify_expired(due: &mut [(&str, &mut Observation)], now: Instant) -> bool {
    use std::thread;

    let files = due
        .iter()
        .map(|(_, o)| o.verification.files.len())
        .sum::<usize>();
    if due.len() < 2 || files < 4096 {
        for (folder, observation) in due.iter_mut() {
            observation.verify(folder, now);
        }
    } else {
        let workers = thread::available_parallelism()
            .map_or(1, |n| n.get().min(4))
            .min(due.len());
        let remaining = Mutex::new(due.iter_mut());
        let run = || loop {
            let Some((folder, observation)) = remaining.lock().next() else {
                break;
            };
            observation.verify(folder, now);
        };
        thread::scope(|scope| {
            for _ in 1..workers {
                if thread::Builder::new().spawn_scoped(scope, run).is_err() {
                    break;
                }
            }
            // The caller drains any work left if a worker cannot start.
            run();
        });
    }
    due.iter().any(|(_, observation)| observation.incomplete)
}

struct CachedProduction {
    stamp: String,
    summary: String,
}

// FTS trigrams cannot answer one- and two-character searches. Keep the
// validated, folded text densely packed by production, with the real SQLite
// row IDs for page ordering. A write replaces only the changed segments.
struct LiteralIndex {
    text: String,
    ends: Vec<(usize, i64)>,
    projection: [u8; 32],
}

impl LiteralIndex {
    fn build(mut rows: Vec<(i64, &DiskRow)>) -> Self {
        // Match the (folder,id) index order without changing insertion or
        // search page order. Only the digest adds to the retained segment.
        rows.sort_unstable_by(|a, b| a.1.id.cmp(&b.1.id));
        let mut text = String::with_capacity(rows.iter().map(|(_, f)| f.search.len()).sum());
        let mut ends = Vec::with_capacity(rows.len());
        let mut hash = Sha256::new();
        for (rowid, file) in rows {
            hash_row(&mut hash, rowid, &file.id, &file.data, &file.search);
            text.push_str(&file.search);
            ends.push((text.len(), rowid));
        }
        Self {
            text,
            ends,
            projection: hash.finalize().into(),
        }
    }

    fn verified(&self, db: &Connection, folder: &str) -> Result<bool> {
        let mut stmt = db.prepare_cached(
            "SELECT rowid, id, data, search FROM files WHERE folder=? ORDER BY id",
        )?;
        let mut rows = stmt.query([folder])?;
        let mut hash = Sha256::new();
        while let Some(row) = rows.next()? {
            hash_row(
                &mut hash,
                row.get(0)?,
                row.get_ref(1)?.as_str()?,
                row.get_ref(2)?.as_str()?,
                row.get_ref(3)?.as_str()?,
            );
        }
        let projection: [u8; 32] = hash.finalize().into();
        Ok(self.projection == projection)
    }

    fn matches(&self, term: &str, hits: &mut Vec<i64>) {
        let mut start = 0;
        for &(end, id) in &self.ends {
            if self.text[start..end].contains(term) {
                hits.push(id);
            }
            start = end;
        }
    }
}

fn hash_row(hash: &mut Sha256, rowid: i64, id: &str, data: &str, search: &str) {
    hash.update(rowid.to_le_bytes());
    for field in [id, data, search] {
        hash.update(field.len().to_le_bytes());
        hash.update(field.as_bytes());
    }
}

struct DiskRow {
    id: String,
    data: String,
    search: String,
}

fn disk_rows(project: &Value) -> Result<Vec<DiskRow>> {
    index_files(project)
        .map(|file| {
            Ok(DiskRow {
                id: s(&file.data["id"]).to_owned(),
                data: serde_json::to_string(&file.data)?,
                search: file.search,
            })
        })
        .collect()
}

struct Change {
    project: Value,
    stamp: String,
    observation: Observation,
}

struct Source {
    connection: Connection,
    indexed: bool,
    data_version: i64,
    verify_rows: bool,
}

fn data_version(db: &Connection) -> Result<i64> {
    Ok(db.query_row("PRAGMA data_version", [], |row| row.get(0))?)
}

fn verify_version(db: &Connection, expected: i64) -> Result<()> {
    check!(
        data_version(db)? == expected,
        "Library index changed during verification"
    );
    Ok(())
}

impl Source {
    fn open(path: &Path) -> Result<Self> {
        let connection = Connection::open_with_flags(
            path,
            (OpenFlags::default() - OpenFlags::SQLITE_OPEN_URI) | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        connection.busy_timeout(Duration::from_secs(1))?;
        connection.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON")?;
        // data_version compares commits by other connections. Keep this
        // connection through verification, our own commit and publication.
        let data_version = data_version(&connection)?;
        let version: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        check!(
            version == 0 || version == INDEX_VERSION,
            "Unknown library index version"
        );
        if version == 0 {
            connection.execute_batch(&format!(
                "BEGIN;
                 CREATE TABLE productions(folder TEXT PRIMARY KEY, stamp TEXT NOT NULL, summary TEXT NOT NULL);
                 CREATE TABLE files(folder TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
                   search TEXT NOT NULL, UNIQUE(folder,id));
                 PRAGMA user_version={INDEX_VERSION}; COMMIT"
            ))?;
            if let Err(err) = connection
                .execute_batch("CREATE VIRTUAL TABLE terms USING fts5(search, tokenize='trigram')")
            {
                let message = err.to_string();
                if !message.contains("no such module") && !message.contains("no such tokenizer") {
                    return Err(err.into());
                }
            }
        }
        let indexed = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='terms')",
            [],
            |row| row.get(0),
        )?;
        Ok(Self {
            connection,
            indexed,
            data_version,
            verify_rows: false,
        })
    }

    fn verified_stamp(&self, root: &Path) -> Result<Option<String>> {
        // Sample before the last version check, including on a refresh that
        // made no writes. Never bless a later writer's stamp with our row IDs.
        let stamp = database_stamp(root)?;
        verify_version(&self.connection, self.data_version)?;
        Ok(stamp)
    }

    fn begin_search(&self) -> Result<()> {
        // The PRAGMA takes the read snapshot used by the subsequent page,
        // including if another connection appends to the WAL in between.
        self.connection.execute_batch("BEGIN")?;
        verify_version(&self.connection, self.data_version)
    }

    fn cached(&self) -> Result<HashMap<String, CachedProduction>> {
        let mut stmt = self
            .connection
            .prepare("SELECT folder, stamp, summary FROM productions")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                CachedProduction {
                    stamp: row.get(1)?,
                    summary: row.get(2)?,
                },
            ))
        })?;
        let mut cached = rows.collect::<rusqlite::Result<HashMap<_, _>>>()?;
        if self.verify_rows {
            let mut stray = self.connection.prepare(
                "SELECT DISTINCT folder FROM files WHERE folder NOT IN (SELECT folder FROM productions)"
            )?;
            for name in stray.query_map([], |row| row.get::<_, String>(0))? {
                cached.insert(
                    name?,
                    CachedProduction {
                        stamp: String::new(),
                        summary: String::new(),
                    },
                );
            }
        }
        Ok(cached)
    }

    fn update<'a>(
        &mut self,
        changes: &[Change],
        removed: impl Iterator<Item = &'a String>,
    ) -> Result<HashMap<String, LiteralIndex>> {
        let mut literal = HashMap::new();
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        // Store writers share the workspace lock. A direct SQLite writer
        // can still commit while we check the files, before BEGIN IMMEDIATE.
        // Leave the previous stamp in place for a fresh verification on retry.
        verify_version(&tx, self.data_version)?;
        {
            // A second process may just have verified the same projection.
            // Avoid making each reader invalidate the other's database stamp.
            let mut save = tx.prepare(
                "INSERT INTO productions VALUES (?,?,?) ON CONFLICT(folder) DO UPDATE
                 SET stamp=excluded.stamp, summary=excluded.summary
                 WHERE stamp<>excluded.stamp OR summary<>excluded.summary",
            )?;
            if self.verify_rows && self.indexed {
                // Never let an orphan FTS row shadow a newly allocated rowid.
                // Only repair differences, preserving the original page order.
                tx.execute_batch(
                    "DELETE FROM terms WHERE rowid IN (
                         SELECT t.rowid FROM terms t LEFT JOIN files f ON f.rowid=t.rowid
                         WHERE f.rowid IS NULL OR t.search IS NOT f.search
                     );
                     INSERT INTO terms(rowid, search)
                         SELECT rowid, search FROM files WHERE rowid NOT IN (SELECT rowid FROM terms)"
                )?;
            }
            let mut existing =
                tx.prepare("SELECT rowid, id, data, search FROM files WHERE folder=?")?;
            let mut add_file =
                tx.prepare("INSERT INTO files(folder,id,data,search) VALUES(?,?,?,?)")?;
            let mut drop_file = tx.prepare("DELETE FROM files WHERE rowid=?")?;
            let mut forget = tx.prepare("DELETE FROM productions WHERE folder=?")?;
            let mut add_term = self
                .indexed
                .then(|| tx.prepare("INSERT INTO terms(rowid, search) VALUES(?,?)"))
                .transpose()?;
            let mut drop_term = self
                .indexed
                .then(|| tx.prepare("DELETE FROM terms WHERE rowid=?"))
                .transpose()?;
            let mut delete_row = |rowid| -> rusqlite::Result<()> {
                if let Some(drop_term) = &mut drop_term {
                    drop_term.execute([rowid])?;
                }
                drop_file.execute([rowid])?;
                Ok(())
            };
            for folder in removed {
                let ids = existing
                    .query_map([folder], |row| row.get::<_, i64>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for id in ids {
                    delete_row(id)?;
                }
                forget.execute([folder])?;
            }
            for change in changes {
                let folder = s(&change.project["folder"]);
                save.execute(params![folder, change.stamp, change.observation.summary])?;
                let mut previous: HashMap<String, (i64, String, String)> = existing
                    .query_map([folder], |row| {
                        Ok((row.get(1)?, (row.get(0)?, row.get(2)?, row.get(3)?)))
                    })?
                    .collect::<rusqlite::Result<_>>()?;
                let fresh;
                let rows = if let Some(pending) = &change.observation.pending {
                    pending
                } else {
                    fresh = disk_rows(&change.project)?;
                    &fresh
                };
                let mut segment = Vec::with_capacity(rows.len());
                for file in rows {
                    if let Some((rowid, old_data, old_search)) = previous.remove(&file.id) {
                        if old_data == file.data && old_search == file.search {
                            segment.push((rowid, file));
                            continue;
                        }
                        delete_row(rowid)?;
                    }
                    add_file.execute(params![folder, file.id, file.data, file.search])?;
                    let rowid = tx.last_insert_rowid();
                    segment.push((rowid, file));
                    if let Some(add_term) = &mut add_term {
                        add_term.execute(params![rowid, file.search])?;
                    }
                }
                literal.insert(folder.to_owned(), LiteralIndex::build(segment));
                for (rowid, _, _) in previous.into_values() {
                    delete_row(rowid)?;
                }
            }
        }
        tx.commit()?;
        Ok(literal)
    }

    fn search(
        &self,
        query: &Search<'_>,
        projects: &[Value],
        by_folder: &HashMap<String, usize>,
    ) -> Result<Value> {
        if query.term.is_empty() {
            return Ok(json!({"total": 0, "items": []}));
        }
        let categories = search_categories(query.scope);
        let mut excluded = Vec::new();
        if categories.is_some() || projects.iter().any(|p| yes(&p["retired"])) {
            let hidden = retired_ids(projects);
            excluded.extend(
                projects
                    .iter()
                    .filter(|project| !query.includes(project, &hidden))
                    .map(|project| s(&project["folder"])),
            );
        }
        let exclusion = serde_json::to_string(&excluded)?;
        let indexed = self.indexed && query.term.chars().nth(2).is_some();
        let term = if indexed {
            format!("\"{}\"", query.term.replace('"', "\"\""))
        } else {
            query.term.clone()
        };
        let mut bind: Vec<&dyn rusqlite::ToSql> = vec![&term];
        let limit = SEARCH_LIMIT as i64;
        let categories = categories.as_ref().map(serde_json::to_string).transpose()?;
        let sql = if indexed && excluded.is_empty() && categories.is_none() {
            // FTS can count directly from its postings and seek backwards
            // for the page. A join/window over all hits copies huge result
            // sets just to return thirty records.
            "SELECT f.folder, f.data, (SELECT count(*) FROM terms WHERE terms MATCH ?1)
             FROM terms JOIN files f ON f.rowid=terms.rowid
             WHERE terms MATCH ?1 ORDER BY terms.rowid DESC LIMIT ?2"
                .to_owned()
        } else {
            let source = if indexed {
                "terms JOIN files f ON f.rowid=terms.rowid WHERE terms MATCH ?"
            } else {
                "files f WHERE instr(f.search,?)"
            };
            let mut sql =
                format!("WITH matches AS MATERIALIZED (SELECT f.rowid AS id FROM {source}");
            if !excluded.is_empty() {
                sql.push_str(" AND f.folder NOT IN (SELECT value FROM json_each(?))");
                bind.push(&exclusion);
            }
            if let Some(categories) = &categories {
                sql.push_str(
                    " AND json_extract(f.data, '$.category') IN (SELECT value FROM json_each(?))",
                );
                bind.push(categories);
            }
            sql.push_str(
                ") SELECT f.folder, f.data, (SELECT count(*) FROM matches)
                 FROM (SELECT id FROM matches ORDER BY id DESC LIMIT ?) page
                 JOIN files f ON f.rowid = page.id ORDER BY page.id DESC",
            );
            sql
        };
        bind.push(&limit);
        self.page(&sql, &bind, projects, by_folder)
    }

    fn page(
        &self,
        sql: &str,
        bind: &[&dyn rusqlite::ToSql],
        projects: &[Value],
        by_folder: &HashMap<String, usize>,
    ) -> Result<Value> {
        let mut statement = self.connection.prepare(sql)?;
        let mut matches = statement.query(bind)?;
        let mut items = Vec::new();
        let mut total: i64 = 0;
        while let Some(row) = matches.next()? {
            let folder: String = row.get(0)?;
            let raw: String = row.get(1)?;
            let file: Value = serde_json::from_str(&raw)?;
            let index = by_folder
                .get(&folder)
                .ok_or_else(|| error(400, "Invalid search entry"))?;
            check!(
                matches!(s(&file["view"]), "assets" | "review" | "release")
                    && valid_id(&file["targetId"]),
                "Invalid search entry"
            );
            total = row.get(2)?;
            items.push(search_item(file, &projects[*index]));
        }
        Ok(json!({"total": total, "items": items}))
    }
}

fn search_item(mut file: Value, project: &Value) -> Value {
    remove(&mut file, "category");
    file["projectId"] = project["id"].clone();
    file["projectName"] = project["name"].clone();
    file
}

fn load(root: &Path, entry: &Entry) -> Result<Value> {
    into_public(root, read_manifest(entry)?)
}

fn load_observed(
    root: &Path,
    entry: &mut Entry,
    monitor: &mut watch::Monitor,
    loaded: Option<Value>,
) -> Result<(Value, Observation)> {
    let mut observation = Observation::new(&entry.folder);
    observation.watches = monitor.begin();
    let base = root.join(&entry.folder);
    observation.observe_directory(&base);
    let mut children = HashSet::new();
    let mut project = match loaded {
        Some(project) => project,
        None => read_manifest(entry)?,
    };
    let revision = n(&project["revision"]);
    reconcile_observed(root, &mut project, |path| {
        if path != base {
            if path.parent() == Some(&base) {
                children.insert(path.to_owned());
            }
            observation.observe_directory(path);
        }
    })?;
    if n(&project["revision"]) != revision {
        entry.stamp = fingerprint(&stat(&entry.location)?);
        observation.verify_root(&base, &project, children)?;
    }
    observation.capture_files(&base, &project);
    observation.stamp = entry.stamp.clone();
    observation.snapshot = crate::changes::Projection::project(&project);
    Ok((project, observation))
}

fn sort_recent(projects: &mut [Value]) {
    projects.sort_by(|a, b| s(&b["updatedAt"]).cmp(s(&a["updatedAt"])));
}

fn compact(mut summary: Value, full: Option<Value>) -> Value {
    if let Some(mut full) = full {
        full["stats"] = remove(&mut summary, "stats").unwrap_or_default();
        full
    } else {
        summary["files"] = json!([]);
        summary
    }
}

impl LibraryIndex {
    pub(super) fn page_observations<'a>(
        &'a mut self,
        root: &Path,
        style: &Value,
        warnings: &mut Vec<String>,
    ) -> Result<impl Iterator<Item = &'a crate::changes::Projection> + use<'a>> {
        self.refresh(root, style, warnings, None)?;
        Ok(self.observed.values().map(|o| &o.snapshot))
    }

    // Output accounting runs before Home. Keep only release-related
    // records on that path, and prime the index from the same authoritative
    // walk. A full listing still returns every file and never opens SQLite.
    fn list(
        &mut self,
        root: &Path,
        warnings: &mut Vec<String>,
        outputs: bool,
    ) -> Result<Vec<Value>> {
        let prime = self.database.is_none() && self.observed.is_empty();
        let mut projects = Vec::new();
        manifest::visit_projects(root, warnings, None, |mut entry, mut project, warnings| {
            let loaded = if prime {
                load_observed(root, &mut entry, &mut self.monitor, Some(project))
                    .map(|(p, observation)| (p, Some(observation)))
            } else {
                reconcile(root, &mut project).map(|_| (project, None))
            };
            let (project, observation) = match loaded {
                Ok(data) => data,
                Err(err) => {
                    warnings.push(format!("{} · {err}", entry.folder));
                    return Ok(());
                }
            };
            let mut project = into_public(root, project)?;
            if let Some(mut observation) = observation
                && !project["proposal"].is_object()
            {
                let summary = summarize_library_project(&project);
                observation.snapshot.public(&project, &summary);
                observation.summary = serde_json::to_string(&summary)?;
                observation.pending = Some(disk_rows(&project)?);
                self.observed.insert(entry.folder, observation);
            }
            if outputs {
                // Short classification also uses linked drafts. Keep all
                // package members, including retired and missing releases.
                let files = rows_mut(&mut project["files"]);
                files.retain(|f| {
                    matches!(s(&f["kind"]), "draft" | "release") || yes(&f["consumed"])
                });
                files.shrink_to_fit();
            }
            projects.push(project);
            Ok(())
        })?;
        Ok(projects)
    }

    fn open(&mut self, root: &Path) -> Result<Source> {
        let path = root.join(".storybench/index.sqlite");
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let sidecar = path.with_file_name(format!("index.sqlite{suffix}"));
            check!(
                lstat(&sidecar)?.is_none_or(|info| info.is_file() && links(&info) == 1),
                "Unsafe library index file"
            );
        }
        let source = match Source::open(&path) {
            Ok(source) => source,
            Err(err)
                if err
                    .downcast_ref::<rusqlite::Error>()
                    .and_then(|err| err.sqlite_error_code())
                    .is_some_and(|code| {
                        matches!(code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
                    }) =>
            {
                fs::rename(
                    &path,
                    path.with_file_name(format!("index.sqlite.damaged-{}", uuid())),
                )?;
                self.checked = None;
                Source::open(&path)?
            }
            Err(err) => return Err(err),
        };
        let info = stat(&path)?;
        let id = (identity(&info), info.created().ok());
        if self.checked != Some(id) {
            let checked: String = source
                .connection
                .query_row("PRAGMA quick_check", [], |row| row.get(0))?;
            check!(checked == "ok", "Corrupt library index");
            self.checked = Some(id);
        }
        Ok(source)
    }

    fn refresh(
        &mut self,
        root: &Path,
        style: &Value,
        warnings: &mut Vec<String>,
        search: Option<&mut Source>,
    ) -> Result<()> {
        let changed = self.monitor.changes();
        // Keep a subscription to the root through the whole refresh.
        // On errors it drops, forcing a fresh inventory on the next read.
        let mut inventory_watch = self.inventory.take().filter(|w| !changed(w).files);
        let style: Arc<str> = serde_json::to_string(style)?.into();
        let mut dirty = false;
        let now = Instant::now();
        let mut due = Vec::new();
        for (folder, observation) in &mut self.observed {
            let events = changed(&observation.watches);
            let expired = observation.valid_until <= now;
            observation.incomplete |= events.files || !observation.current(&style, usize::MAX);
            // Windows can report the manifest under its short alias. Any
            // dirty subtree must have a current stamp before we reopen it.
            if (events.manifest || observation.incomplete || expired)
                && inventory_watch.is_some()
                && !stat(&root.join(folder).join(MANIFEST))
                    .is_ok_and(|info| info.is_file() && fingerprint(&info) == observation.stamp)
            {
                inventory_watch = None;
            }
            dirty |= observation.incomplete;
            if expired && !observation.incomplete {
                due.push((folder.as_str(), observation));
            }
        }
        dirty |= verify_expired(&mut due, now);
        let current = database_stamp(root)?;
        let external = self.database.is_none() || self.database != current;
        if !dirty && !external && inventory_watch.is_some() {
            self.inventory = inventory_watch;
            return Ok(());
        }

        // A root subscription is useful only when all visible folders also
        // have a watch for their manifest. Otherwise enumerate on every read
        // to discover manifests added to previously empty directories.
        let (entries, root_watch, mut can_reuse) = if let Some(watch) = inventory_watch {
            // Only asset events or periodic verification. The existing
            // subscriptions cover the complete inventory. Any reopened
            // manifest is still verified against its handle fingerprint.
            let mut entries: Vec<_> = self
                .observed
                .iter()
                .map(|(folder, old)| Entry {
                    folder: folder.clone(),
                    location: root.join(folder).join(MANIFEST),
                    stamp: old.stamp.clone(),
                })
                .collect();
            entries.sort_unstable_by(|a, b| a.folder.cmp(&b.folder));
            (entries, watch, true)
        } else {
            let mut watch = self.monitor.begin();
            #[cfg(windows)]
            let watching = watch.add_inventory(root);
            #[cfg(not(windows))]
            let watching = cfg!(target_os = "linux") && watch.add(root);
            let (entries, complete) = inventory(root, warnings)?;
            (entries, watch, watching && complete)
        };
        let mut refresh = external || dirty || entries.len() != self.projects.len();
        for entry in &entries {
            can_reuse &= entry.stamp.ends_with("/1");
            if let Some(old) = self.observed.get_mut(&entry.folder) {
                old.incomplete |= old.stamp != entry.stamp;
                refresh |= old.incomplete;
            } else {
                refresh = true;
            }
        }
        if !refresh {
            if can_reuse && self.observed.values().all(|o| o.directories.is_empty()) {
                self.inventory = Some(root_watch);
            }
            return Ok(());
        }

        // A changed database (including another UI/MCP instance) cannot be
        // trusted based on a matching productions row alone. Verify the file
        // projection too. Otherwise the in-memory observations describe the
        // last successful transaction, including all untouched productions.
        let mut opened;
        let (source, external) = if let Some(source) = search {
            (source, external)
        } else {
            // Catalog polls defer opening SQLite until a refresh is needed.
            // Cover commits between the first fingerprint and data_version.
            opened = self.open(root)?;
            let external = external || self.database != database_stamp(root)?;
            (&mut opened, external)
        };
        source.verify_rows = external;
        let mut cached = source.cached()?;
        let mut changes = Vec::new();
        let mut ids = HashSet::new();
        let mut folders = Vec::new();
        let mut new_rows = HashMap::new();
        for mut entry in entries {
            let folder = &entry.folder;
            let old = cached.get(folder);
            let hit = self.by_folder.contains_key(folder)
                && self.observed.get(folder).is_some_and(|item| {
                    !item.incomplete
                        && old.is_some_and(|old| {
                            old.stamp == entry.stamp && old.summary == item.summary
                        })
                })
                && (!external
                    || match self.literal.get(folder) {
                        Some(segment) => segment.verified(&source.connection, folder)?,
                        None => false,
                    });
            let id = if hit {
                let index = self.by_folder[folder];
                s(&self.projects[index]["id"]).to_owned()
            } else {
                // Drop only the invalidated subscription. Unrelated watches
                // remain live even when SQLite is locked or a read fails.
                let prepared = self
                    .observed
                    .remove(folder)
                    .filter(|o| !o.incomplete && o.pending.is_some());
                let (summary, observation) = if let Some(observation) = prepared {
                    (serde_json::from_str(&observation.summary)?, observation)
                } else {
                    let (project, mut observation) =
                        match load_observed(root, &mut entry, &mut self.monitor, None)
                            .and_then(|(p, observation)| Ok((into_public(root, p)?, observation)))
                        {
                            Ok(value) => value,
                            Err(err) => {
                                warnings.push(format!("{} · {err}", entry.folder));
                                continue;
                            }
                        };
                    let summary = summarize_library_project(&project);
                    observation.snapshot.public(&project, &summary);
                    observation.summary = serde_json::to_string(&summary)?;
                    if project["proposal"].is_object() {
                        observation.style = Some(style.clone());
                        observation.fixed_proposal = yes(&project["fixedMode"]);
                    }
                    if external
                        || old.is_none_or(|old| {
                            old.stamp != entry.stamp || old.summary != observation.summary
                        })
                    {
                        observation.pending = Some(disk_rows(&project)?);
                    }
                    (summary, observation)
                };
                let id = s(&summary["id"]).to_owned();
                if observation.pending.is_some() {
                    changes.push(Change {
                        project: summary,
                        stamp: entry.stamp,
                        observation,
                    });
                } else {
                    new_rows.insert(entry.folder.clone(), compact(summary, None));
                    self.observed.insert(entry.folder.clone(), observation);
                }
                id
            };
            check!(
                ids.insert(id),
                format!(
                    "Duplicate project ID in {}. Move one copy outside this workspace.",
                    entry.folder
                )
            );
            cached.remove(&entry.folder);
            folders.push(entry.folder);
        }
        let replacements = if external || !changes.is_empty() || !cached.is_empty() {
            source.update(&changes, cached.keys())?
        } else {
            HashMap::new()
        };
        let database = source.verified_stamp(root)?;
        self.literal.extend(replacements);
        for mut change in changes {
            change.observation.pending = None;
            let folder = s(&change.project["folder"]).to_owned();
            new_rows.insert(folder.clone(), compact(change.project, None));
            self.observed.insert(folder, change.observation);
        }
        let mut projects = Vec::with_capacity(folders.len());
        for folder in folders {
            let summary = new_rows
                .remove(&folder)
                .unwrap_or_else(|| self.projects[self.by_folder[&folder]].take());
            projects.push(summary);
        }
        sort_recent(&mut projects);
        self.by_folder = projects
            .iter()
            .enumerate()
            .map(|(i, p)| (s(&p["folder"]).to_owned(), i))
            .collect();
        self.observed
            .retain(|folder, _| self.by_folder.contains_key(folder));
        self.literal
            .retain(|folder, _| self.by_folder.contains_key(folder));
        self.changes = projects.iter().map(change_row).collect();
        self.projects = projects;
        self.database = database;
        if can_reuse
            && warnings.is_empty()
            && self.observed.values().all(|o| o.directories.is_empty())
        {
            self.inventory = Some(root_watch);
        }
        Ok(())
    }

    fn read(
        &mut self,
        root: &Path,
        selected: &str,
        query: Option<&Search<'_>>,
        style: &Value,
        warnings: &mut Vec<String>,
        changes_only: bool,
    ) -> Result<Value> {
        // Searches need SQLite even on a cache hit. Take the baseline before
        // the first fingerprint, then pin the verified snapshot for paging.
        let mut source = query.map(|_| self.open(root)).transpose()?;
        self.refresh(root, style, warnings, source.as_mut())?;
        if let (Some(query), Some(source)) = (query, source) {
            source.begin_search()?;
            if query.scope.is_empty()
                && !query.term.is_empty()
                && query.term.chars().nth(2).is_none()
            {
                let hidden = retired_ids(&self.projects);
                let mut hits = Vec::new();
                for project in &self.projects {
                    if !hidden.contains(s(&project["id"])) {
                        let Some(segment) = self.literal.get(s(&project["folder"])) else {
                            return source.search(query, &self.projects, &self.by_folder);
                        };
                        segment.matches(&query.term, &mut hits);
                    }
                }
                let total = hits.len() as i64;
                if hits.len() > SEARCH_LIMIT {
                    hits.select_nth_unstable_by(SEARCH_LIMIT, |a, b| b.cmp(a));
                    hits.truncate(SEARCH_LIMIT);
                }
                return source.page(
                    "SELECT folder,data,? FROM files WHERE rowid IN (SELECT value FROM json_each(?))
                     ORDER BY rowid DESC",
                    &[&total, &serde_json::to_string(&hits)?],
                    &self.projects, &self.by_folder,
                );
            }
            return source.search(query, &self.projects, &self.by_folder);
        }
        if changes_only {
            return Ok(self.changes.clone());
        }
        let mut projects = self.projects.clone();
        if !selected.is_empty()
            && let Some(project) = projects.iter_mut().find(|p| p["id"] == selected)
        {
            let full = self.load(root, project)?;
            *project = compact(project.take(), Some(full));
        }
        Ok(Value::Array(projects))
    }

    fn load(&self, root: &Path, row: &Value) -> Result<Value> {
        let folder = s(&row["folder"]);
        let entry = Entry {
            folder: folder.to_owned(),
            location: checked_path(root, folder)?.join(MANIFEST),
            stamp: self.observed[folder].stamp.clone(),
        };
        load(root, &entry)
    }
}

fn change_row(project: &Value) -> Value {
    json!({"id":project["id"], "revision":project["revision"], "stale":yes(&project["proposal"]["stale"])})
}

fn database_stamp(root: &Path) -> Result<Option<String>> {
    let path = root.join(".storybench/index.sqlite");
    let mut stamp = String::new();
    for suffix in ["", "-journal", "-wal", "-shm"] {
        let sidecar = path.with_file_name(format!("index.sqlite{suffix}"));
        let Some(info) = lstat(&sidecar)? else {
            continue;
        };
        check!(
            info.is_file() && links(&info) == 1,
            "Unsafe library index file"
        );
        // Opening an idle WAL database can recreate an empty log on every
        // search. It has no frames. Nonempty logs still carry peer commits.
        if suffix != "-shm" && !(suffix == "-wal" && info.len() == 0) {
            stamp.push_str(suffix);
            stamp.push_str(&fingerprint(&info));
        }
    }
    Ok((!stamp.is_empty()).then_some(stamp))
}

struct Search<'a> {
    term: String,
    scope: &'a str,
    status: Vec<&'a str>,
}

impl Search<'_> {
    fn includes(&self, project: &Value, hidden: &HashSet<String>) -> bool {
        !hidden.contains(s(&project["id"])) && matches_scope(project, self.scope, &self.status)
    }

    fn scan(&self, projects: &[Value]) -> Value {
        let mut items = Vec::new();
        let mut total = 0;
        if !self.term.is_empty() {
            let hidden = retired_ids(projects);
            let categories = search_categories(self.scope);
            for project in projects
                .iter()
                .filter(|project| self.includes(project, &hidden))
            {
                for file in index_files(project) {
                    if file.search.contains(&self.term)
                        && categories.as_ref().is_none_or(|categories| {
                            categories.contains(&s(&file.data["category"]))
                        })
                    {
                        total += 1;
                        if items.len() < SEARCH_LIMIT {
                            items.push(search_item(file.data, project));
                        }
                    }
                }
            }
        }
        json!({"items": items, "total": total})
    }
}

#[derive(PartialEq)]
enum CatalogMode {
    Browse,
    Snapshot,
    Changes,
}

fn available_public(
    root: &Path,
    warnings: &mut Vec<String>,
    selected: Option<&str>,
    mut capture: Option<&mut changes::Capture>,
) -> Result<Vec<Value>> {
    available(root, warnings)?
        .into_iter()
        .map(|project| {
            let Some(selected) = selected else {
                return into_public(root, project);
            };
            let snapshot = capture
                .as_ref()
                .map(|_| changes::Projection::project(&project));
            let public = into_public(root, project)?;
            let summary = summarize_library_project(&public);
            if let (Some(capture), Some(mut snapshot)) = (capture.as_deref_mut(), snapshot) {
                snapshot.public(&public, &summary);
                capture.add(root, snapshot);
            }
            let full = (public["id"] == selected).then_some(public);
            Ok(compact(summary, full))
        })
        .collect()
}

fn enrich_catalog(
    root: &Path,
    settings: &Value,
    projects: &mut [Value],
    selected: &str,
    index: Option<&LibraryIndex>,
) -> Result<()> {
    let selected_row = projects.iter().position(|row| row["id"] == selected);
    let mut specimens = rows(&settings["proposal"]["specimens"]).to_vec();
    if let Some(i) = selected_row {
        specimens.extend_from_slice(rows(&projects[i]["proposal"]["specimens"]));
        let production_id = s(&projects[i]["productionId"]);
        if !production_id.is_empty() {
            let parent = projects.iter().position(|row| row["id"] == production_id);
            if let Some(parent) = parent.map(|i| &mut projects[i])
                && yes(&parent["projectOnly"])
                && rows(&parent["outputIds"]).iter().any(|id| id == selected)
            {
                let full = match index {
                    Some(index) => index.load(root, parent)?,
                    None => into_public(root, project_for(root, s(&parent["id"]), false)?)?,
                };
                merge(parent, &full);
            }
        }
    }
    if specimens.is_empty() {
        return Ok(());
    }
    for row in projects.iter_mut().filter(|row| !row["beats"].is_array()) {
        let files: HashSet<_> = specimens
            .iter()
            .filter(|item| item["projectId"] == row["id"])
            .map(|item| s(&item["fileId"]))
            .collect();
        if files.is_empty() {
            continue;
        }
        let project = project_for(root, s(&row["id"]), false)?;
        row["files"] = Value::Array(
            rows(&project["files"])
                .iter()
                .filter(|file| files.contains(s(&file["id"])))
                .map(public_file)
                .collect(),
        );
    }
    Ok(())
}

impl Store {
    pub fn list(&self) -> Result<Value> {
        self.listing(false)
    }

    /// Same reconciliation and grouping as list(), retaining just the files
    /// used by the output ledger and release_deliverables().
    pub fn output_catalog(&self) -> Result<Value> {
        self.listing(true)
    }

    fn listing(&self, outputs: bool) -> Result<Value> {
        self.run(|root| {
            let mut warnings = Vec::new();
            let mut projects = self.state.lock().index.list(root, &mut warnings, outputs)?;
            group_outputs(&mut projects, &mut warnings);
            sort_recent(&mut projects);
            let mut settings = public_config(root, config(root)?)?;
            settings["projects"] = Value::Array(projects);
            settings["warnings"] = json!(warnings);
            Ok(settings)
        })
    }

    pub fn catalog(&self, selected: &str) -> Result<Value> {
        self.read_catalog(selected, None, CatalogMode::Browse)
    }

    pub fn catalog_with_cursor(&self, selected: &str) -> Result<Value> {
        self.read_catalog(selected, None, CatalogMode::Snapshot)
    }

    pub fn search(&self, query: &str, scope: &str, status: &str) -> Result<Value> {
        check!(
            query.encode_utf16().count() <= 512 && !query.contains('\0'),
            "Enter a shorter search"
        );
        check!(
            matches!(scope, "" | "productions" | "videos" | "shorts" | "decks"),
            "Unknown search scope"
        );
        let status: Vec<_> = if status.is_empty() {
            Vec::new()
        } else {
            status.split(',').collect()
        };
        check!(
            status.iter().all(|stage| STAGES.contains(stage)),
            "Unknown search status"
        );
        let term = js_trim(query).to_lowercase();
        self.read_catalog(
            "",
            Some(&Search {
                term,
                scope,
                status,
            }),
            CatalogMode::Browse,
        )
    }

    pub fn changes(&self) -> Result<Value> {
        let mut data = self.read_catalog("", None, CatalogMode::Changes)?;
        let mut result = pick(&data, &["style", "policy"]);
        result["projects"] = data["projects"].take();
        result["referenceVersions"] = rows(&data["references"])
            .iter()
            .map(|r| r["version"].clone())
            .collect();
        if let Some(id) = data["proposal"].get("id") {
            result["proposalId"] = id.clone();
        }
        result["stale"] = yes(&data["proposal"]["stale"]).into();
        Ok(result)
    }

    fn read_catalog(
        &self,
        selected: &str,
        query: Option<&Search<'_>>,
        mode: CatalogMode,
    ) -> Result<Value> {
        self.run(|root| {
            let changes_only = mode == CatalogMode::Changes;
            let mut capture = (mode == CatalogMode::Snapshot).then(changes::Capture::default);
            let mut warnings = Vec::new();
            let mut settings = public_config(root, config(root)?)?;
            let mut state = self.state.lock();
            let State { index, journal, .. } = &mut *state;
            let indexed = index.read(
                root,
                selected,
                query,
                &settings["style"],
                &mut warnings,
                changes_only,
            );
            let index = indexed.is_ok().then_some(&*index);
            let mut projects = match indexed {
                Ok(result) if query.is_some() => return Ok(result),
                Ok(Value::Array(projects)) => projects,
                Ok(_) => unreachable!("catalog index returns a project array"),
                Err(err) if err.to_string().starts_with("Duplicate project ID") => return Err(err),
                Err(err) => {
                    warnings.clear();
                    warnings.push(format!("Library index unavailable · {err}"));
                    let mut projects = available_public(
                        root,
                        &mut warnings,
                        query.is_none().then_some(selected),
                        capture.as_mut(),
                    )?;
                    if let Some(query) = query {
                        return Ok(query.scan(&projects));
                    }
                    sort_recent(&mut projects);
                    if changes_only {
                        projects = projects.iter().map(change_row).collect();
                    }
                    projects
                }
            };
            if let Some(mut capture) = capture {
                // Capture the exact observations used to render this catalog
                // while the same cross-process lock still covers settings.
                if let Some(index) = index {
                    for observed in index.observed.values() {
                        capture.add(root, observed.snapshot.clone());
                    }
                }
                let mut baseline =
                    capture.publish(root, &mut settings, &mut warnings, journal, None)?;
                settings["cursor"] = baseline["cursor"].take();
            }
            if !changes_only {
                enrich_catalog(root, &settings, &mut projects, selected, index)?;
                group_outputs(&mut projects, &mut warnings);
            }
            settings["projects"] = Value::Array(projects);
            settings["warnings"] = json!(warnings);
            Ok(settings)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The walker visits each child after enumerating its parent. Run a real
    // filesystem or SQLite write synchronously at that boundary, on this
    // test's thread only, without sleeps or a race against the scheduler.
    type Visit = Box<dyn FnMut(&Path, &mut watch::Watches)>;
    thread_local! {
        static VISIT: std::cell::RefCell<Option<Visit>> = const { std::cell::RefCell::new(None) };
    }

    pub(super) fn visit(path: &Path, watches: &mut watch::Watches) {
        VISIT.with_borrow_mut(|visit| {
            if let Some(visit) = visit {
                visit(path, watches);
            }
        });
    }

    #[test]
    fn verification_uses_the_full_reconciled_fingerprint() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let file = temp.path().join("Asset");
        fs::write(&file, "first")?;
        for path in [temp.path(), &file] {
            let info = stat(path)?;
            let stamp = fingerprint(&info);
            assert_eq!(Stamp::parse(&stamp), Some(Stamp::from_info(&info)));
            assert!(Stamp::parse(&format!("{stamp}/0")).is_none());
        }
        Ok(())
    }

    #[test]
    fn catching_up_checks_every_expired_folder_before_returning() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let asset = temp.path().join("Asset");
        fs::write(&asset, "first")?;
        let stamp = Stamp::from_info(&stat(&asset)?);
        let mut observations = Vec::new();
        let now = Instant::now();
        for i in 0..8 {
            let mut observed = Observation::new("Album");
            observed.valid_until = now;
            observed.verification.files = vec![(asset.clone(), stamp); 512];
            if i == 2 || i == 6 {
                observed.verification.files[511].1.size += 1;
            }
            observations.push(observed);
        }
        let mut due = observations
            .iter_mut()
            .map(|o| ("Album", o))
            .collect::<Vec<_>>();
        assert!(verify_expired(&mut due, now));
        for (i, observed) in observations.iter().enumerate() {
            assert_eq!(observed.incomplete, i == 2 || i == 6);
            assert_eq!(observed.valid_until > now, !observed.incomplete);
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn expiry_checks_watched_paths_and_repairs_only_a_missed_edit() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let first = store.create(&json!({"name":"Atlas"}), "user")?;
        let other = store.create(&json!({"name":"Elsewhere"}), "user")?;
        let base = store.project_folder(s(&first["id"]))?;
        let asset = base.join("Assets/One.txt");
        fs::write(&asset, "first")?;
        let original = store.catalog_with_cursor("")?;
        let mut cursor = n(&original["cursor"]);
        let expire = || {
            let mut state = store.state.lock();
            // Deliberately discard the real notifications. A deadline must
            // still detect the change using the original file stamps.
            let _discard = state.index.monitor.changes();
            for entry in state.index.observed.values_mut() {
                entry.valid_until = Instant::now();
            }
        };
        expire();
        VISIT.replace(Some(Box::new(|_, _| panic!("unmodified folder reopened"))));
        assert_eq!(store.catalog_with_cursor("")?, original);
        VISIT.take();
        let unaffected = store.project_folder(s(&other["id"]))?;
        VISIT.replace(Some(Box::new(move |path, _| {
            assert!(!path.starts_with(&unaffected));
        })));
        for edit in 0..3 {
            match edit {
                0 => fs::write(&asset, "other")?,
                1 => fs::write(base.join("Assets/New.txt"), "added")?,
                _ => fs::remove_file(&asset)?,
            }
            expire();
            let delta = store.changes_since(Some(cursor))?;
            let changes = rows(&delta["changes"]);
            assert_eq!(changes.len(), 1);
            assert_eq!(changes[0]["id"], first["id"]);
            assert!(rows(&changes[0]["pages"]).contains(&json!("assets")));
            cursor = n(&delta["cursor"]);
            assert_eq!(store.changes_since(Some(cursor))?["changes"], json!([]));
        }
        VISIT.take();
        assert_eq!(store.search("New.txt", "", "")?["total"], 1);
        assert_eq!(store.search("One.txt", "", "")?["total"], 0);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_subtree_event_alone_also_refreshes_the_manifest_stamp() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let p = store.create(&json!({"name":"Atlas"}), "user")?;
        let folder = store.project_folder(s(&p["id"]))?;
        let original = store.catalog_with_cursor("")?;
        let manifest = folder.join(MANIFEST);
        let mut raw = read_json(&manifest)?;
        raw["name"] = json!("Renamed");
        write_json(&manifest, &raw)?;
        // Simulate a watcher reporting a short alias instead of marking
        // the manifest. Only the subsequent subtree event reaches refresh.
        {
            let mut state = store.state.lock();
            let _discard = state.index.monitor.changes();
        }
        fs::write(folder.join("Assets/New.txt"), "added")?;
        let next = store.catalog_with_cursor("")?;
        assert_eq!(next["warnings"], json!([]));
        assert_eq!(next["projects"][0]["name"], "Renamed");
        assert!(n(&next["cursor"]) > n(&original["cursor"]));
        assert_eq!(store.search("New.txt", "", "")?["total"], 1);
        Ok(())
    }

    #[test]
    fn asset_edits_after_quiet_verification_refresh_only_video_and_picker() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let video = store.create(
            &json!({"name":"Atlas","projectOnly":true,"initial":{"name":"Voyage","mode":"video"}}),
            "user",
        )?;
        let id = s(&video["id"]);
        let parent = s(&video["productionId"]);
        store.create_output(parent, &json!({"name":"Lecture","mode":"slides"}), "user")?;
        store.add_file(
            id,
            &json!({"kind":"draft","mode":"video","name":"Harbor.mp4"}),
            b"cover".as_slice(),
            "user",
        )?;
        let asset = store.project_folder(id)?.join("Assets/Lighthouse.jpg");
        fs::write(&asset, "original")?;
        let initial = store.catalog_with_cursor("")?;
        let revision = |id: &str| {
            let project = rows(&initial["projects"])
                .iter()
                .find(|p| p["id"] == id)
                .unwrap();
            n(&project["revision"])
        };
        let mut since = n(&initial["cursor"]);
        // Expire the entire staggered 30–60 second verification cycle without sleeping.
        {
            let mut state = store.state.lock();
            assert_eq!(state.index.observed.len(), 3);
            for observation in state.index.observed.values_mut() {
                observation.valid_until = Instant::now();
            }
        }
        assert_eq!(
            store.changes_since(Some(since))?,
            json!({"cursor":since,"reset":false,"changes":[]})
        );
        assert_eq!(store.catalog_with_cursor("")?, initial);

        for step in 1..=2 {
            if step == 1 {
                fs::write(&asset, "replacement")?;
            } else {
                fs::rename(&asset, asset.with_file_name("Sunrise.jpg"))?;
            }
            let delta = store.changes_since(Some(since))?;
            let changes = rows(&delta["changes"]);
            assert_eq!(delta["reset"], false);
            assert_eq!(n(&delta["cursor"]), since + 2);
            assert_eq!(changes.len(), 2, "{delta}");
            assert!(
                changes.contains(&json!({
                    "id":id, "parentId":parent, "revision":revision(id) + step, "removed":false,
                    "pages":["home","storage","overview","story","assets","options","history"]
                })),
                "{delta}"
            );
            // Story tiles show the sibling's update time and revisioned cover URL.
            assert!(
                changes.contains(&json!({
                    "id":parent, "parentId":"", "revision":revision(parent), "removed":false,
                    "pages":["picker"]
                })),
                "{delta}"
            );
            assert_eq!(store.catalog_with_cursor(id)?["cursor"], delta["cursor"]);
            assert_eq!(store.changes_since(Some(since))?, delta);
            since = n(&delta["cursor"]);
        }
        Ok(())
    }

    #[test]
    fn writer_begins_and_commits_after_later_manifest_opens() -> Result<()> {
        for term in [Some("qu"), Some("quartz"), None] {
            let temp = tempfile::tempdir()?;
            let reader = Store::new(temp.path())?;
            let a = reader.create(&json!({"name":"Atlas"}), "user")?;
            let z = reader.create(&json!({"name":"Zephyr"}), "user")?;
            let first = reader.root.join(s(&a["folder"]));
            let last = reader.root.join(s(&z["folder"]));
            assert!(first < last);
            fs::write(first.join("Assets/Quartz.txt"), "one")?;
            let expected = reader.search("qu", "", "")?;
            assert_eq!(expected["total"], 1);
            let before = database_stamp(&reader.root)?;
            if term.is_some() {
                fs::write(last.join("Assets/Opal.txt"), "two")?;
            } else {
                // Reconcile a changed directory with the same manifest.
                // No local database changes means no BEGIN IMMEDIATE.
                fs::create_dir(last.join("Empty"))?;
                let mut state = reader.state.lock();
                let observed = state.index.observed.get_mut(s(&z["folder"])).unwrap();
                observed.valid_until = Instant::now();
            }

            let root = reader.root.clone();
            let mut committed = false;
            VISIT.replace(Some(Box::new(move |path, _| {
                if path == last.join("Assets") && !committed {
                    // Atlas was retained, Zephyr's manifest has been read,
                    // and no SQLite writer was active at the initial check.
                    assert_eq!(database_stamp(&root).unwrap(), before);
                    let db = Connection::open(root.join(".storybench/index.sqlite")).unwrap();
                    db.execute_batch("BEGIN IMMEDIATE; UPDATE files SET rowid=rowid+100; COMMIT")
                        .unwrap();
                    committed = true;
                }
            })));
            if let Some(term) = term {
                assert_eq!(
                    reader.search(term, "", "")?,
                    expected,
                    "racing search for {term}"
                );
            } else {
                assert_eq!(rows(&reader.catalog("")?["projects"]).len(), 2);
            }
            VISIT.take();
            assert_eq!(reader.search("qu", "", "")?, expected);
            assert_eq!(reader.search("quartz", "", "")?, expected);
            if term.is_some() {
                assert_eq!(reader.search("opal", "", "")?["total"], 1);
            }
            let db = Connection::open(reader.root.join(".storybench/index.sqlite"))?;
            let rowid: i64 = db.query_row(
                "SELECT rowid FROM files WHERE folder=?",
                [s(&a["folder"])],
                |row| row.get(0),
            )?;
            assert!(rowid > 100, "the independent writer did not move the hit");
        }
        Ok(())
    }

    #[test]
    fn post_commit_writer_cannot_change_the_verified_stamp_or_a_pinned_page() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let path = store.root.join(".storybench/index.sqlite");
        let peer = Connection::open(&path)?;
        peer.pragma_update(None, "journal_mode", "WAL")?;
        let mut source = Source::open(&path)?;
        let atlas = change("Atlas", json!([file("one", "Quartz")]));
        let segments = source.update(&[atlas], std::iter::empty())?;
        let (_, rowid) = segments["Atlas"].ends[0];
        let page = Source::open(&path)?;
        page.begin_search()?;
        peer.execute("UPDATE files SET rowid=rowid+100", [])?;
        assert!(source.verified_stamp(&store.root).is_err());
        let pinned: i64 = page
            .connection
            .query_row("SELECT rowid FROM files", [], |r| r.get(0))?;
        assert_eq!(pinned, rowid);
        Ok(())
    }

    #[test]
    fn unchanged_search_does_not_verify_each_production() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let p = store.create(&json!({"name":"Atlas"}), "user")?;
        fs::write(store.root.join(s(&p["folder"])).join("Quartz.txt"), "one")?;
        let expected = store.search("qu", "", "")?;
        assert_eq!(expected["total"], 1);
        for mode in ["DELETE", "WAL"] {
            let db = Connection::open(store.root.join(".storybench/index.sqlite"))?;
            db.pragma_update(None, "journal_mode", mode)?;
            drop(db);
            assert_eq!(store.search("quartz", "", "")?, expected);
            let mut state = store.state.lock();
            let index = &mut state.index;
            let mut source = index.open(&store.root)?;
            index.refresh(
                &store.root,
                &Value::Null,
                &mut Vec::new(),
                Some(&mut source),
            )?;
            assert!(!source.verify_rows, "reverified unchanged {mode} rows");
        }
        Ok(())
    }

    #[test]
    fn watch_limit_does_not_hide_a_new_file_across_manifest_publication() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let p = store.create(&json!({"name":"Atlas"}), "user")?;
        let base = store.root.join(s(&p["folder"]));
        fs::write(base.join("Assets/Opal.txt"), "one")?;
        let mut added = false;
        VISIT.replace(Some(Box::new(move |path, watches| {
            if path == base {
                // No registration capacity, including at the production root.
                *watches = watch::Watches::default();
            } else if path == base.join("Assets") && !added {
                fs::write(base.join("Quartz.txt"), "two").unwrap();
                added = true;
            }
        })));
        let first = store.catalog("")?;
        assert_eq!(first["warnings"], json!([]));
        assert_eq!(first["projects"][0]["stats"]["files"], 1);
        assert_eq!(n(&first["projects"][0]["revision"]), n(&p["revision"]) + 1);
        let next = store.catalog("")?;
        assert_eq!(next["warnings"], json!([]));
        assert_eq!(next["projects"][0]["stats"]["files"], 2);
        assert_eq!(n(&next["projects"][0]["revision"]), n(&p["revision"]) + 2);
        VISIT.replace(Some(Box::new(|_, _| {
            panic!("the manifest write triggered another walk of an unchanged root")
        })));
        assert_eq!(store.search("quartz.txt", "", "")?["total"], 1);
        assert_eq!(store.catalog("")?, next);
        VISIT.take();
        Ok(())
    }

    fn change(folder: &str, files: Value) -> Change {
        let project = json!({
            "id": folder, "folder": folder, "name": folder, "mode": "video",
            "files": files, "notes": [],
        });
        let mut observation = Observation::new(folder);
        observation.summary = summarize_library_project(&project).to_string();
        Change {
            project,
            stamp: "manifest stamp".to_owned(),
            observation,
        }
    }

    fn file(id: &str, title: &str) -> Value {
        json!({
            "id": id, "name": format!("{id}.txt"), "path": format!("Assets/{id}.txt"),
            "title": title, "kind": "asset", "mode": null,
        })
    }

    #[cfg(unix)]
    #[test]
    fn index_accepts_a_workspace_under_an_alias_but_rejects_a_linked_database() -> Result<()> {
        use std::os::unix::fs::symlink;

        // SQLite NOFOLLOW checks every component, including macOS /var and /tmp.
        // Store resolves the workspace root before appending the database path.
        let temp = tempfile::tempdir()?;
        fs::create_dir_all(temp.path().join("private/tmp"))?;
        let alias = temp.path().join("tmp");
        symlink("private/tmp", &alias)?;
        let store = Store::new(alias.join("Workspace"))?;
        store.create(&json!({"name": "Atlas"}), "user")?;
        assert_eq!(store.catalog("")?["warnings"], json!([]));

        let path = store.root.join(".storybench/index.sqlite");
        assert!(path.is_file());
        let link = path.with_file_name("linked.sqlite");
        symlink(&path, &link)?;
        let Err(err) = Source::open(&link) else {
            panic!("SQLite followed a linked index");
        };
        let err = err.downcast::<rusqlite::Error>()?;
        assert_eq!(
            err.sqlite_extended_error_code(),
            Some(rusqlite::ffi::SQLITE_CANTOPEN_SYMLINK)
        );
        Ok(())
    }

    #[test]
    fn search_quotes_trigrams_and_falls_back_to_literal_substrings() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let path = store.root.join(".storybench/index.sqlite");
        let mut source = Source::open(&path)?;
        let change = change(
            "Atlas",
            json!([
                file("one", "Café \"Äbc\" • Fawn"),
                file("two", "Café Fawn \"Äbc\""),
                file("three", "Otter 🦦"),
            ]),
        );
        source.update(std::slice::from_ref(&change), std::iter::empty())?;
        let projects = [change.project];
        let by_folder = HashMap::from([("Atlas".to_owned(), 0)]);
        let assert_queries = |source: &Source| -> Result<()> {
            for (term, total) in [
                ("\"äbc\"", 2),
                ("café \"", 1),
                ("🦦", 1),
                ("é ", 2),
                ("café f", 1),
                ("fawn café", 0),
            ] {
                let query = Search {
                    term: term.to_owned(),
                    scope: "videos",
                    status: vec![],
                };
                let result = source.search(&query, &projects, &by_folder)?;
                assert_eq!(result["total"], total, "{term}");
                for file in rows(&result["items"]) {
                    assert_eq!(file["projectName"], "Atlas");
                    assert!(file.get("category").is_none());
                }
            }
            Ok(())
        };
        assert_queries(&source)?;
        if source.indexed {
            source.connection.execute("DROP TABLE terms", [])?;
            drop(source);
            let source = Source::open(&path)?;
            assert!(!source.indexed);
            assert_queries(&source)?;
        }
        Ok(())
    }

    #[test]
    fn projection_writes_are_atomic_and_unchanged_files_keep_their_order() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let mut source = Source::open(&store.root.join(".storybench/index.sqlite"))?;
        let old = change(
            "Atlas",
            json!([file("one", "Camera"), file("two", "Camera")]),
        );
        source.update(&[old], std::iter::empty())?;
        let rowid = |source: &Source| {
            source
                .connection
                .query_row("SELECT rowid FROM files WHERE id='one'", [], |row| {
                    row.get::<_, i64>(0)
                })
        };
        let original_rowid = rowid(&source)?;
        let changed = change(
            "Atlas",
            json!([file("one", "Camera"), file("two", "Tripod")]),
        );
        source.update(std::slice::from_ref(&changed), std::iter::empty())?;
        assert_eq!(rowid(&source)?, original_rowid);
        let invalid = change(
            "Atlas",
            json!([file("other", "Camera"), file("other", "duplicate ID")]),
        );
        assert!(source.update(&[invalid], std::iter::empty()).is_err());
        let query = Search {
            term: "camera".to_owned(),
            scope: "",
            status: vec![],
        };
        let projects = [changed.project];
        let by_folder = HashMap::from([("Atlas".to_owned(), 0)]);
        let found = source.search(&query, &projects, &by_folder)?;
        assert_eq!(found["total"], 1);
        assert_eq!(found["items"][0]["id"], "one");
        assert_eq!(rowid(&source)?, original_rowid);
        source.update(&[], [&"Atlas".to_owned()].into_iter())?;
        assert_eq!(source.search(&query, &projects, &by_folder)?["total"], 0);
        assert!(source.cached()?.is_empty());
        Ok(())
    }

    #[test]
    fn observed_file_probes_rotate_and_replaced_directories_invalidate() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let folder = temp.path().join("Atlas");
        fs::create_dir(&folder)?;
        let first = folder.join("first.txt");
        let second = folder.join("second.txt");
        fs::write(&first, "one")?;
        fs::write(&second, "two")?;
        let mut observation = Observation::new("Atlas");
        observation.observe_directory(&folder);
        observation.files = vec![
            (first.clone(), fingerprint(&stat(&first)?)),
            (second.clone(), fingerprint(&stat(&second)?)),
        ];
        fs::write(&second, "external change")?;
        assert!(observation.current("", 1));
        assert!(!observation.current("", 1));
        fs::rename(&folder, temp.path().join("Renamed"))?;
        fs::create_dir(&folder)?;
        assert!(!observation.current("", 0));
        Ok(())
    }
}
