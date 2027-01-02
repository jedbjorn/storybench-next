//! FSEventStreamFlushAsync only accounts for events already queued by the
//! daemon. A write followed immediately by a read can precede that queue.
//! Use synchronous vnode notifications instead. Each production owns its
//! event-only descriptors, and one nonblocking kqueue serves the whole Store.
//! Excess files are verified by directory in the same poll.
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs, io,
    path::Path,
};

#[cfg(target_os = "macos")]
pub(crate) use native::{Monitor, Watches};

#[cfg(unix)]
#[path = "watch_macos_bulk.rs"]
mod bulk;

// A rename between open and EV_ADD would leave us watching the old vnode.
// Check the directory entry after arming, including on the initial walk.
#[cfg(unix)]
fn watched_entry(file: &fs::File, path: &Path) -> Option<fs::Metadata> {
    let watched = file.metadata().ok()?;
    let current = crate::stat(path).ok()?;
    (crate::identity(&watched) == crate::identity(&current)).then_some(current)
}

// Vnode events identify a directory, not the names that changed. Compare
// just its immediate visible members against the actual walk. This ignores
// manifest replacement and editor temporaries even in a coalesced batch.
// Existing members have their own vnode watch or fingerprint check.
#[derive(Default)]
struct Members(HashMap<OsString, bool>);

impl Members {
    fn insert(&mut self, path: &Path, directory: bool) {
        if let Some(name) = path.file_name() {
            self.0.insert(name.to_owned(), directory);
        }
    }

    fn unchanged(&self, path: &Path) -> io::Result<bool> {
        let mut count = 0;
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let name = entry.file_name();
            if crate::relative_path(&name.to_string_lossy()).is_err() {
                continue;
            }
            let kind = entry.file_type()?;
            if !kind.is_file() && !kind.is_dir() {
                continue;
            }
            if self.0.get(&name) != Some(&kind.is_dir()) {
                return Ok(false);
            }
            count += 1;
        }
        Ok(count == self.0.len())
    }
}

// The low bit of udata distinguishes directories. Only integers cross
// the kernel boundary. No callbacks or pointers outlive an observation.
const DIRECTORY: u64 = 1;

#[derive(Default)]
struct Pending {
    dirty: HashSet<u64>,
    directories: HashSet<u64>,
}

impl Pending {
    fn record(&mut self, token: u64, descriptor: u64, detached: bool) {
        if token & DIRECTORY != 0 && !detached {
            self.directories.insert(descriptor);
        } else {
            self.dirty.insert(token & !DIRECTORY);
        }
    }
}

#[cfg(target_os = "macos")]
mod native {
    use super::{DIRECTORY, Members, Pending, bulk, watched_entry};
    use crate::fingerprint;
    use crate::library::watch::Changes;
    use parking_lot::Mutex;
    use std::{
        collections::HashMap,
        ffi::CStr,
        fs::{File, OpenOptions},
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::fs::OpenOptionsExt,
        },
        path::{Path, PathBuf},
        ptr::{null, null_mut},
        sync::Arc,
    };

    const DETACHED: u32 = libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_REVOKE;
    const MASK: u32 =
        DETACHED | libc::NOTE_WRITE | libc::NOTE_EXTEND | libc::NOTE_ATTRIB | libc::NOTE_LINK;

    // Leave room for SQLite, sockets and subprocesses. Darwin commonly
    // starts with a soft limit of 256. Grow it only on demand, within both
    // the inherited hard limit and the kernel limit. Never change a sysctl.
    const MAX_FDS: u64 = 48 * 1024;

    fn kernel_count(name: &CStr) -> Option<u64> {
        let mut value = 0_i32;
        let mut len = size_of_val(&value);
        // SAFETY: name is terminated, the output points to one int, and
        // newp is null (read only).
        let result = unsafe {
            libc::sysctlbyname(
                name.as_ptr(),
                (&raw mut value).cast(),
                &mut len,
                null_mut(),
                0,
            )
        };
        (result == 0 && len == size_of_val(&value) && value >= 0).then_some(value as u64)
    }

    fn process_budget(fd: u64) -> Option<(u64, u64)> {
        let mut limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: getrlimit initializes the structure on success.
        if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
            return None;
        }
        let max = MAX_FDS
            .min(kernel_count(c"kern.maxfilesperproc")?)
            .min(limit.rlim_max);
        let mut soft = limit.rlim_cur.min(max);
        let usable = |n: u64| n - (n / 4).min(1024);
        if fd >= usable(soft) && soft < max {
            limit.rlim_cur = (soft * 2).min(max);
            // SAFETY: preserve the hard limit returned above. If the
            // process cannot grow, uncovered files keep exact stat checks.
            if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } == 0 {
                soft = limit.rlim_cur;
            }
        }
        // A single directory subscription can cover many names. Reserve
        // room for later productions even if the first has many files.
        let total = usable(max);
        Some((usable(soft), total - (total / 2).min(4096)))
    }

    struct Budget {
        ceiling: u64,
        file_ceiling: u64,
        remaining: usize,
    }

    impl Budget {
        fn allows(&mut self, fd: u64, directory: bool) -> bool {
            if fd >= self.ceiling {
                (self.ceiling, self.file_ceiling) = process_budget(fd).unwrap_or_default();
                if fd >= self.ceiling {
                    return false;
                }
            }
            if !directory && fd >= self.file_ceiling {
                return false;
            }
            // Other Store instances and other processes share the system
            // file table. Recheck its headroom in small batches on setup.
            if self.remaining == 0 {
                let (Some(max), Some(used)) = (
                    kernel_count(c"kern.maxfiles"),
                    kernel_count(c"kern.num_files"),
                ) else {
                    return false;
                };
                if max.saturating_sub(used) < (max / 4).max(1024) {
                    return false;
                }
                self.remaining = 256;
            }
            self.remaining -= 1;
            true
        }
    }

    fn queue() -> Option<Arc<File>> {
        // SAFETY: kqueue returns a new descriptor, owned here on success.
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return None;
        }
        let file = unsafe { File::from_raw_fd(fd) };
        // SAFETY: fd is live and F_SETFD expects an integer bit mask.
        (unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == 0).then(|| Arc::new(file))
    }

    #[derive(Default)]
    pub(crate) struct Monitor {
        pub(super) queue: Option<Arc<File>>,
        token: u64,
        overflow: bulk::Registry,
    }

    struct Directory {
        file: File,
        members: Members,
    }

    #[derive(Default)]
    pub(crate) struct Watches {
        queue: Option<Arc<File>>,
        token: u64,
        directories: HashMap<PathBuf, Directory>,
        files: Vec<File>,
        full: bool,
        overflow: bulk::Overflow,
    }

    impl Monitor {
        pub(crate) fn begin(&mut self) -> Watches {
            if self.queue.is_none() {
                self.queue = queue();
            }
            self.token = self.token.wrapping_add(2);
            Watches {
                queue: self.queue.clone(),
                token: self.token,
                overflow: self.overflow.subscribe(self.token),
                ..Watches::default()
            }
        }

        pub(crate) fn changes(&mut self) -> impl Fn(&Watches) -> Changes + use<> {
            let mut pending = self.queue.as_deref().and_then(drain);
            if let Some(events) = &mut pending {
                self.overflow.verify(&mut events.dirty);
            } else {
                // Invalidate every subscription on a broken or saturated
                // queue. The next walk registers on a new generation.
                self.queue = None;
                self.overflow = bulk::Registry::default();
            }
            let generation = self.queue.clone();
            move |watches| {
                let Some(queue) = &watches.queue else {
                    return Changes::default();
                };
                Changes {
                    files: generation.as_ref().is_none_or(|q| !Arc::ptr_eq(q, queue))
                        || pending.as_ref().is_none_or(|p| watches.changed(p)),
                    // macOS always inventories manifest stamps separately.
                    manifest: false,
                }
            }
        }
    }

    fn drain(queue: &File) -> Option<Pending> {
        let mut pending = Pending::default();
        // SAFETY: kevent64_s consists entirely of integer fields.
        let mut events = [unsafe { std::mem::zeroed::<libc::kevent64_s>() }; 128];
        // Bound work under continuous writes. A partial batch is never
        // accepted as proof that an unreported production is current.
        for _ in 0..=MAX_FDS as usize / events.len() {
            // SAFETY: queue stays open, no changes, and the output buffer
            // has exactly nevents slots. IMMEDIATE never waits for a write.
            let count = unsafe {
                libc::kevent64(
                    queue.as_raw_fd(),
                    null(),
                    0,
                    events.as_mut_ptr(),
                    events.len() as i32,
                    libc::KEVENT_FLAG_IMMEDIATE,
                    null(),
                )
            };
            if count == 0 {
                return Some(pending);
            }
            let batch = events.get(..usize::try_from(count).ok()?)?;
            for event in batch {
                if event.filter != libc::EVFILT_VNODE || event.flags & libc::EV_ERROR != 0 {
                    return None;
                }
                let detached = event.flags & libc::EV_EOF != 0 || event.fflags & DETACHED != 0;
                pending.record(event.udata, event.ident, detached);
            }
        }
        None
    }

    impl Watches {
        fn register(&mut self, path: &Path, directory: bool) -> Option<File> {
            static BUDGET: Mutex<Budget> = Mutex::new(Budget {
                ceiling: 0,
                file_ceiling: 0,
                remaining: 0,
            });
            let queue = self.queue.as_ref()?;
            if self.full {
                return None;
            }
            let flags = libc::O_EVTONLY
                | libc::O_NOFOLLOW_ANY
                | libc::O_NONBLOCK
                | if directory { libc::O_DIRECTORY } else { 0 };
            let file = OpenOptions::new()
                .read(true)
                .custom_flags(flags)
                .open(path)
                .ok()?;
            let fd = file.as_raw_fd() as u64;
            if !BUDGET.lock().allows(fd, directory) {
                self.full = true;
                return None;
            }
            let change = libc::kevent64_s {
                ident: fd,
                filter: libc::EVFILT_VNODE,
                flags: libc::EV_ADD | libc::EV_CLEAR,
                fflags: MASK,
                data: 0,
                udata: self.token | if directory { DIRECTORY } else { 0 },
                ext: [0; 2],
            };
            // SAFETY: both descriptors and change are live. With no
            // output slots, registration errors are returned directly and
            // no pending events from earlier registrations are consumed.
            let result = unsafe {
                libc::kevent64(
                    queue.as_raw_fd(),
                    &change,
                    1,
                    null_mut(),
                    0,
                    libc::KEVENT_FLAG_IMMEDIATE,
                    null(),
                )
            };
            // Closing the descriptor removes its knote, including when a
            // walk fails or the Store is closed with events outstanding.
            (result == 0).then_some(file)
        }

        pub(crate) fn add(&mut self, path: &Path) -> bool {
            if let Some(parent) = path.parent().and_then(|p| self.directories.get_mut(p)) {
                parent.members.insert(path, true);
            }
            // The walker calls this before reading the directory.
            let Some(file) = self.register(path, true) else {
                return false;
            };
            if !watched_entry(&file, path).is_some_and(|info| info.is_dir()) {
                return false;
            }
            self.directories.insert(
                path.to_owned(),
                Directory {
                    file,
                    members: Members::default(),
                },
            );
            true
        }

        pub(crate) fn add_file(&mut self, path: &Path, stamp: &str) -> bool {
            let parent = path.parent().and_then(|p| self.directories.get_mut(p));
            let watched = parent.is_some();
            if let Some(parent) = parent {
                parent.members.insert(path, false);
            }
            if self.queue.is_none() || !stamp.ends_with("/1") {
                return false;
            }
            let file = if watched {
                self.register(path, false)
            } else {
                None
            };
            let Some(file) = file else {
                // Membership of unregistered directories is still checked
                // by Observation. Never skip their in-place writes.
                return self.overflow.insert(path, stamp);
            };
            // A writer may have raced the walk before we armed the file.
            // Verify *after* registration, retaining the original stamp
            // for the next exact probe if it no longer matches.
            if !watched_entry(&file, path)
                .is_some_and(|info| info.is_file() && fingerprint(&info) == stamp)
            {
                return false;
            }
            self.files.push(file);
            true
        }

        fn changed(&self, pending: &Pending) -> bool {
            if pending.dirty.contains(&self.token) {
                return true;
            }
            if pending.directories.is_empty() {
                return false;
            }
            self.directories.iter().any(|(path, dir)| {
                if !pending.directories.contains(&(dir.file.as_raw_fd() as u64)) {
                    return false;
                }
                // Do not list a replacement directory through an old watch.
                !watched_entry(&dir.file, path).is_some_and(|info| info.is_dir())
                    || !dir.members.unchanged(path).unwrap_or(false)
            })
        }
    }

    #[test]
    fn forced_overflow_detects_races_replacements_and_missing_files() -> anyhow::Result<()> {
        use std::fs;
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        for i in 0..32 {
            fs::write(root.join(format!("Frame-{i}")), b"one")?;
        }
        let mut monitor = Monitor::default();
        let mut watches = monitor.begin();
        assert!(watches.add(&root));
        watches.full = true; // Exhaust just this subscription, no rlimit changes.
        for i in 0..32 {
            let path = root.join(format!("Frame-{i}"));
            assert!(watches.add_file(&path, &fingerprint(&path.metadata()?)));
        }
        assert!(watches.files.is_empty());
        assert!(!monitor.changes()(&watches).files);
        fs::write(root.join(".replacement"), b"one")?;
        assert!(!monitor.changes()(&watches).files);
        let path = root.join("Frame-31");
        fs::rename(root.join(".replacement"), &path)?;
        assert!(monitor.changes()(&watches).files);
        drop(watches);

        // Lose the directory descriptor too. Sparse fallback must use
        // the walk stamp, even if a writer beat the registration.
        let mut watches = monitor.begin();
        watches.full = true;
        assert!(!watches.add(&root));
        let stamp = fingerprint(&path.metadata()?);
        fs::write(&path, b"longer")?;
        assert!(watches.add_file(&path, &stamp));
        assert!(monitor.changes()(&watches).files);
        drop(watches);
        let mut watches = monitor.begin();
        watches.full = true;
        assert!(!watches.add(&root));
        assert!(watches.add_file(&path, &fingerprint(&path.metadata()?)));
        assert!(!monitor.changes()(&watches).files);
        fs::remove_file(path)?;
        assert!(monitor.changes()(&watches).files);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_replaced_entry_cannot_reuse_the_original_handle() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let folder = temp.path().join("Assets");
        let path = folder.join("Frame.txt");
        fs::create_dir(&folder)?;
        fs::write(&path, "take")?;
        let dir = fs::File::open(&folder)?;
        let file = fs::File::open(&path)?;
        assert!(watched_entry(&dir, &folder).is_some());
        assert!(watched_entry(&file, &path).is_some());
        fs::rename(&folder, temp.path().join(".saved"))?;
        fs::create_dir(&folder)?;
        fs::write(&path, "edit")?;
        assert!(watched_entry(&dir, &folder).is_none());
        assert!(watched_entry(&file, &path).is_none());
        Ok(())
    }

    #[test]
    fn hidden_writes_do_not_reconcile_assets_or_mask_a_rename() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let visible = root.join("Frame.txt");
        fs::write(&visible, b"one")?;
        let mut members = Members::default();
        members.insert(&visible, false);
        for name in [".storybench.json", ".storybench.json.tmp", ".DS_Store"] {
            fs::write(root.join(name), b"hidden")?;
        }
        let staging = root.join(".staging");
        fs::create_dir(&staging)?;
        fs::write(staging.join("frame.mov"), "hidden")?;
        assert!(members.unchanged(root)?);
        fs::rename(&staging, root.join("Gallery"))?;
        assert!(!members.unchanged(root)?);
        fs::rename(root.join("Gallery"), &staging)?;
        assert!(members.unchanged(root)?);
        fs::rename(&visible, root.join("After.txt"))?;
        assert!(!members.unchanged(root)?);
        Ok(())
    }

    #[test]
    fn directory_events_distinguish_replacement_removal_and_unreadable_paths() -> anyhow::Result<()>
    {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("Folder");
        let entry = root.join("Café");
        fs::create_dir(&root)?;
        fs::create_dir(&entry)?;
        let mut members = Members::default();
        // Use the spelling from the walker, including on normalizing volumes.
        let path = fs::read_dir(&root)?.next().unwrap()?.path();
        members.insert(&path, true);
        assert!(members.unchanged(&root)?);
        fs::remove_dir(&entry)?;
        assert!(!members.unchanged(&root)?);
        fs::write(&entry, b"same name")?;
        assert!(!members.unchanged(&root)?);
        fs::remove_file(entry)?;
        fs::remove_dir(&root)?;
        assert!(members.unchanged(&root).is_err());
        Ok(())
    }

    #[test]
    fn coalescing_keeps_both_productions_and_does_not_clear_a_file_edit() {
        let mut pending = Pending::default();
        for _ in 0..1000 {
            pending.record(2 | DIRECTORY, 10, false);
            pending.record(2, 11, false);
            pending.record(4 | DIRECTORY, 12, false);
        }
        assert_eq!(pending.dirty, HashSet::from([2]));
        assert_eq!(pending.directories, HashSet::from([10, 12]));
        pending.record(4 | DIRECTORY, 12, true);
        pending.record(4 | DIRECTORY, 12, false);
        assert_eq!(pending.dirty, HashSet::from([2, 4]));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn edits_before_registration_and_lost_queues_require_verification() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let path = root.join("Frame.txt");
        fs::write(&path, b"one")?;
        let mut monitor = Monitor::default();
        let mut watches = monitor.begin();
        assert!(watches.add(&root));
        let stamp = crate::fingerprint(&path.metadata()?);
        fs::write(&path, b"longer")?;
        assert!(!watches.add_file(&path, &stamp));
        assert!(watches.add_file(&path, &crate::fingerprint(&path.metadata()?)));
        assert!(!monitor.changes()(&watches).files);
        monitor.queue = None;
        assert!(monitor.changes()(&watches).files);
        Ok(())
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn pending_events_do_not_outlive_closed_subscriptions() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let path = root.join("Frame.txt");
        let mut monitor = Monitor::default();
        for _ in 0..32 {
            let mut watches = monitor.begin();
            assert!(watches.add(&root));
            assert!(!monitor.changes()(&watches).files);
            fs::write(&path, b"take")?;
            fs::remove_file(&path)?;
            drop(watches);
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn active_stream_keeps_ordinary_assets_out_of_the_per_read_probes() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let store = crate::Store::new(temp.path())?;
        let project = store.create(&serde_json::json!({"name":"North"}), "user")?;
        let folder = project["folder"].as_str().unwrap();
        let dir = store.root.join(folder).join("Assets/Deep");
        std::fs::create_dir(&dir)?;
        for i in 0..100 {
            std::fs::write(dir.join(format!("Story-{i}.txt")), b"one")?;
        }
        assert_eq!(store.search("Story-", "", "")?["total"], 100);
        store.changes()?;
        let deadline = {
            let state = store.state.lock();
            let observation = &state.index.observed[folder];
            assert!(observation.directories.is_empty());
            assert!(observation.files.is_empty());
            observation.valid_until
        };
        // A rewalk would replace the observation and reset its verification
        // deadline even when every on-disk fingerprint still matched.
        std::fs::write(dir.join(".editor"), b"autosave")?;
        assert_eq!(store.search("Story-", "", "")?["total"], 100);
        store.changes()?;
        assert_eq!(
            store.state.lock().index.observed[folder].valid_until,
            deadline
        );
        Ok(())
    }
}
