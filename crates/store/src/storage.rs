use super::*;
use sha2::{Digest, Sha256};

const SCAN_CHANGED: &str = "Files changed during the scan. Scan again.";
const REVIEW_FIRST: &str = "Review pipeline cleanup first.";
const SCAN_FIRST: &str = "Scan for duplicates first.";
const SELECTION_CHANGED: &str = "The selection changed. Scan again.";

#[derive(Default)]
pub(super) struct Reviews {
    duplicate: Option<(String, Vec<DuplicateGroup>)>,
    cache: Option<(String, Vec<pipeline::CacheItem>)>,
}

#[derive(Clone)]
pub(super) struct ReviewedFile {
    pub(super) path: String,
    pub(super) relative: String,
    pub(super) stamp: String,
    pub(super) member: String,
    pub(super) bytes: u64,
    pub(super) mtime: i128,
}

impl ReviewedFile {
    pub(super) fn open(&self, root: &Path, changed: &str) -> Result<File> {
        let handle = read_nofollow(&root.join(&self.path))?;
        self.verify_handle(&handle, changed)?;
        Ok(handle)
    }

    fn verify_handle(&self, handle: &File, changed: &str) -> Result<()> {
        check!(fingerprint(&fstat(handle)?) == self.stamp, changed, 409);
        Ok(())
    }

    pub(super) fn in_active_folder(&self, active: &HashMap<&str, &str>) -> bool {
        active.get(self.member.as_str()).copied() == self.path.split('/').next()
    }
}

struct DuplicateGroup {
    id: String,
    bytes: u64,
    copies: Vec<ReviewedFile>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scan {
    Measure,
    Duplicates,
    Cache,
}

impl Store {
    pub fn project_storage(&self, id: &str, data: &Value) -> Result<Value> {
        self.project_storage_with_cancel(id, data, &|| false)
    }

    /// Poll the client cancellation callback during disk scans.
    pub fn project_storage_with_cancel(
        &self,
        id: &str,
        data: &Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        let action = s(&data["action"]);
        let selected = rows(&data["selected"]);
        if action == "clear-cache" {
            return self.run(|root| {
                let (_, items) = {
                    let mut state = self.state.lock();
                    let review = &mut state.reviews.cache;
                    check!(
                        review.as_ref().is_some_and(|(owner, _)| owner == id),
                        REVIEW_FIRST,
                        409
                    );
                    review.take().expect("review was checked")
                };
                pipeline::clear_caches(root, &inventory(root, id)?, &items, selected)
            });
        }

        let members = self.run(|root| inventory(root, id))?;
        match action {
            "review-cache" => {
                let files = inspect(&self.root, &members, Scan::Cache, cancelled)?.files;
                let items = pipeline::review_caches(&self.root, &files, &members, cancelled)?;
                check_cancelled(cancelled)?;
                let response = json!({"items": items.iter().map(pipeline::CacheItem::public).collect::<Vec<_>>()});
                self.state.lock().reviews.cache = Some((id.into(), items));
                Ok(response)
            }
            "deduplicate" => self.deduplicate(id, &members, selected),
            "measure" | "scan" => {
                let scan = if action == "scan" {
                    Scan::Duplicates
                } else {
                    Scan::Measure
                };
                let report = inspect(&self.root, &members, scan, cancelled)?;
                let groups = find_duplicates(&self.root, report.by_size, cancelled)?;
                let supported = sharing_supported(&self.root)?;
                check_cancelled(cancelled)?;
                let totals: Map<_, _> = report
                    .totals
                    .into_iter()
                    .map(|(kind, bytes)| (kind.into(), Value::from(bytes)))
                    .collect();
                let response = json!({
                    "folders": report.folders,
                    "totals": totals,
                    "skipped": report.skipped,
                    "supported": supported,
                    "groups": groups.iter().map(|g| json!({
                        "id": g.id, "bytes": g.bytes,
                        "paths": g.copies.iter().map(|file| &file.path).collect::<Vec<_>>(),
                    })).collect::<Vec<_>>(),
                });
                if scan == Scan::Duplicates && supported {
                    self.state.lock().reviews.duplicate = Some((id.into(), groups));
                }
                Ok(response)
            }
            _ => Err(error(400, "Choose a storage action.")),
        }
    }

    fn deduplicate(&self, id: &str, members: &[Value], selected: &[Value]) -> Result<Value> {
        let groups = {
            let mut state = self.state.lock();
            let review = &mut state.reviews.duplicate;
            let Some((_, groups)) = review.as_ref().filter(|(owner, _)| owner == id) else {
                return Err(error(409, SCAN_FIRST));
            };
            check!(!selected.is_empty(), SCAN_FIRST, 409);
            let wanted: HashSet<_> = selected.iter().filter_map(Value::as_str).collect();
            let active = active_folders(members);
            let mut matches = groups
                .iter()
                .filter(|group| wanted.contains(group.id.as_str()));
            check!(
                matches.clone().count() == selected.len()
                    && matches.all(|g| g.copies.iter().all(|f| f.in_active_folder(&active))),
                SELECTION_CHANGED,
                409
            );
            let (_, mut groups) = review.take().expect("review was checked");
            groups.retain(|group| wanted.contains(group.id.as_str()));
            groups
        };
        share_blocks(&self.root, &groups)
    }
}

fn inventory(root: &Path, id: &str) -> Result<Vec<Value>> {
    let owner = project_for(root, id, false)?;
    check!(
        yes(&owner["projectOnly"]) && !yes(&owner["retired"]),
        "Choose an active project."
    );
    retirement::project_members(&owner, &manifest::read_projects(root, &mut Vec::new())?)
}

pub(super) fn active_folders(members: &[Value]) -> HashMap<&str, &str> {
    members
        .iter()
        .filter(|p| !yes(&p["retired"]))
        .map(|p| (s(&p["id"]), s(&p["folder"])))
        .collect()
}

pub(super) fn check_cancelled(cancelled: &dyn Fn() -> bool) -> Result<()> {
    check!(!cancelled(), "This operation was aborted", 499);
    Ok(())
}

pub(super) fn digest(
    root: &Path,
    file: &ReviewedFile,
    cancelled: &dyn Fn() -> bool,
) -> Result<String> {
    check_cancelled(cancelled)?;
    let mut handle = file.open(root, SCAN_CHANGED)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        check_cancelled(cancelled)?;
        match handle.read(&mut buffer) {
            Ok(0) => break,
            Ok(bytes) => hash.update(&buffer[..bytes]),
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err.into()),
        }
    }
    file.verify_handle(&handle, SCAN_CHANGED)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn category(name: &str) -> &'static str {
    match name {
        "Source" => "Source",
        "Assets" => "Assets",
        "Drafts" => "Drafts",
        "Release" => "Releases",
        "Work" => "Work",
        ".pipeline" | "Pipeline" => "Video pipeline",
        ".storybench-video" => "Video editing",
        _ => "Other",
    }
}

#[derive(Default)]
struct Inspection {
    folders: Vec<Value>,
    totals: IndexMap<&'static str, u64>,
    files: Vec<ReviewedFile>,
    by_size: IndexMap<u64, Vec<ReviewedFile>>,
    skipped: u64,
}

struct FolderScan<'a> {
    root: &'a Path,
    mounts: &'a HashSet<PathBuf>,
    device: u64,
    action: Scan,
    cancelled: &'a dyn Fn() -> bool,
    report: &'a mut Inspection,
    folder: &'a str,
    member: &'a str,
    retired: bool,
    bytes: u64,
    files: u64,
}

impl FolderScan<'_> {
    fn visit(&mut self, path: String, kind: Option<&'static str>) -> Result<()> {
        check_cancelled(self.cancelled)?;
        let target = self.root.join(&path);
        let info = stat(&target)?;
        if identity(&info).0 != self.device || self.mounts.contains(&target) || info.is_symlink() {
            self.report.skipped += 1;
            return Ok(());
        }
        if info.is_dir() {
            let names = entries(&target)?;
            if kind.is_some()
                && names
                    .iter()
                    .any(|name| matches!(name.as_str(), MANIFEST | ".storybench"))
            {
                self.report.skipped += 1;
                return Ok(());
            }
            for name in names {
                self.visit(
                    format!("{path}/{name}"),
                    Some(kind.unwrap_or_else(|| category(&name))),
                )?;
            }
        } else if info.is_file() {
            let bytes = info.len();
            self.bytes += bytes;
            self.files += 1;
            let kind = kind.unwrap_or("Other");
            *self.report.totals.entry(kind).or_default() += bytes;
            if self.retired || kind == "Other" || bytes == 0 || links(&info) != 1 {
                return Ok(());
            }
            let candidates = match self.action {
                Scan::Cache => &mut self.report.files,
                Scan::Duplicates if kind != "Video editing" => {
                    self.report.by_size.entry(bytes).or_default()
                }
                _ => return Ok(()),
            };
            candidates.push(ReviewedFile {
                relative: path[self.folder.len() + 1..].into(),
                path,
                stamp: fingerprint(&info),
                member: self.member.into(),
                bytes,
                mtime: mtime(&info),
            });
        }
        Ok(())
    }
}

fn inspect(
    root: &Path,
    members: &[Value],
    action: Scan,
    cancelled: &dyn Fn() -> bool,
) -> Result<Inspection> {
    let mounts = retirement::mount_points()?;
    let device = identity(&stat(root)?).0;
    let mut report = Inspection::default();
    for member in members {
        let folder = s(&member["folder"]);
        let retired = yes(&member["retired"]);
        let mut scan = FolderScan {
            root,
            mounts: &mounts,
            device,
            action,
            cancelled,
            report: &mut report,
            folder,
            member: s(&member["id"]),
            retired,
            bytes: 0,
            files: 0,
        };
        scan.visit(folder.into(), None)?;
        let row =
            json!({"folder": folder, "bytes": scan.bytes, "files": scan.files, "retired": retired});
        report.folders.push(row);
    }
    Ok(report)
}

fn find_duplicates(
    root: &Path,
    by_size: IndexMap<u64, Vec<ReviewedFile>>,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<DuplicateGroup>> {
    let mut groups = Vec::new();
    for (bytes, files) in by_size.into_iter().filter(|(_, files)| files.len() > 1) {
        let mut matches: IndexMap<_, Vec<_>> = IndexMap::new();
        for file in files {
            matches
                .entry(digest(root, &file, cancelled)?)
                .or_default()
                .push(file);
        }
        for copies in matches.into_values().filter(|copies| copies.len() > 1) {
            groups.push(DuplicateGroup {
                id: uuid(),
                bytes: bytes * (copies.len() as u64 - 1),
                copies,
            });
        }
    }
    groups.sort_by_key(|group| std::cmp::Reverse(group.bytes));
    Ok(groups)
}

#[cfg(target_os = "linux")]
use linux::{share_blocks, sharing_supported};

#[cfg(not(target_os = "linux"))]
fn sharing_supported(_root: &Path) -> Result<bool> {
    Ok(false)
}

#[cfg(not(target_os = "linux"))]
fn share_blocks(_root: &Path, _groups: &[DuplicateGroup]) -> Result<Value> {
    Err(error(409, SCAN_FIRST))
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::{
        ffi::CString,
        mem::{MaybeUninit, size_of},
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{ffi::OsStrExt, fs::OpenOptionsExt},
        },
    };

    // Linux fs.h file_dedupe_range followed by one file_dedupe_range_info.
    const FIDEDUPERANGE: libc::Ioctl = 0xc0189436_u32 as libc::Ioctl;
    const CHUNK: u64 = 16 * 1024 * 1024;
    const SHARE_FAILED: &str = "Could not share storage. Check disk permissions and scan again.";

    #[repr(C)]
    struct Range {
        src_offset: u64,
        src_length: u64,
        dest_count: u16,
        reserved1: u16,
        reserved2: u32,
        dest_fd: i64,
        dest_offset: u64,
        bytes_deduped: u64,
        status: i32,
        reserved: u32,
    }

    const _: () = assert!(size_of::<Range>() == 56);

    pub(super) fn sharing_supported(root: &Path) -> Result<bool> {
        let path = CString::new(root.as_os_str().as_bytes())?;
        let mut info = MaybeUninit::<libc::statfs>::uninit();
        // SAFETY: path is a C string and info is writable for a statfs result.
        if unsafe { libc::statfs(path.as_ptr(), info.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error().into());
        }
        // SAFETY: statfs initialized the result on success.
        Ok(unsafe { info.assume_init() }.f_type == libc::BTRFS_SUPER_MAGIC)
    }

    pub(super) fn share_blocks(root: &Path, groups: &[DuplicateGroup]) -> Result<Value> {
        let root = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY)
            .open(root)
            .map_err(|_| error(400, SHARE_FAILED))?;
        let mut processed = 0;
        let mut skipped = 0;
        for group in groups {
            if let Some((source, copies)) = group.copies.split_first() {
                for copy in copies {
                    if share(&root, source, copy).unwrap_or(false) {
                        processed += 1;
                    } else {
                        skipped += 1;
                    }
                }
            }
        }
        Ok(json!({"processed": processed, "skipped": skipped}))
    }

    fn open_at(dir: &File, name: &str, flags: i32) -> io::Result<File> {
        let name = CString::new(name)?;
        // SAFETY: dir stays open and name stays valid during the call. The
        // flags open an existing entry and therefore require no mode argument.
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                name.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the successful call returned a new descriptor owned here.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn reviewed_file(root: &File, reviewed: &ReviewedFile, access: i32) -> Result<(File, u64)> {
        let mut parts = reviewed.path.split('/').peekable();
        let mut directory = None;
        while let Some(name) = parts.next() {
            check!(!matches!(name, "" | "." | ".."), "Invalid path");
            let parent = directory.as_ref().unwrap_or(root);
            if parts.peek().is_some() {
                directory = Some(open_at(parent, name, libc::O_RDONLY | libc::O_DIRECTORY)?);
            } else {
                let handle = open_at(parent, name, access | libc::O_NONBLOCK)?;
                let info = fstat(&handle)?;
                check!(
                    info.is_file() && links(&info) == 1 && fingerprint(&info) == reviewed.stamp,
                    "File changed"
                );
                return Ok((handle, info.len()));
            }
        }
        Err(error(400, "Invalid path"))
    }

    fn share(root: &File, source: &ReviewedFile, copy: &ReviewedFile) -> Result<bool> {
        let (source, size) = reviewed_file(root, source, libc::O_RDONLY)?;
        let (target, length) = reviewed_file(root, copy, libc::O_RDWR)?;
        if length != size {
            return Ok(false);
        }
        let mut offset = 0;
        while offset < size {
            let mut request = Range {
                src_offset: offset,
                src_length: (size - offset).min(CHUNK),
                dest_count: 1,
                reserved1: 0,
                reserved2: 0,
                dest_fd: i64::from(target.as_raw_fd()),
                dest_offset: offset,
                bytes_deduped: 0,
                status: 0,
                reserved: 0,
            };
            // SAFETY: both descriptors stay open. The C layout holds the
            // request and its one destination; the kernel compares the bytes.
            let result = unsafe { libc::ioctl(source.as_raw_fd(), FIDEDUPERANGE, &mut request) };
            if result != 0 || request.status != 0 || request.bytes_deduped == 0 {
                return Ok(false);
            }
            offset += request.bytes_deduped;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, fs::FileTimes, time::UNIX_EPOCH};

    #[test]
    fn digest_checks_cancellation_and_detects_a_change_after_open() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let path = root.join("file");
        let bytes = vec![b'a'; 128 * 1024];
        fs::write(&path, &bytes)?;
        let info = stat(&path)?;
        let file = ReviewedFile {
            path: "file".into(),
            relative: "file".into(),
            member: "project".into(),
            stamp: fingerprint(&info),
            bytes: info.len(),
            mtime: mtime(&info),
        };

        let step = Cell::new(0);
        let err = digest(root, &file, &|| {
            step.set(step.get() + 1);
            step.get() == 3
        })
        .unwrap_err();
        assert_eq!(storybench_core::status(&err), 499);
        assert_eq!(digest(root, &file, &|| false)?, sha256(&bytes));

        let step = Cell::new(0);
        let err = digest(root, &file, &|| {
            step.set(step.get() + 1);
            if step.get() == 3 {
                // Change the open file after its initial fingerprint check.
                let mut handle = File::options().write(true).open(&path).unwrap();
                handle.write_all(b"b").unwrap();
                handle
                    .set_times(FileTimes::new().set_modified(UNIX_EPOCH))
                    .unwrap();
            }
            false
        })
        .unwrap_err();
        assert_eq!(storybench_core::status(&err), 409);
        assert_eq!(err.to_string(), SCAN_CHANGED);
        Ok(())
    }

    #[test]
    fn cancelled_walk_produces_no_report() -> Result<()> {
        let temp = tempfile::tempdir()?;
        fs::create_dir_all(temp.path().join("project/Source"))?;
        fs::write(temp.path().join("project/Source/example.bin"), b"example")?;
        let calls = Cell::new(0);
        let members = [json!({"id":"project", "folder":"project"})];
        let result = inspect(temp.path(), &members, Scan::Cache, &|| {
            calls.set(calls.get() + 1);
            calls.get() == 3
        });
        assert_eq!(storybench_core::status(&result.err().unwrap()), 499);
        Ok(())
    }
}
