use super::*;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, params};

const RETAIN: u64 = 4096;

#[derive(Default)]
pub(crate) struct Journal {
    stamp: Option<String>,
    snapshots: Snapshots,
    cursor: u64,
    memory: Option<Connection>,
}

fn stamp(path: &Path) -> Result<Option<String>> {
    let Some(info) = lstat(path)? else {
        return Ok(None);
    };
    check!(
        info.is_file() && links(&info) == 1,
        "Invalid change journal"
    );
    Ok(Some(fingerprint(&info)))
}

fn open(path: &Path) -> Result<Connection> {
    for suffix in ["-wal", "-shm", "-journal"] {
        stamp(&path.with_file_name(format!("changes.sqlite{suffix}")))?;
    }
    let db = Connection::open_with_flags(
        path,
        (OpenFlags::default() - OpenFlags::SQLITE_OPEN_URI) | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF")?;
    Ok(db)
}

fn snapshots(db: &Transaction<'_>) -> Result<Snapshots> {
    let mut statement = db.prepare("SELECT id, parent, folder, revision, pages FROM page_state")?;
    let mut rows = statement.query([])?;
    let mut snapshots = HashMap::new();
    while let Some(row) = rows.next()? {
        let bytes = row.get_ref(4)?.as_blob()?;
        // Existing journals can lack the two shared-control signatures.
        // Their first observation updates just those controls.
        check!(
            bytes.len() == NAMES.len() * 8 || bytes.len() == 12 * 8,
            "Unexpected page signature"
        );
        let mut pages = [0; NAMES.len()];
        for (page, chunk) in pages.iter_mut().zip(bytes.as_chunks::<8>().0) {
            *page = u64::from_le_bytes(*chunk);
        }
        let id: Arc<str> = row.get_ref(0)?.as_str()?.into();
        snapshots.insert(
            id.clone(),
            Snapshot {
                id,
                parent: row.get_ref(1)?.as_str()?.into(),
                folder: row.get_ref(2)?.as_str()?.into(),
                revision: row.get::<_, i64>(3)?.try_into()?,
                pages,
            },
        );
    }
    Ok(snapshots)
}

fn store(db: &Transaction<'_>, row: &Snapshot) -> Result<()> {
    let mut bytes = [0_u8; NAMES.len() * 8];
    for (number, chunk) in row.pages.iter().zip(bytes.as_chunks_mut::<8>().0) {
        *chunk = number.to_le_bytes();
    }
    db.prepare_cached(
        "INSERT OR REPLACE INTO page_state(id,parent,folder,revision,pages)
         VALUES(?1,?2,?3,?4,?5)",
    )?
    .execute(params![
        row.id.as_ref(),
        row.parent.as_ref(),
        row.folder.as_ref(),
        i64::try_from(row.revision)?,
        &bytes[..]
    ])?;
    Ok(())
}

fn append(
    db: &Transaction<'_>,
    cursor: &mut u64,
    row: &Snapshot,
    mask: u16,
    removed: bool,
) -> Result<()> {
    *cursor += 1;
    db.prepare_cached(
        "INSERT INTO changes(cursor,id,parent,revision,pages,removed)
         VALUES(?1,?2,?3,?4,?5,?6)",
    )?
    .execute(params![
        i64::try_from(*cursor)?,
        row.id.as_ref(),
        row.parent.as_ref(),
        i64::try_from(row.revision)?,
        mask,
        removed
    ])?;
    Ok(())
}

fn replay(db: &Transaction<'_>, since: u64, head: u64) -> Result<Option<Vec<Value>>> {
    // At most one invalidation per entity and parent. A move can affect
    // both the previous overview and the new one.
    let mut changes = IndexMap::<(String, String), (u64, u16, bool)>::new();
    let mut statement = db.prepare(
        "SELECT id,parent,revision,pages,removed,cursor FROM changes
         WHERE cursor > ?1 ORDER BY cursor",
    )?;
    let mut rows = statement.query([i64::try_from(since)?])?;
    let mut expected = since;
    while let Some(row) = rows.next()? {
        expected += 1;
        if row.get::<_, i64>(5)? != i64::try_from(expected)? {
            return Ok(None);
        }
        let change = changes.entry((row.get(0)?, row.get(1)?)).or_default();
        change.0 = row.get::<_, i64>(2)?.try_into()?;
        change.1 |= row.get::<_, u16>(3)?;
        change.2 = row.get(4)?;
    }
    if expected != head {
        return Ok(None);
    }
    Ok(Some(changes.into_iter().map(|((id,parent),(revision,mask,removed))| {
        let pages = NAMES.iter().enumerate()
            .filter_map(|(i, name)| (mask & (1 << i) != 0).then_some(*name))
            .collect::<Vec<_>>();
        json!({"id":id, "parentId":parent, "revision":revision, "pages":pages, "removed":removed})
    }).collect()))
}

fn synchronize(
    db: &mut Connection,
    cached: Option<(u64, &Snapshots)>,
    next: &Snapshots,
    since: Option<u64>,
) -> Result<(u64, Value)> {
    let tx = db.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS change_cursor(
             singleton INTEGER PRIMARY KEY, head INTEGER NOT NULL, floor INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS page_state(
             id TEXT PRIMARY KEY, parent TEXT NOT NULL, folder TEXT NOT NULL,
             revision INTEGER NOT NULL, pages BLOB NOT NULL);
         CREATE TABLE IF NOT EXISTS changes(
             cursor INTEGER PRIMARY KEY, id TEXT NOT NULL, parent TEXT NOT NULL,
             revision INTEGER NOT NULL, pages INTEGER NOT NULL, removed INTEGER NOT NULL);",
    )?;
    let position: Option<(i64, i64)> = tx
        .query_row(
            "SELECT head,floor FROM change_cursor WHERE singleton=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (cursor, floor) = if let Some((head, floor)) = position {
        let head = u64::try_from(head)?;
        let floor = u64::try_from(floor)?;
        let mut cursor = head;
        let loaded;
        let previous = match cached {
            Some((old, snapshots)) if old == head => snapshots,
            _ => {
                loaded = snapshots(&tx)?;
                &loaded
            }
        };
        for (id, row) in previous {
            if !next.contains_key(id) {
                tx.execute("DELETE FROM page_state WHERE id=?1", [id.as_ref()])?;
                append(&tx, &mut cursor, row, ENTITY, true)?;
            }
        }
        for (id, row) in next {
            let mask = if let Some(old) = previous.get(id) {
                if old == row {
                    continue;
                }
                if old.parent != row.parent {
                    append(&tx, &mut cursor, old, ENTITY, true)?;
                    ENTITY
                } else {
                    row.difference(old)
                }
            } else {
                ENTITY
            };
            store(&tx, row)?;
            if mask != 0 {
                append(&tx, &mut cursor, row, mask, false)?;
            }
        }
        if cursor != head {
            let floor = floor.max(cursor.saturating_sub(RETAIN));
            tx.execute(
                "DELETE FROM changes WHERE cursor <= ?1",
                [i64::try_from(floor)?],
            )?;
            tx.execute(
                "UPDATE change_cursor SET head=?1, floor=?2 WHERE singleton=1",
                params![i64::try_from(cursor)?, i64::try_from(floor)?],
            )?;
            (cursor, floor)
        } else {
            (head, floor)
        }
    } else {
        // A fresh epoch keeps an old browser cursor from being mistaken for
        // a valid position after journal replacement. Keep JS integer precision.
        let seed = 1 + (digest(uuid()) & ((1 << 52) - 1));
        for row in next.values() {
            store(&tx, row)?;
        }
        tx.execute(
            "INSERT INTO change_cursor VALUES(1,?1,?1)",
            [i64::try_from(seed)?],
        )?;
        (seed, seed)
    };
    let since = since.unwrap_or(cursor);
    let (changes, reset) = if !(floor..=cursor).contains(&since) {
        (Vec::new(), true)
    } else if since == cursor {
        (Vec::new(), false)
    } else {
        match replay(&tx, since, cursor)? {
            Some(events) => (events, false),
            None => (Vec::new(), true),
        }
    };
    tx.commit()?;
    Ok((
        cursor,
        json!({"cursor":cursor,"changes":changes,"reset":reset}),
    ))
}

impl Journal {
    pub(super) fn read(
        &mut self,
        root: &Path,
        next: Snapshots,
        since: Option<u64>,
    ) -> Result<Value> {
        let path = root.join(".storybench/changes.sqlite");
        let current = stamp(&path);
        let matches =
            self.stamp.is_some() && current.as_ref().is_ok_and(|value| *value == self.stamp);
        if matches && since.is_none_or(|value| value == self.cursor) && self.snapshots == next {
            return Ok(json!({"cursor":self.cursor,"changes":[],"reset":false}));
        }
        let persisted = current.and_then(|_| {
            let mut db = open(&path)?;
            synchronize(
                &mut db,
                matches.then_some((self.cursor, &self.snapshots)),
                &next,
                since,
            )
        });
        let (cursor, result) = match persisted {
            Ok(value) => {
                self.stamp = stamp(&path).ok().flatten();
                self.memory = None;
                value
            }
            Err(_) => {
                // A missing/unwritable auxiliary database must not make
                // project files unavailable. The epoch signals a reset when
                // the durable feed recovers or the client changes processes.
                self.stamp = None;
                if self.memory.is_none() {
                    self.memory = Some(Connection::open_in_memory()?);
                }
                synchronize(self.memory.as_mut().unwrap(), None, &next, since)?
            }
        };
        self.cursor = cursor;
        self.snapshots = next;
        Ok(result)
    }
}
