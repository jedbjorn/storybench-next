use super::*;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const MAX_FILES: usize = 500;
const STAGE_AGE: i64 = 6 * 3_600_000;

type Identity = (u64, u64);
struct Source {
    path: PathBuf,
    sub: String,
    top: Option<PathBuf>,
    size: u64,
    stamp: String,
    removable: bool,
    id: Identity,
    mtime: i128,
}
struct Plan {
    workspace: Identity,
    limit: usize,
    items: IndexMap<Identity, Source>,
    skipped: Vec<Value>,
    bytes: u64,
}
fn lineage(start: &Path) -> Result<HashSet<Identity>> {
    let mut keys = HashSet::new();
    for dir in start.ancestors() {
        #[cfg(unix)]
        let result = fs::metadata(dir);
        #[cfg(windows)]
        let result = fs::canonicalize(dir).and_then(|path| stat(&path));
        match result {
            Ok(info) => {
                keys.insert(identity(&info));
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => (),
            Err(err) => return Err(err.into()),
        }
    }
    Ok(keys)
}

#[cfg(unix)]
fn unsafe_folder(info: &Metadata) -> Option<&'static str> {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: these getters have no preconditions or side effects.
    let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
    let sticky = info.mode() & 0o1000 != 0;
    let private = uid == gid && info.gid() == gid;
    if !sticky && info.mode() & 0o002 != 0 {
        return Some("writable by others");
    }
    if !sticky && !private && info.mode() & 0o020 != 0 {
        return Some("writable by its group");
    }
    if info.uid() != uid && info.uid() != 0 {
        return Some("owned by another user");
    }
    None
}
#[cfg(not(unix))]
fn unsafe_folder(_: &Metadata) -> Option<&'static str> {
    None
}

fn check_folder(path: &Path, info: &Metadata) -> Result<()> {
    if let Some(reason) = unsafe_folder(info) {
        return Err(error(
            400,
            format!("Unsafe folder · {} is {reason}", path.display()),
        ));
    }
    Ok(())
}
fn source_file(path: PathBuf, info: &Info, sub: String, top: Option<&Path>) -> Result<Source> {
    check!(
        info.is_file(),
        format!("Import regular files or folders only · {}", path.display())
    );
    check!(
        links(info) == 1,
        format!("File has other hard links · {}", path.display())
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: getuid reads the current process uid.
        check!(
            info.uid() == unsafe { libc::getuid() },
            format!("You do not own {}", path.display())
        );
    }
    relative_path(&sub)?;
    file_name(basename(&sub))?;
    let removable = path.parent().is_some_and(writable);
    Ok(Source {
        path,
        sub,
        top: top.map(Path::to_owned),
        size: info.len(),
        stamp: fingerprint(info),
        removable,
        id: identity(info),
        mtime: mtime(info),
    })
}
impl Plan {
    fn new(root: &Path, paths: &Value, limit: usize) -> Result<Self> {
        check!(!rows(paths).is_empty(), "Choose files to import.");
        let workspace = identity(&stat(root)?);
        let above_workspace = lineage(root)?;
        let above_home = std::env::home_dir()
            .as_deref()
            .map(lineage)
            .transpose()?
            .unwrap_or_default();
        let mut plan = Self {
            workspace,
            limit,
            items: IndexMap::new(),
            skipped: Vec::new(),
            bytes: 0,
        };
        for path in rows(paths) {
            let path = Path::new(s(path));
            check!(path.is_absolute(), "Use absolute local paths.");
            let path = storybench_core::root_path(Some(path));
            check!(
                !path
                    .components()
                    .any(|c| c.as_os_str().to_string_lossy().starts_with('.')),
                format!("Refusing hidden path · {}", path.display())
            );
            let info = lstat(&path)?
                .ok_or_else(|| error(404, format!("Not found · {}", path.display())))?;
            check!(
                !info.is_symlink(),
                format!("Refusing symbolic link · {}", path.display())
            );
            let parent = path.parent().unwrap_or(&path);
            check!(
                identity(&info) != workspace && !lineage(parent)?.contains(&workspace),
                "Choose files outside the workspace."
            );
            for ancestor in parent.ancestors() {
                check_folder(ancestor, &fs::metadata(ancestor)?)?;
            }
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            if info.is_dir() {
                check!(
                    !above_workspace.contains(&identity(&info)),
                    "Choose a folder outside the workspace."
                );
                check!(
                    !above_home.contains(&identity(&info)),
                    "Choose a specific folder, not your home folder."
                );
                check_folder(&path, &info)?;
                plan.visit(&path, &name, &path)?;
            } else {
                plan.add(source_file(path, &info, name, None)?)?;
            }
        }
        check!(
            !plan.items.is_empty(),
            "The selected folders have no files to import."
        );
        Ok(plan)
    }
    fn check_limit(&self) -> Result<()> {
        check!(
            self.items.len() < self.limit,
            format!("Import up to {} files at a time.", self.limit)
        );
        Ok(())
    }
    fn add(&mut self, source: Source) -> Result<()> {
        if self.items.contains_key(&source.id) {
            return Ok(());
        }
        self.check_limit()?;
        self.bytes += source.size;
        self.items.insert(source.id, source);
        Ok(())
    }
    fn visit(&mut self, dir: &Path, sub: &str, top: &Path) -> Result<()> {
        let mut names = entries(dir)?;
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        for name in names {
            let path = dir.join(&name);
            let reason = if name.starts_with('.') {
                "hidden".to_owned()
            } else {
                let Some(info) = lstat(&path)? else { continue };
                let relative = format!("{sub}/{name}");
                if info.is_symlink() {
                    "link".to_owned()
                } else if info.is_dir() {
                    if identity(&info) == self.workspace {
                        "the workspace".to_owned()
                    } else if let Some(problem) = unsafe_folder(&info) {
                        format!("folder {problem}")
                    } else {
                        self.visit(&path, &relative, top)?;
                        continue;
                    }
                } else if info.is_file() {
                    self.check_limit()?;
                    match source_file(path.clone(), &info, relative, Some(top)) {
                        Ok(file) => {
                            self.add(file)?;
                            continue;
                        }
                        Err(err) => err.to_string(),
                    }
                } else {
                    "not a regular file".to_owned()
                }
            };
            self.skipped.push(json!({"from":path,"reason":reason}));
        }
        Ok(())
    }
    fn files(&self) -> Vec<Value> {
        self.items
            .values()
            .map(|file| json!({"from":file.path,"name":file.sub,"size":file.size}))
            .collect()
    }
    fn check_selection(&self, files: &Value) -> Result<()> {
        let selection = rows(files)
            .iter()
            .map(|f| (Path::new(s(&f["from"])), &f["size"]))
            .collect::<HashMap<_, _>>();
        check!(
            self.items.len() == selection.len()
                && self.items.values().all(|file| selection
                    .get(file.path.as_path())
                    .is_some_and(|size| **size == file.size)),
            "The selected files changed. Select them again.",
            409
        );
        Ok(())
    }
}

fn digest(path: &Path) -> Result<Vec<u8>> {
    let mut hash = Sha256::new();
    io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(hash.finalize().to_vec())
}

fn sweep(base: &Path) -> Result<()> {
    let now = Utc::now().timestamp_millis();
    for name in entries(base)? {
        if !name.starts_with("stage-") {
            continue;
        }
        let path = base.join(name);
        if let Some(info) = lstat(&path)?
            && info.is_dir()
            && now - (mtime(&info) / 1_000_000) as i64 > STAGE_AGE
        {
            fs::remove_dir_all(path)?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn copy_fallback(err: &io::Error) -> bool {
    matches!(
        err.raw_os_error(),
        Some(libc::EXDEV | libc::EPERM | libc::ENOTSUP)
    )
}
#[cfg(not(unix))]
fn copy_fallback(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::CrossesDevices
            | io::ErrorKind::PermissionDenied
            | io::ErrorKind::Unsupported
    )
}

struct Staged<'a> {
    source: &'a Source,
    tmp: PathBuf,
    moved: bool,
}
fn unchanged(item: &Source) -> Result<bool> {
    Ok(lstat(&item.path)?.is_some_and(|info| info.is_file() && fingerprint(&info) == item.stamp))
}
fn stage<'a>(
    root: &Path,
    plan: &'a Plan,
    copy_only: bool,
    mut after_copy: impl FnMut(&Path) -> Result<()>,
) -> Result<(TempDir, Vec<Staged<'a>>)> {
    let base = directory(&directory(root, ".storybench")?, "import")?;
    sweep(&base)?;
    let dir = files::staging_dir(&base, "stage-")?;
    let device = identity(&stat(dir.path())?).0;
    let mut rows = Vec::new();
    for (i, item) in plan.items.values().enumerate() {
        let changed = || format!("File changed during import · {}", item.path.display());
        check!(unchanged(item)?, changed(), 409);
        let tmp = dir.path().join(i.to_string());
        let moved = if !copy_only && item.removable && item.id.0 == device {
            match fs::hard_link(&item.path, &tmp) {
                Ok(()) => true,
                Err(err) if copy_fallback(&err) => false,
                Err(err) => return Err(err.into()),
            }
        } else {
            false
        };
        if moved {
            let info = stat(&tmp)?;
            check!(
                info.is_file()
                    && identity(&info) == item.id
                    && info.len() == item.size
                    && mtime(&info) == item.mtime,
                changed(),
                409
            );
        } else {
            files::sync_copy(&item.path, &tmp)?;
            after_copy(&tmp)?;
            check!(
                stat(&tmp)?.len() == item.size,
                format!("Copy is incomplete · {}", item.path.display()),
                409
            );
            check!(
                digest(&tmp)? == digest(&item.path)? && unchanged(item)?,
                format!("Copy does not match the original · {}", item.path.display()),
                409
            );
        }
        rows.push(Staged {
            source: item,
            tmp,
            moved,
        });
    }
    Ok((dir, rows))
}

fn remove_original(row: &Staged<'_>, target: &Path) -> (bool, Option<String>) {
    let source = row.source;
    let remove = || -> Result<()> {
        let current = stat(&source.path)?;
        check!(source.removable, "its folder is read-only");
        if row.moved {
            check!(
                current.is_file() && identity(&current) == identity(&stat(target)?),
                "Original changed during import"
            );
        } else {
            check!(
                current.is_file() && fingerprint(&current) == source.stamp,
                "Original changed during import"
            );
            #[cfg(unix)]
            {
                if let Err(err) = File::open(target.parent().unwrap())?.sync_all()
                    && !(cfg!(target_os = "macos")
                        && matches!(err.raw_os_error(), Some(libc::EINVAL | libc::ENOTSUP)))
                {
                    return Err(err.into());
                }
            }
        }
        fs::remove_file(&source.path)?;
        Ok(())
    };
    match remove() {
        Ok(()) => (true, None),
        Err(err)
            if err
                .downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::NotFound) =>
        {
            (true, Some("Original already moved".to_owned()))
        }
        Err(err) => (false, Some(format!("Original kept · {err}"))),
    }
}

fn publish(
    root: &Path,
    p: &mut Value,
    relative: &str,
    plan: &Plan,
    staged: &[Staged<'_>],
    actor: &str,
) -> Result<Value> {
    let folder = root.join(s(&p["folder"]));
    let mut created = Vec::new();
    let mut targets = Vec::new();
    let first = rows(&p["files"]).len();
    let mut register = || -> Result<()> {
        for row in staged {
            let mut dir = folder.clone();
            let parts = relative.split('/').chain(
                dirname(&row.source.sub)
                    .split('/')
                    .filter(|part| !part.is_empty()),
            );
            for part in parts {
                let target = dir.join(part);
                if !target.exists() {
                    created.push(target);
                }
                dir = directory(&dir, part)?;
            }
            targets.push(publish_upload(&row.tmp, &dir, basename(&row.source.sub))?);
            register_copy(&folder, p, targets.last().unwrap())?;
        }
        let count = staged.len();
        let names = rows(&p["files"])[first..]
            .iter()
            .take(3)
            .map(|file| s(&file["name"]))
            .collect::<Vec<_>>()
            .join(", ");
        let summary = format!(
            "Imported {count} source file{} · {names}{}",
            if count == 1 { "" } else { "s" },
            if count > 3 { ", …" } else { "" }
        );
        commit(root, p, actor, summary)
    };
    if let Err(err) = register() {
        // Originals are untouched until the manifest commit succeeds.
        for target in targets {
            let _ = fs::remove_file(target);
        }
        for dir in created.into_iter().rev() {
            let _ = fs::remove_dir(dir);
        }
        return Err(err);
    }

    let mut restamped = false;
    let mut files = Vec::new();
    let mut empty = HashSet::new();
    for (i, (row, target)) in staged.iter().zip(targets).enumerate() {
        let (removed, warning) = remove_original(row, &target);
        if removed && let Some(top) = &row.source.top {
            for dir in row
                .source
                .path
                .ancestors()
                .skip(1)
                .take_while(|d| *d != top && d.starts_with(top))
            {
                empty.insert(dir);
            }
        }
        let file = &mut p["files"][first + i];
        if let Some(info) = lstat(&target)?
            && fingerprint(&info) != file["stamp"]
        {
            file["stamp"] = fingerprint(&info).into();
            restamped = true;
        }
        let mut result = public_file(file);
        merge(
            &mut result,
            &json!({"from":row.source.path,"method":if row.moved{"moved"}else{"copied"},"originalRemoved":removed}),
        );
        if let Some(warning) = warning {
            result["warning"] = warning.into();
        }
        files.push(result);
    }
    let mut empty = empty.into_iter().collect::<Vec<_>>();
    empty.sort_by_key(|dir| std::cmp::Reverse(dir.components().count()));
    for dir in empty {
        let _ = fs::remove_dir(dir);
    }
    if restamped {
        // A failed restamp is accounted for as an external edit on refresh.
        let _ = write_json(&folder.join(MANIFEST), p);
    }
    Ok(json!({"files":files,"skipped":plan.skipped,"bytes":plan.bytes,"revision":p["revision"]}))
}

fn subfolder(input: &Value) -> Result<&str> {
    if input["folder"].is_null() || input["folder"] == "" {
        Ok("")
    } else {
        relative_path(s(&input["folder"]))
    }
}

impl Store {
    pub fn plan_import(&self, paths: &Value) -> Result<Value> {
        self.plan_import_with_limit(paths, MAX_FILES)
    }
    pub fn plan_import_with_limit(&self, paths: &Value, limit: usize) -> Result<Value> {
        let plan = Plan::new(&self.root, paths, limit)?;
        let items: Vec<_> = plan
            .items
            .values()
            .map(|file| json!({"source":file.path,"sub":file.sub,"size":file.size}))
            .collect();
        Ok(json!({"items":items,"files":plan.files(),"skipped":plan.skipped,"bytes":plan.bytes}))
    }

    pub fn import_source(
        &self,
        id: &str,
        input: &Value,
        actor: &str,
        selection: Option<&Value>,
    ) -> Result<Value> {
        self.import_source_with_options(id, input, actor, selection, false, |_| Ok(()))
    }

    pub fn import_source_with_options(
        &self,
        id: &str,
        input: &Value,
        actor: &str,
        selection: Option<&Value>,
        copy_only: bool,
        after_copy: impl FnMut(&Path) -> Result<()>,
    ) -> Result<Value> {
        let folder = subfolder(input)?;
        let relative = if folder.is_empty() {
            "Source".to_owned()
        } else {
            format!("Source/{folder}")
        };
        self.run(|root| check_destination(&project_for(root, id, false)?, "source", &Value::Null))?;
        let plan = Plan::new(&self.root, &input["paths"], MAX_FILES)?;
        if let Some(files) = selection {
            plan.check_selection(files)?;
        }
        let (_stage, rows) = stage(&self.root, &plan, copy_only, after_copy)?;
        self.run(|root| {
            let mut p = project_for(root, id, true)?;
            check_destination(&p, "source", &Value::Null)?;
            publish(root, &mut p, &relative, &plan, &rows, actor)
        })
    }
}
