//! Synchronous verification of files without a vnode descriptor. Keep the
//! original walk's stamp until reconciliation, even when registration races
//! an edit. A partial directory read can never establish freshness.
use crate::library::Stamp;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    ffi::{CStr, CString},
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    thread,
};

fn nanos(seconds: i64, ns: i64) -> i128 {
    i128::from(seconds) * 1_000_000_000 + i128::from(ns)
}

// The index is local to one directory. Counting matching rows alone could
// mistake a duplicate during enumeration for an unseen file.
type Files = HashMap<CString, (usize, Stamp)>;
type Groups = Mutex<HashMap<PathBuf, Files>>;

#[derive(Default)]
pub(super) struct Overflow(Arc<Groups>);

impl Overflow {
    pub(super) fn insert(&self, path: &Path, stamp: &str) -> bool {
        let (Some(parent), Some(name), Some(expected)) =
            (path.parent(), path.file_name(), Stamp::parse(stamp))
        else {
            return false;
        };
        let Ok(name) = CString::new(name.as_bytes()) else {
            return false;
        };
        let mut groups = self.0.lock();
        let files = groups.entry(parent.to_owned()).or_default();
        let index = files.len();
        if let std::collections::hash_map::Entry::Vacant(slot) = files.entry(name) {
            slot.insert((index, expected));
            return true;
        }
        false
    }
}

// Watches own the stamps. Dropping a subscription on rescan or a failed
// transaction releases its paths immediately. Only the monitor polls them.
#[derive(Default)]
pub(super) struct Registry(Vec<(u64, Weak<Groups>)>);

impl Registry {
    pub(super) fn subscribe(&mut self, token: u64) -> Overflow {
        let overflow = Overflow::default();
        self.0.push((token, Arc::downgrade(&overflow.0)));
        overflow
    }

    #[cfg(target_os = "macos")]
    pub(super) fn verify(&mut self, dirty: &mut HashSet<u64>) {
        self.verify_with(dirty, native::unchanged);
    }

    fn verify_with(
        &mut self,
        dirty: &mut HashSet<u64>,
        unchanged: impl Fn(&Path, &Files, &mut Scratch) -> bool + Sync,
    ) {
        let mut jobs = Vec::new();
        self.0.retain(|(token, weak)| {
            let Some(groups) = weak.upgrade() else {
                return false;
            };
            if !dirty.contains(token) && !groups.lock().is_empty() {
                jobs.push((*token, groups));
            }
            true
        });
        if jobs.is_empty() {
            return;
        }

        // Divide large libraries across at most four callers, including the
        // polling thread. No asynchronous delivery or outstanding reads on
        // return. If a thread cannot start, the caller drains its work too.
        let workers = if jobs.len() < 32 {
            1
        } else {
            thread::available_parallelism().map_or(1, |n| n.get().min(4))
        };
        let remaining = Mutex::new(jobs.into_iter());
        let dirty = Mutex::new(dirty);
        let run = || {
            let mut scratch = Scratch::default();
            loop {
                let Some((token, groups)) = remaining.lock().next() else {
                    break;
                };
                if !groups
                    .lock()
                    .iter()
                    .all(|(path, files)| unchanged(path, files, &mut scratch))
                {
                    dirty.lock().insert(token);
                }
            }
        };
        thread::scope(|scope| {
            for _ in 1..workers {
                if thread::Builder::new().spawn_scoped(scope, run).is_err() {
                    break;
                }
            }
            run();
        });
    }
}

// Darwin's 64-bit getattrlistbulk(2) record with the requested attributes.
// The length and attribute_set_t precede the name reference. Fixed fields
// have 4-byte alignment, including the 64-bit data length after link count.
// Check the masks against the target headers below and exercise the same
// byte decoder on non-Apple test hosts.
const COMMON: u32 = 0x8200_0c0b;
const FILE: u32 = 0x201;
const VREG: u32 = 1;

#[derive(Default)]
struct Scratch {
    seen: Vec<bool>,
    buffer: Vec<u8>,
}

impl Scratch {
    fn scan(
        &mut self,
        files: &Files,
        mut read: impl FnMut(&mut [u8]) -> Option<usize>,
    ) -> Option<bool> {
        self.seen.clear();
        self.seen.resize(files.len(), false);
        self.buffer.resize(32 * 1024, 0);
        loop {
            let count = read(&mut self.buffer)?;
            if count == 0 {
                return self.seen.iter().all(|&b| b).then_some(true);
            }
            if !page(&self.buffer, count, files, &mut self.seen)? {
                return Some(false);
            }
        }
    }
}

fn word(record: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_ne_bytes(
        record.get(offset..offset + 4)?.try_into().ok()?,
    ))
}

fn wide(record: &[u8], offset: usize) -> Option<i64> {
    Some(i64::from_ne_bytes(
        record.get(offset..offset + 8)?.try_into().ok()?,
    ))
}

// None means the volume or record cannot provide a reliable answer.
// The caller then checks individual names against the same directory fd.
fn page(mut data: &[u8], count: usize, files: &Files, seen: &mut [bool]) -> Option<bool> {
    for _ in 0..count {
        let length = word(data, 0)? as usize;
        let (record, rest) = data.split_at_checked(length)?;
        data = rest;
        if word(record, 4)? != COMMON
            || word(record, 8)? != 0
            || word(record, 12)? != 0
            || word(record, 20)? != 0
        {
            return None;
        }
        let start = 24usize.checked_add(word(record, 24)? as usize)?;
        let end = start.checked_add(word(record, 28)? as usize)?;
        let name = CStr::from_bytes_with_nul(record.get(start..end)?).ok()?;
        let Some(&(slot, expected)) = files.get(name) else {
            // Hidden names, subdirectories and individually watched files
            // are outside this batch. Directory membership is independent.
            continue;
        };
        if word(record, 36)? != VREG {
            return Some(false);
        }
        if start < 92 || word(record, 16)? != FILE || seen[slot] {
            return None;
        }
        let stamp = Stamp {
            dev: word(record, 32)? as i32 as u64,
            modified: nanos(wide(record, 40)?, wide(record, 48)?),
            changed: nanos(wide(record, 56)?, wide(record, 64)?),
            ino: wide(record, 72)? as u64,
            links: word(record, 80)?.into(),
            size: wide(record, 84)? as u64,
        };
        if stamp != expected {
            return Some(false);
        }
        seen[slot] = true;
    }
    Some(true)
}

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use std::{
        fs::{File, OpenOptions},
        os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    };

    const _: () = {
        assert!(
            COMMON
                == libc::ATTR_CMN_RETURNED_ATTRS
                    | libc::ATTR_CMN_NAME
                    | libc::ATTR_CMN_DEVID
                    | libc::ATTR_CMN_OBJTYPE
                    | libc::ATTR_CMN_MODTIME
                    | libc::ATTR_CMN_CHGTIME
                    | libc::ATTR_CMN_FILEID
        );
        assert!(FILE == libc::ATTR_FILE_LINKCOUNT | libc::ATTR_FILE_DATALENGTH);
    };

    pub(super) fn unchanged(path: &Path, files: &Files, scratch: &mut Scratch) -> bool {
        let Ok(dir) = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW_ANY | libc::O_NONBLOCK)
            .open(path)
        else {
            return false;
        };
        // For sparse groups avoid enumerating unrelated siblings.
        if files.len() >= 8
            && let Some(same) = bulk(&dir, files, scratch)
        {
            return same;
        }
        files
            .iter()
            .all(|(name, &(_, stamp))| exact(&dir, name) == Some(stamp))
    }

    fn bulk(dir: &File, files: &Files, scratch: &mut Scratch) -> Option<bool> {
        let mut attrs = libc::attrlist {
            bitmapcount: libc::ATTR_BIT_MAP_COUNT,
            reserved: 0,
            commonattr: COMMON,
            volattr: 0,
            dirattr: 0,
            fileattr: FILE,
            forkattr: 0,
        };
        scratch.scan(files, |buffer| {
            // SAFETY: dir is open for reading. The attribute list and
            // writable buffer are live for the duration of this call.
            let count = unsafe {
                libc::getattrlistbulk(
                    dir.as_raw_fd(),
                    (&raw mut attrs).cast(),
                    buffer.as_mut_ptr().cast(),
                    buffer.len(),
                    0,
                )
            };
            usize::try_from(count).ok()
        })
    }

    fn exact(dir: &File, name: &CStr) -> Option<Stamp> {
        let mut info = std::mem::MaybeUninit::uninit();
        // SAFETY: the name is a single terminated component, the directory
        // stays open, and fstatat initializes the output on success.
        let info = unsafe {
            if libc::fstatat(
                dir.as_raw_fd(),
                name.as_ptr(),
                info.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            ) != 0
            {
                return None;
            }
            info.assume_init()
        };
        (info.st_mode & libc::S_IFMT == libc::S_IFREG).then_some(Stamp {
            dev: info.st_dev as u64,
            ino: info.st_ino,
            size: info.st_size as u64,
            modified: nanos(info.st_mtime, info.st_mtime_nsec),
            changed: nanos(info.st_ctime, info.st_ctime_nsec),
            links: info.st_nlink.into(),
        })
    }

    #[test]
    fn apfs_bulk_matches_stat_across_pages_and_sees_an_open_writer() -> anyhow::Result<()> {
        use std::{fs, io::Write};
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let mut files = Files::new();
        let dir = File::open(root)?;
        // More than one 32 KiB page. Require bulk success explicitly so
        // falling back to fstatat cannot conceal a record-layout error.
        for i in 0..400 {
            let name = format!("Frame-{i}.txt");
            let path = root.join(&name);
            fs::write(&path, "take")?;
            let name = CString::new(name)?;
            let stamp = Stamp::parse(&crate::fingerprint(&path.metadata()?)).unwrap();
            assert_eq!(exact(&dir, &name), Some(stamp));
            files.insert(name, (i, stamp));
        }
        fs::write(root.join(".editor"), "temporary")?;
        fs::create_dir(root.join("Nested"))?;
        let mut scratch = Scratch::default();
        assert_eq!(bulk(&dir, &files, &mut scratch), Some(true));
        let path = root.join("Frame-399.txt");
        let old_time = path.metadata()?.modified()?;
        let mut writer = OpenOptions::new().write(true).open(path)?;
        writer.write_all(b"edit")?;
        writer.set_times(fs::FileTimes::new().set_modified(old_time))?;
        assert_eq!(bulk(&File::open(root)?, &files, &mut scratch), Some(false));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGINAL: &str = "7/4294967299/4294967298/-1/1000000002/1";

    // Encode the fields in Darwin attribute order independently of the
    // decoder offsets. Include a pre-epoch mtime and 64-bit sizes/IDs.
    fn record(name: &str) -> Vec<u8> {
        let mut bytes = Vec::new();
        for field in [
            0_u32,
            COMMON,
            0,
            0,
            FILE,
            0,
            68,
            name.len() as u32 + 1,
            7,
            VREG,
        ] {
            bytes.extend(field.to_ne_bytes());
        }
        for field in [-1_i64, 999_999_999, 1, 2, 4_294_967_299] {
            bytes.extend(field.to_ne_bytes());
        }
        bytes.extend(1_u32.to_ne_bytes());
        bytes.extend(4_294_967_298_u64.to_ne_bytes());
        bytes.extend(name.as_bytes());
        bytes.push(0);
        let len = bytes.len().next_multiple_of(8);
        bytes.resize(len, 0);
        bytes[..4].copy_from_slice(&(len as u32).to_ne_bytes());
        bytes
    }

    #[test]
    fn every_stamp_component_and_type_invalidates_immediately() {
        let original = record("Café");
        let files = Files::from([(c"Café".to_owned(), (0, Stamp::parse(ORIGINAL).unwrap()))]);
        assert_eq!(page(&original, 1, &files, &mut [false]), Some(true));
        for offset in [32, 36, 40, 48, 56, 64, 72, 80, 84] {
            let mut changed = original.clone();
            changed[offset] ^= 1;
            assert_eq!(
                page(&changed, 1, &files, &mut [false]),
                Some(false),
                "{offset}"
            );
        }
        for offset in [0, 4, 16, 24, 28] {
            let mut broken = original.clone();
            broken[offset..offset + 4].fill(0);
            assert_eq!(page(&broken, 1, &files, &mut [false]), None, "{offset}");
        }
        for len in 0..original.len() {
            assert_eq!(page(&original[..len], 1, &files, &mut [false]), None);
        }
    }

    #[test]
    fn incomplete_duplicate_and_failed_pages_never_count_as_clean() {
        let mut scratch = Scratch::default();
        let stamp = Stamp::parse(ORIGINAL).unwrap();
        let files = Files::from([(c"a".to_owned(), (0, stamp)), (c"b".to_owned(), (1, stamp))]);
        let mut scan = |last: Option<&str>| {
            let mut pages = [Some("a"), last, Some("")].into_iter();
            scratch.scan(&files, |buffer| {
                let name = pages.next().unwrap()?;
                if name.is_empty() {
                    return Some(0);
                }
                let row = record(name);
                buffer[..row.len()].copy_from_slice(&row);
                Some(1)
            })
        };
        assert_eq!(scan(Some("b")), Some(true));
        for last in [Some("a"), Some(""), Some(".editor"), None] {
            assert_eq!(scan(last), None);
        }
    }

    #[test]
    fn overflow_polls_all_40200_files_and_releases_dropped_subscriptions() {
        let mut registry = Registry::default();
        let mut watches = Vec::new();
        let mut data = Vec::new();
        for n in 0..100 {
            data.extend(record(&format!("frame-{n}")));
        }
        let mut edit = data.clone();
        let last = edit.len() - record("frame-99").len();
        edit[last + 64] ^= 1; // Only the last file's ctime changes.
        for n in 1..=402 {
            let watch = registry.subscribe(n * 2);
            let dir = PathBuf::from(n.to_string());
            for i in 0..100 {
                assert!(watch.insert(&dir.join(format!("frame-{i}")), ORIGINAL));
            }
            assert!(!watch.insert(&dir.join("frame-0"), ORIGINAL));
            assert!(!watch.insert(&dir.join("broken"), "bad/stamp"));
            watches.push(watch);
        }
        let mut dirty = HashSet::new();
        for changed in [false, true] {
            let checked = std::sync::atomic::AtomicUsize::new(0);
            registry.verify_with(&mut dirty, |dir, files, scratch| {
                checked.fetch_add(files.len(), std::sync::atomic::Ordering::Relaxed);
                let bytes = if changed && (dir == Path::new("402") || dir == Path::new("2")) {
                    &edit
                } else {
                    &data
                };
                let mut first = true;
                scratch.scan(files, |buffer| {
                    if !std::mem::take(&mut first) {
                        return Some(0);
                    }
                    buffer[..bytes.len()].copy_from_slice(bytes);
                    Some(100)
                }) == Some(true)
            });
            assert_eq!(checked.into_inner(), 40200);
            assert_eq!(dirty.is_empty(), !changed);
        }
        assert_eq!(dirty, HashSet::from([4, 804]));
        drop(watches);
        registry.verify_with(&mut dirty, |_, _, _| panic!("stale watch"));
        assert!(registry.0.is_empty());
    }
}
