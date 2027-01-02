use super::{Changes, windows_events};
use parking_lot::Mutex;
use std::{
    cell::UnsafeCell,
    fs::{File, OpenOptions},
    io,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
    },
    path::{Path, PathBuf},
    ptr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use storybench_core::windows_file::{file_identity, handle_identity};

const FILE_LIST_DIRECTORY: u32 = 1;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
// Match fs.watch: file and directory names, attributes, size, last write,
// creation time and security descriptor changes. Exclude last access.
const FILTER: u32 = 0x15f;
const FILE_NOTIFY_CHANGE_DIR_NAME: u32 = 2;
const ERROR_IO_INCOMPLETE: i32 = 996;
const MAX_WATCHES: usize = 4096;

#[derive(Default)]
#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: [u32; 2],
    event: isize,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateEventW(
        security: *const std::ffi::c_void,
        manual: i32,
        initial: i32,
        name: *const u16,
    ) -> RawHandle;
    fn ReadDirectoryChangesW(
        directory: RawHandle,
        buffer: *mut u8,
        size: u32,
        subtree: i32,
        filter: u32,
        returned: *mut u32,
        request: *mut Overlapped,
        callback: *const std::ffi::c_void,
    ) -> i32;
    fn GetOverlappedResult(
        directory: RawHandle,
        request: *const Overlapped,
        transferred: *mut u32,
        wait: i32,
    ) -> i32;
    fn CancelIoEx(directory: RawHandle, request: *const Overlapped) -> i32;
}

#[repr(C, align(4))]
struct Buffer([u8; 4096]);

struct InventoryRoot {
    path: PathBuf,
    identity: (u64, u64),
}

struct Directory {
    file: File,
    inventory: Option<InventoryRoot>,
    event: OwnedHandle,
    // Both allocations stay at fixed addresses across moves of the watcher.
    // Only the kernel accesses their contents until completion.
    request: Box<UnsafeCell<Overlapped>>,
    buffer: Box<UnsafeCell<Buffer>>,
    pending: bool,
}

impl Directory {
    fn open(path: &Path, subtree: bool) -> Option<Self> {
        // Keep OpenOptions' default read/write/delete sharing. This lets
        // other processes rename the directory we opened, but an open
        // descendant would still prevent renaming an ancestor on Windows.
        let access = if subtree {
            FILE_LIST_DIRECTORY
        } else {
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES
        };
        let file = OpenOptions::new()
            .access_mode(access)
            .custom_flags(
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OVERLAPPED,
            )
            .open(path)
            .ok()?;
        // Bind the inventory to the actual notification handle. A second
        // lookup by path here could already refer to a replacement.
        let inventory = if subtree {
            None
        } else {
            let id = handle_identity(&file).ok()?;
            Some(InventoryRoot {
                path: path.to_owned(),
                identity: (id.dev, id.ino),
            })
        };
        // SAFETY: unnamed, initially clear manual-reset event owned by this read.
        let event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
        if event.is_null() {
            return None;
        }
        let mut dir = Self {
            file,
            inventory,
            // SAFETY: CreateEventW returned a new, non-null handle.
            event: unsafe { OwnedHandle::from_raw_handle(event) },
            request: Box::default(),
            buffer: Box::new(UnsafeCell::new(Buffer([0; 4096]))),
            pending: false,
        };
        dir.arm()?;
        Some(dir)
    }

    fn arm(&mut self) -> Option<()> {
        debug_assert!(!self.pending);
        let subtree = self.inventory.is_none();
        *self.request.get_mut() = Overlapped {
            event: self.event.as_raw_handle() as isize,
            ..Default::default()
        };
        // SAFETY: the aligned buffer, request and handles live until completion,
        // including cancellation in Drop. No callback.
        self.pending = unsafe {
            ReadDirectoryChangesW(
                self.file.as_raw_handle(),
                self.buffer.get().cast(),
                size_of::<Buffer>() as u32,
                subtree.into(),
                if subtree {
                    FILTER
                } else {
                    FILE_NOTIFY_CHANGE_DIR_NAME
                },
                ptr::null_mut(),
                self.request.get(),
                ptr::null(),
            ) != 0
        };
        self.pending.then_some(())
    }

    fn poll(&mut self, changes: &mut Changes) -> Option<()> {
        // A renamed workspace can keep a pending read forever on the old
        // directory. Check only the workspace path, even on a quiet poll.
        if let Some(root) = &self.inventory {
            let current = file_identity(&root.path).ok()?;
            if (current.dev, current.ino) != root.identity {
                return None;
            }
        }
        // Windows buffers subsequent changes on the directory handle between
        // reads. Drain them now: a hidden batch can precede a visible edit.
        // Continuous churn, lost records and failed reads all force a walk.
        for _ in 0..16 {
            if !self.pending {
                return None;
            }
            let mut size = 0;
            // SAFETY: query this live request without blocking the workspace.
            let done = unsafe {
                GetOverlappedResult(self.file.as_raw_handle(), self.request.get(), &mut size, 0)
            };
            if done == 0 && io::Error::last_os_error().raw_os_error() == Some(ERROR_IO_INCOMPLETE) {
                return Some(());
            }
            self.pending = false;
            if done == 0 {
                return None;
            }
            windows_events::accumulate(self.buffer.get_mut().0.get(..size as usize)?, changes)?;
            self.arm()?;
        }
        None
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        if self.pending {
            let mut size = 0;
            // SAFETY: cancellation may race completion and is asynchronous.
            // Join the read before freeing any memory or closing either handle.
            unsafe {
                CancelIoEx(self.file.as_raw_handle(), self.request.get());
                GetOverlappedResult(self.file.as_raw_handle(), self.request.get(), &mut size, 1);
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Monitor {
    active: Arc<AtomicUsize>,
}

#[derive(Default)]
pub(crate) struct Watches {
    active: Option<Arc<AtomicUsize>>,
    root: Option<PathBuf>,
    directory: Option<Mutex<Directory>>,
}

impl Monitor {
    pub(crate) fn begin(&mut self) -> Watches {
        Watches {
            active: Some(self.active.clone()),
            root: None,
            directory: None,
        }
    }

    pub(crate) fn changes(&mut self) -> impl Fn(&Watches) -> Changes + use<> {
        |watches| {
            let mut changes = Changes::default();
            if let Some(directory) = &watches.directory
                && directory.lock().poll(&mut changes).is_none()
            {
                changes.files = true;
                changes.manifest = true;
            }
            changes
        }
    }
}

impl Watches {
    pub(crate) fn add(&mut self, path: &Path) -> bool {
        #[cfg(test)]
        tests::VISITS.with(|count| count.set(count.get() + 1));

        // The walker visits the production root first. Arm one subtree read
        // before enumeration. If that fails, keep the entire tree on the
        // fingerprint fallback instead of pinning the first accessible child.
        let root = self.root.get_or_insert_with(|| path.to_owned());
        if path != root {
            return self.directory.is_some() && path.starts_with(root);
        }
        self.register(path, true)
    }

    // A subtree read does not report a move of its own root. Watch just
    // the workspace's immediate directory names for inventory changes.
    pub(crate) fn add_inventory(&mut self, path: &Path) -> bool {
        self.register(path, false)
    }

    fn register(&mut self, path: &Path, subtree: bool) -> bool {
        if self.directory.is_some() {
            return true;
        }
        // The workspace lock serializes registration. On exhaustion use the
        // walker's existing directory and file fingerprint fallback.
        let Some(active) = &self.active else {
            return false;
        };
        if active.load(Ordering::Relaxed) >= MAX_WATCHES {
            return false;
        }
        let Some(directory) = Directory::open(path, subtree) else {
            return false;
        };
        self.directory = Some(Mutex::new(directory));
        active.fetch_add(1, Ordering::Relaxed);
        true
    }
}

impl Drop for Watches {
    fn drop(&mut self) {
        if let Some(active) = &self.active
            && self.directory.is_some()
        {
            active.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    use anyhow::Context;
    use serde_json::json;
    use std::{cell::Cell, fs};

    thread_local! {
        // The walker calls add once per visited directory, before listing it.
        pub(super) static VISITS: Cell<usize> = const { Cell::new(0) };
    }

    #[test]
    fn windows_watch_workspace_swap_updates_first_catalog_and_search() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("Workspace");
        // Independent readers so neither request warms the other's inventory.
        let catalog = Store::new(&root)?;
        let search = Store::new(&root)?;
        for reader in [&catalog, &search] {
            assert_eq!(reader.catalog("")?["projects"], json!([]));
            assert!(reader.state.lock().index.inventory.is_some());
        }

        let staged = temp.path().join("Replacement");
        let replacement = Store::new(&staged)?;
        let project = replacement.create(&json!({"name": "North"}), "user")?;
        let base = staged.join(project["folder"].as_str().unwrap());
        fs::write(base.join("Assets/Frame.txt"), "one")?;
        replacement.close();

        // Neither rename modifies the contents of the watched directory.
        fs::rename(&root, temp.path().join("Previous"))?;
        fs::rename(staged, &root)?;
        assert_eq!(catalog.catalog("")?["projects"][0]["id"], project["id"]);
        let found = search.search("frame.txt", "", "")?;
        assert_eq!(found["total"], 1);
        assert_eq!(found["items"][0]["projectName"], "North");
        for reader in [&catalog, &search] {
            let active = reader.state.lock().index.monitor.active.clone();
            assert_eq!(active.load(Ordering::Relaxed), 2);
            reader.close();
            assert_eq!(active.load(Ordering::Relaxed), 0);
        }
        temp.close()?;
        Ok(())
    }

    #[test]
    fn windows_watch_manifest_and_journal_do_not_repeat_the_walk() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let project = store.create(&json!({"name": "North"}), "user")?;
        let base = store.root.join(project["folder"].as_str().unwrap());
        let file = base.join("Assets/Frame.txt");
        fs::write(&file, "one")?;
        VISITS.set(0);
        let before = store.catalog("")?;
        let walk = VISITS.replace(0);
        assert!(walk >= 2);
        {
            let state = store.state.lock();
            let index = &state.index;
            // The whole walk must be covered without probing descendants.
            assert!(index.inventory.is_some());
            assert_eq!(index.monitor.active.load(Ordering::Relaxed), 2);
            let observed = &index.observed[project["folder"].as_str().unwrap()];
            assert!(observed.directories.is_empty() && observed.files.is_empty());
        }

        fs::write(&file, "longer")?;
        let after = store.catalog("")?;
        assert_eq!(after["projects"][0]["stats"]["bytes"], 6);
        assert_eq!(
            after["projects"][0]["revision"],
            before["projects"][0]["revision"].as_u64().unwrap() + 1
        );
        assert_eq!(VISITS.replace(0), walk);
        assert_eq!(store.catalog("")?, after);
        store.changes_since(None)?;
        assert_eq!(store.catalog("")?, after);
        assert_eq!(VISITS.get(), 0, "metadata alone reopened the production");
        store.close();
        temp.close()?;
        Ok(())
    }

    #[test]
    fn windows_watch_allows_live_moves_of_both_subtrees_and_productions() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let production = temp.path().join("North");
        let assets = production.join("Assets");
        let deep = assets.join("Deep");
        fs::create_dir_all(&deep)?;
        fs::write(deep.join("Clip.txt"), "one")?;

        // Exercise the outstanding native reads directly, without the
        // inventory listing or any file fingerprints to recover a miss.
        let mut monitor = Monitor::default();
        let mut inventory = monitor.begin();
        assert!(inventory.add_inventory(temp.path()));
        let mut tree = monitor.begin();
        for path in [&production, &assets, &deep] {
            assert!(tree.add(path));
        }
        assert_eq!(monitor.active.load(Ordering::Relaxed), 2);
        let poll = monitor.changes();
        let moved = production.join("Archive");
        fs::rename(&assets, &moved).context("move parent of watched Deep directory")?;
        let event = poll(&tree);
        assert!(event.files && !event.manifest);
        assert!(!poll(&inventory).files);
        fs::write(moved.join("Deep/Clip.txt"), "second")?;
        let event = poll(&tree);
        assert!(event.files && !event.manifest);

        fs::rename(&production, temp.path().join("South"))
            .context("move production with a pending subtree read")?;
        let event = poll(&inventory);
        assert!(event.files && !event.manifest);
        drop(tree);
        drop(inventory);
        assert_eq!(monitor.active.load(Ordering::Relaxed), 0);
        temp.close()?;
        Ok(())
    }

    #[test]
    fn windows_watch_limit_falls_back_and_drop_releases_capacity() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let store = Store::new(temp.path())?;
        let project = store.create(&json!({"name": "North"}), "user")?;
        let base = store.root.join(project["folder"].as_str().unwrap());
        let file = base.join("Assets/Frame.txt");
        fs::write(&file, "one")?;
        let (mut first, mut second) = {
            let mut state = store.state.lock();
            let monitor = &mut state.index.monitor;
            monitor.active.store(MAX_WATCHES - 1, Ordering::Relaxed);
            (monitor.begin(), monitor.begin())
        };
        assert!(first.add(temp.path()));
        assert!(!second.add(temp.path()));
        store.catalog("")?;
        fs::write(&file, "longer")?;
        assert_eq!(store.catalog("")?["projects"][0]["stats"]["bytes"], 6);
        drop(first);
        // A failed root registration must not acquire a descendant even if
        // capacity returns halfway through the walk.
        assert!(!second.add(&temp.path().join(project["folder"].as_str().unwrap())));
        assert!(second.add(temp.path()));
        drop(second);
        store.close();
        temp.close()?;
        Ok(())
    }
}
