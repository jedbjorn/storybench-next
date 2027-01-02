//! Watches attached by the same walker that discovers files. Windows uses
//! one subtree subscription per production so descendants remain movable.
//! Poll synchronously under the workspace lock. No debounce, worker thread,
//! callback racing the first request, or traversal of notification paths.
pub(super) use platform::{Monitor, Watches};

#[derive(Default)]
pub(super) struct Changes {
    pub files: bool,
    pub manifest: bool,
}

#[cfg(target_os = "linux")]
mod platform {
    use super::Changes;
    use std::{
        collections::HashSet,
        ffi::CString,
        fs::File,
        io::{self, Read},
        mem::size_of,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::ffi::OsStrExt,
        },
        path::Path,
        sync::Arc,
    };

    #[derive(Default)]
    pub(crate) struct Monitor {
        file: Option<Arc<File>>,
    }

    #[derive(Default)]
    pub(crate) struct Watches {
        file: Option<Arc<File>>,
        handles: Vec<i32>,
    }

    const MASK: u32 = libc::IN_ONLYDIR
        | libc::IN_DONT_FOLLOW
        | libc::IN_MASK_CREATE
        | libc::IN_MODIFY
        | libc::IN_ATTRIB
        | libc::IN_CLOSE_WRITE
        | libc::IN_CREATE
        | libc::IN_DELETE
        | libc::IN_MOVED_FROM
        | libc::IN_MOVED_TO
        | libc::IN_DELETE_SELF
        | libc::IN_MOVE_SELF;

    impl Monitor {
        pub(crate) fn begin(&mut self) -> Watches {
            if self.file.is_none() {
                // SAFETY: inotify_init1 takes only flags. The File owns the
                // newly returned descriptor on success.
                let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
                if fd >= 0 {
                    self.file = Some(Arc::new(unsafe { File::from_raw_fd(fd) }));
                }
            }
            Watches {
                file: self.file.clone(),
                handles: Vec::new(),
            }
        }

        pub(crate) fn changes(&mut self) -> impl Fn(&Watches) -> Changes + use<> {
            let mut dirty = HashSet::new();
            let mut metadata = HashSet::new();
            if let Some(file) = &self.file
                && drain(file, &mut dirty, &mut metadata).is_err()
            {
                // Losing the queue loses the proof of freshness for every
                // directory. Drop this generation and resubscribe on scan.
                self.file = None;
            }
            let generation = self.file.clone();
            move |watches| {
                let Some(file) = &watches.file else {
                    return Changes::default();
                };
                let touched = |set: &HashSet<i32>| {
                    !set.is_empty() && watches.handles.iter().any(|wd| set.contains(wd))
                };
                Changes {
                    files: generation
                        .as_ref()
                        .is_none_or(|current| !Arc::ptr_eq(file, current))
                        || touched(&dirty),
                    manifest: touched(&metadata),
                }
            }
        }
    }

    fn drain(
        mut file: &File,
        dirty: &mut HashSet<i32>,
        metadata: &mut HashSet<i32>,
    ) -> io::Result<()> {
        let mut buffer = [0_u8; 16384];
        let header = size_of::<libc::inotify_event>();
        loop {
            let size = match file.read(&mut buffer) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(size) => size,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => return Ok(()),
                Err(err) => return Err(err),
            };
            let mut rest = &buffer[..size];
            while !rest.is_empty() {
                if rest.len() < header {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                // SAFETY: the complete fixed-size kernel header is in rest.
                // The byte buffer need not be aligned for inotify_event.
                let event = unsafe { rest.as_ptr().cast::<libc::inotify_event>().read_unaligned() };
                let end = header + event.len as usize;
                if event.mask & libc::IN_Q_OVERFLOW != 0 || end > rest.len() {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                // Manifest versions are checked independently. In particular
                // our own atomic metadata replacement must not rescan assets.
                let name = &rest[header..end];
                if name.starts_with(b".storybench.json\0") {
                    metadata.insert(event.wd);
                } else if !name.starts_with(b".") {
                    dirty.insert(event.wd);
                }
                rest = &rest[end..];
            }
        }
    }

    impl Watches {
        pub(crate) fn add(&mut self, path: &Path) -> bool {
            let Some(file) = &self.file else { return false };
            let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
                return false;
            };
            // SAFETY: both the descriptor and terminated path outlive the call.
            // IN_MASK_CREATE prevents sharing an existing watch via an alias.
            let wd = unsafe { libc::inotify_add_watch(file.as_raw_fd(), path.as_ptr(), MASK) };
            if wd < 0 {
                return false;
            }
            self.handles.push(wd);
            true
        }
    }

    impl Drop for Watches {
        fn drop(&mut self) {
            if let Some(file) = &self.file {
                for &wd in &self.handles {
                    // SAFETY: file is still owned. Deletion or unmount may
                    // already have removed this mark.
                    unsafe { libc::inotify_rm_watch(file.as_raw_fd(), wd) };
                }
            }
        }
    }
}

#[cfg(any(windows, test))]
#[path = "watch_windows_events.rs"]
mod windows_events;

#[cfg(windows)]
#[path = "watch_windows.rs"]
mod platform;

#[cfg(any(target_os = "macos", test))]
#[path = "watch_macos.rs"]
mod macos;

#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
mod platform {
    use super::Changes;
    use std::path::Path;
    #[derive(Default)]
    pub(crate) struct Monitor;
    #[derive(Default)]
    pub(crate) struct Watches;
    impl Monitor {
        pub(crate) fn begin(&mut self) -> Watches {
            Watches
        }
        pub(crate) fn changes(&mut self) -> impl Fn(&Watches) -> Changes + use<> {
            |_| Changes::default()
        }
    }
    impl Watches {
        pub(crate) fn add(&mut self, _: &Path) -> bool {
            false
        }
    }
}
