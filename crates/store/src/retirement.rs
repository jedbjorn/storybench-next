use super::*;
use hmac::{Hmac, Mac};
use sha2::Sha256;

pub(super) fn mount_points() -> Result<HashSet<PathBuf>> {
    #[cfg(target_os = "linux")]
    {
        let mounts = fs::read_to_string("/proc/self/mountinfo")?;
        let escaped = pattern!(r"\\([0-7]{3})");
        Ok(mounts
            .lines()
            .filter_map(|line| line.split(' ').nth(4))
            .map(|path| {
                let path = escaped
                    .replace_all(path, |caps: &regex::Captures<'_>| {
                        (u8::from_str_radix(&caps[1], 8).unwrap_or_default() as char).to_string()
                    })
                    .into_owned();
                PathBuf::from(path)
            })
            .collect())
    }
    #[cfg(not(target_os = "linux"))]
    Ok(HashSet::new())
}

pub fn retired_ids(projects: &[Value]) -> HashSet<String> {
    let by_id: HashMap<_, _> = projects.iter().map(|p| (s(&p["id"]), p)).collect();
    let mut ids = HashSet::new();
    for owner in projects.iter().filter(|p| yes(&p["retired"])) {
        ids.insert(s(&owner["id"]).to_owned());
        for id in rows(&owner["outputIds"]) {
            if by_id
                .get(s(id))
                .is_some_and(|p| p["productionId"] == owner["id"])
            {
                ids.insert(s(id).to_owned());
            }
        }
    }
    ids
}

pub(super) fn project_members(owner: &Value, projects: &[Value]) -> Result<Vec<Value>> {
    let mut members = projects
        .iter()
        .filter(|p| p["productionId"] == owner["id"])
        .cloned()
        .collect::<Vec<_>>();
    let expected = rows(&owner["outputIds"])
        .iter()
        .map(s)
        .collect::<HashSet<_>>();
    check!(
        !has(owner, "productionId")
            && members.len() == expected.len()
            && members.iter().all(|p| expected.contains(s(&p["id"]))),
        "Reconnect all productions before retiring this project.",
        409
    );
    members.sort_by(|a, b| s(&a["id"]).cmp(s(&b["id"])));
    members.insert(0, owner.clone());
    Ok(members)
}

type Entry = (PathBuf, Info);
pub(super) struct Plan {
    pub signature: String,
    root: PathBuf,
    directories: IndexMap<PathBuf, (u64, u64)>,
    files: Vec<Entry>,
    folders: Vec<PathBuf>,
    manifests: Vec<Entry>,
    ids: Vec<String>,
}

struct Inventory {
    plan: Plan,
    mounts: HashSet<PathBuf>,
    device: u64,
    hash: Hmac<Sha256>,
}
impl Inventory {
    fn record(&mut self, value: &Value) -> Result<()> {
        self.hash.update(&serde_json::to_vec(value)?);
        self.hash.update(b"\n");
        Ok(())
    }

    // Retirement includes hidden originals. Links are always leaves.
    fn visit(&mut self, folder: &Path, project: Option<&Value>) -> Result<()> {
        let dir = stat(folder)?;
        let (dev, ino) = identity(&dir);
        check!(
            dir.is_dir() && dev == self.device && !self.mounts.contains(folder),
            "Cannot retire a mounted or linked folder."
        );
        self.plan.directories.insert(folder.to_owned(), (dev, ino));
        let birth = dir
            .created()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |t| t.as_nanos());
        self.record(&json!([
            dev.to_string(),
            ino.to_string(),
            birth.to_string()
        ]))?;
        let mut names = entries(folder)?;
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        for name in names {
            let file = folder.join(&name);
            let info = stat(&file)?;
            check!(
                !self.mounts.contains(&file),
                "Move mounted files before retiring this project."
            );
            check!(
                project.is_some() || name != MANIFEST,
                "Move the nested project before retiring this project."
            );
            self.record(&json!(name))?;
            if let Some(project) = project
                && name == MANIFEST
            {
                check!(
                    info.is_file() && links(&info) == 1,
                    "Invalid project manifest"
                );
                if project["id"] == self.plan.ids[0] {
                    self.record(&without(project, &["retirement"]))?;
                } else {
                    self.record(&json!(fingerprint(&info)))?;
                }
                self.plan.manifests.push((file, info));
            } else if info.is_dir() {
                check!(
                    name != ".storybench",
                    "Move the nested library before retiring this project."
                );
                self.visit(&file, None)?;
            } else {
                check!(
                    info.is_file() || info.is_symlink(),
                    "Unsupported project file"
                );
                self.record(&json!(fingerprint(&info)))?;
                self.plan.files.push((file, info));
            }
        }
        if project.is_none() {
            self.plan.folders.push(folder.to_owned());
        }
        Ok(())
    }
}

pub(super) fn plan(root: &Path, members: &[Value], key: &[u8], due_at: &str) -> Result<Plan> {
    let mut inventory = Inventory {
        plan: Plan {
            signature: String::new(),
            root: root.to_owned(),
            directories: IndexMap::new(),
            files: Vec::new(),
            folders: Vec::new(),
            manifests: Vec::new(),
            ids: members.iter().map(|p| s(&p["id"]).to_owned()).collect(),
        },
        mounts: mount_points()?,
        device: identity(&stat(root)?).0,
        hash: Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length"),
    };
    let kind = if has(&members[0], "productionId") {
        "retire-production"
    } else {
        "retire-project"
    };
    inventory.record(&json!([kind, due_at]))?;
    for p in members {
        check!(
            p["id"] != "library" && !s(&p["folder"]).eq_ignore_ascii_case(REFERENCE_FOLDER),
            "Reserved project"
        );
        inventory.record(&json!([p["id"], p["folder"], p["revision"]]))?;
        inventory.visit(&checked_path(root, s(&p["folder"]))?, Some(p))?;
    }
    check!(
        inventory.plan.manifests.len() == members.len(),
        "Missing project manifest"
    );
    inventory.plan.signature = format!("{:x}", inventory.hash.finalize().into_bytes());
    Ok(inventory.plan)
}

impl Plan {
    fn verify_directory(&self, path: &Path) -> Result<()> {
        if path == self.root {
            return Ok(());
        }
        self.verify_directory(path.parent().unwrap())?;
        let current = stat(path)?;
        check!(
            current.is_dir() && self.directories.get(path) == Some(&identity(&current)),
            "Project folder changed during cleanup."
        );
        Ok(())
    }
    fn unlink(&self, (path, info): &Entry) -> Result<()> {
        self.verify_directory(path.parent().unwrap())?;
        let current = stat(path)?;
        check!(
            fingerprint(&current) == fingerprint(info)
                || (links(info) > 1
                    && identity(&current) == identity(info)
                    && mtime(&current) == mtime(info)
                    && current.len() == info.len()
                    && links(&current) < links(info)),
            "Project file changed during cleanup."
        );
        fs::remove_file(path)?;
        Ok(())
    }
    pub(super) fn remove(&self, purge: &mut cleanup::Purge<'_>) -> Result<()> {
        for folder in self.directories.keys() {
            if !writable(folder) {
                return Err(io::Error::last_os_error().into());
            }
        }
        for entry in &self.files {
            self.unlink(entry)?;
        }
        for folder in &self.folders {
            self.verify_directory(folder)?;
            fs::remove_dir(folder)?;
        }
        purge(&self.ids)?;
        // Keep manifests available for recovery until the inventory is gone.
        for entry in self.manifests.iter().rev() {
            self.unlink(entry)?;
            fs::remove_dir(entry.0.parent().unwrap())?;
        }
        Ok(())
    }
}

impl Store {
    pub fn retire_production(
        &self,
        id: &str,
        retired: bool,
        revision: Option<u64>,
        running: &[String],
    ) -> Result<Value> {
        self.run(|root| {
            let mut child = current_project(root, id, revision)?;
            check!(
                has(&child, "productionId") && yes(&child["fixedMode"]),
                "Choose a production."
            );
            let parent = primary_for(root, &child)?;
            check!(
                yes(&parent["projectOnly"]) && !yes(&parent["retired"]),
                "Choose an active project.",
                409
            );
            check!(
                revision == child["revision"].as_u64() && yes(&child["retired"]) != retired,
                "Production changed. Reload first.",
                409
            );
            if retired {
                check!(
                    !running.iter().any(|key| key == id || parent["id"] == *key),
                    "Stop the production and project agents first.",
                    409
                );
                child["retired"] = true.into();
                manifest::record(
                    root,
                    &mut child,
                    "user",
                    "Retired production".into(),
                    Some(vec![Value::Null]),
                )?;
            } else {
                remove(&mut child, "retired");
                commit(root, &mut child, "user", "Restored production")?;
            }
            public_project(root, &child)
        })
    }

    pub fn retire_project(
        &self,
        id: &str,
        retired: bool,
        revision: Option<u64>,
        running: &[String],
    ) -> Result<Value> {
        self.run(|root| {
            let mut owner = current_project(root, id, revision)?;
            check!(
                !has(&owner, "productionId"),
                "Choose a project to retire or restore."
            );
            check!(
                revision == owner["revision"].as_u64() && yes(&owner["retired"]) != retired,
                "Project changed. Reload first.",
                409
            );
            let members = if retired {
                let mut members = project_members(&owner, &read_projects(root, &mut vec![])?)?;
                check!(
                    !members.iter().any(|p| yes(&p["retired"])),
                    "Restore retired productions before retiring the whole project.",
                    409
                );
                check!(
                    !members
                        .iter()
                        .any(|p| running.iter().any(|key| p["id"] == *key)),
                    "Stop the project’s agents before retiring it.",
                    409
                );
                for child in &mut members[1..] {
                    reconcile(root, child)?;
                }
                Some(members)
            } else {
                None
            };
            owner["retired"] = retired.into();
            let summary = if retired {
                "Retired project"
            } else {
                "Restored project"
            };
            manifest::record(root, &mut owner, "user", summary.into(), members)?;
            public_project(root, &owner)
        })
    }
}
