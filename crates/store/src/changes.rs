//! A library-wide cursor for page invalidations. Keep this journal independent
//! of the disposable search projection. Updating the search database changes
//! its identity stamp and forces every other reader to verify the projection.
use super::*;
mod journal;
pub(super) use journal::Journal;
use std::hash::{DefaultHasher, Hash, Hasher};

const NAMES: [&str; 14] = [
    "home",
    "storage",
    "style",
    "overview",
    "brief",
    "direction",
    "story",
    "assets",
    "review",
    "release",
    "options",
    "history",
    "navigation",
    "picker",
];
const HOME: u16 = 1;
const STORAGE: u16 = 1 << 1;
const STYLE: u16 = 1 << 2;
const OVERVIEW: u16 = 1 << 3;
const BRIEF: u16 = 1 << 4;
const DIRECTION: u16 = 1 << 5;
const STORY: u16 = 1 << 6;
const ASSETS: u16 = 1 << 7;
const REVIEW: u16 = 1 << 8;
const RELEASE: u16 = 1 << 9;
const OPTIONS: u16 = 1 << 10;
const HISTORY: u16 = 1 << 11;
const NAVIGATION: u16 = 1 << 12;
const PICKER: u16 = 1 << 13;
const ENTITY: u16 = (NAVIGATION - 1) & !STYLE;

fn digest(data: impl Hash) -> u64 {
    let mut hash = DefaultHasher::new();
    data.hash(&mut hash);
    hash.finish()
}

#[derive(Clone, Default, PartialEq, Eq)]
struct Snapshot {
    id: Arc<str>,
    parent: Arc<str>,
    folder: Arc<str>,
    revision: u64,
    pages: [u64; NAMES.len()],
}

// Keep the input to the parent's production picker beside the project's
// current page signatures. It is folded into the parent before journaling.
#[derive(Clone, Default)]
pub(super) struct Projection {
    row: Snapshot,
    membership: Option<Member>,
    outputs: Option<Arc<[String]>>,
}

#[derive(Clone)]
struct Member {
    roster: u64,
    active: Option<Controls>,
}

#[derive(Clone)]
struct Controls {
    updated: Arc<str>,
    navigation: u64,
    picker: u64,
}

impl Member {
    fn new(summary: &Value) -> Self {
        let roster = digest((
            &summary["id"],
            &summary["name"],
            &summary["mode"],
            &summary["fixedMode"],
            &summary["sourceId"],
            &summary["archived"],
        ));
        let active = (!yes(&summary["archived"])).then(|| {
            let stats = &summary["stats"];
            let cover = &stats["cover"];
            let open = n(&stats["open"]);
            let staged = if open == 0 { n(&stats["staged"]) } else { 0 };
            Controls {
                updated: s(&summary["updatedAt"]).into(),
                navigation: digest((roster, open, staged)),
                // The tile URL uses the production revision to distinguish
                // an in-place replacement that keeps the same draft ID.
                picker: digest((
                    roster,
                    &summary["template"],
                    &summary["updatedAt"],
                    cover,
                    cover.is_object().then_some(&summary["revision"]),
                )),
            }
        });
        Self { roster, active }
    }
}

impl Snapshot {
    fn include(&mut self, mask: u16, data: impl Hash) {
        let hash = digest(data);
        for (i, page) in self.pages.iter_mut().enumerate() {
            if mask & (1 << i) != 0 {
                *page = digest((*page, hash));
            }
        }
    }
}

impl Projection {
    /// The index supplies an already reconciled manifest exactly once per
    /// invalidated folder. Never reopen media to produce the change feed.
    pub(super) fn project(p: &Value) -> Self {
        let mut snapshot = Snapshot {
            id: s(&p["id"]).into(),
            parent: s(&p["productionId"]).into(),
            folder: s(&p["folder"]).into(),
            revision: n(&p["revision"]),
            ..Default::default()
        };
        let mut fields = |mask, names: &[&str]| {
            let mut hash = DefaultHasher::new();
            for name in names {
                p[*name].hash(&mut hash);
            }
            snapshot.include(mask, hash.finish());
        };
        fields(
            ENTITY,
            &[
                "name",
                "folder",
                "mode",
                "fixedMode",
                "template",
                "projectOnly",
                "productionId",
                "productionName",
                "archived",
                "retired",
                "retirement",
            ],
        );
        fields(
            HOME | OVERVIEW | HISTORY,
            &["updatedAt", "revision", "history"],
        );
        fields(HOME | OVERVIEW, &["outputIds"]);
        fields(HOME | OVERVIEW | STORY, &["sourceId"]);
        fields(HOME | OVERVIEW | BRIEF | STORY, &["brief", "briefStamp"]);
        fields(HOME | OVERVIEW | STORY | STORAGE, &["beats", "shortBeats"]);
        fields(HOME | OVERVIEW | REVIEW | STORAGE, &["notes"]);
        fields(HOME | OVERVIEW | DIRECTION | STORY, &["style"]);
        fields(
            HOME | OVERVIEW | OPTIONS | ASSETS | RELEASE | STORAGE,
            &["options", "choice"],
        );

        // Hash each file once, including its private stamp. A same-size edit
        // in the same millisecond can leave every public field unchanged.
        let mut groups = [const { None }; 3];
        for file in rows(&p["files"]) {
            let group = match s(&file["kind"]) {
                "draft" => 1,
                "release" => 2,
                _ => 0,
            };
            file.hash(groups[group].get_or_insert_with(DefaultHasher::new));
        }
        let file_pages = HOME | OVERVIEW | ASSETS | STORAGE | STORY;
        for (group, mask) in groups.into_iter().zip([
            file_pages | OPTIONS,
            file_pages | REVIEW,
            file_pages | RELEASE | REVIEW,
        ]) {
            snapshot.include(mask, group.map(|h| h.finish()));
        }
        Self {
            row: snapshot,
            membership: None,
            outputs: p["outputIds"]
                .as_array()
                .map(|ids| ids.iter().map(|id| s(id).to_owned()).collect()),
        }
    }

    /// Reuse the compact index summary for sidebar and tile observations.
    pub(super) fn public(&mut self, public: &Value, summary: &Value) {
        self.row.include(
            HOME | OVERVIEW | DIRECTION | STORAGE,
            (&public["references"], &public["proposal"]),
        );
        if !self.row.parent.is_empty() && !yes(&summary["retired"]) {
            self.membership = Some(Member::new(summary));
        }
    }
}

impl Snapshot {
    fn library(settings: &Value, warnings: &[String]) -> Self {
        let mut snapshot = Self::default();
        snapshot.include(HOME | STYLE | DIRECTION, &settings["style"]);
        snapshot.include(
            STYLE | DIRECTION | STORAGE,
            (&settings["references"], &settings["proposal"]),
        );
        snapshot.include(STORAGE, (&settings["policy"], &settings["detached"]));
        snapshot.include(HOME | STORAGE, warnings);
        snapshot
    }

    // Story options and creative decisions have their own stores. Observe
    // only their published indexes, never lock files, drafts or temp files.
    fn with_sidecars(mut self, root: &Path) -> Self {
        let folder = root.join(self.folder.as_ref());
        for (mask, dirs) in [
            (STORY, &[".storybench-video", "arcs"][..]),
            (DIRECTION, &[".storybench-postures"][..]),
        ] {
            let mut path = folder.clone();
            if dirs.iter().any(|name| {
                path.push(name);
                !path.symlink_metadata().is_ok_and(|info| info.is_dir())
            }) {
                continue;
            }
            if let Ok(info) = stat(&path.join("index.json"))
                && info.is_file()
            {
                self.include(mask, fingerprint(&info));
            }
        }
        self
    }

    fn difference(&self, before: &Self) -> u16 {
        self.pages
            .iter()
            .zip(before.pages)
            .enumerate()
            .fold(0, |mask, (i, (a, b))| mask | (u16::from(*a != b) << i))
    }
}

type Snapshots = HashMap<Arc<str>, Snapshot>;

struct Roster {
    parent: Arc<str>,
    outputs: Arc<[String]>,
}

#[derive(Default)]
pub(super) struct Capture {
    projects: Snapshots,
    rosters: Vec<Roster>,
    members: HashMap<Arc<str>, (Arc<str>, Member)>,
}

impl Capture {
    pub(super) fn add(&mut self, root: &Path, projection: Projection) {
        let row = projection.row;
        if let Some(outputs) = projection.outputs {
            self.rosters.push(Roster {
                parent: row.id.clone(),
                outputs,
            });
        }
        if let Some(membership) = projection.membership {
            self.members
                .insert(row.id.clone(), (row.parent.clone(), membership));
        }
        self.projects
            .insert(row.id.clone(), row.with_sidecars(root));
    }

    pub(super) fn publish(
        mut self,
        root: &Path,
        settings: &mut Value,
        warnings: &mut Vec<String>,
        journal: &mut Journal,
        since: Option<u64>,
    ) -> Result<Value> {
        // Child edits need not advance the parent's revision. Fold the
        // visible roster into just the controls that display it.
        for Roster { parent, outputs } in self.rosters {
            let mut members = DefaultHasher::new();
            let mut active = Vec::new();
            for id in outputs.iter().map(String::as_str) {
                if let Some((owner, member)) = self.members.get(id)
                    && *owner == parent
                {
                    member.roster.hash(&mut members);
                    if let Some(controls) = &member.active {
                        active.push(controls);
                    }
                }
            }
            if let Some(row) = self.projects.get_mut(&parent) {
                row.include(OVERVIEW | ASSETS, members.finish());
                active.sort_by(|a, b| b.updated.cmp(&a.updated));
                let mut navigation = DefaultHasher::new();
                let mut picker = DefaultHasher::new();
                for controls in active {
                    controls.navigation.hash(&mut navigation);
                    controls.picker.hash(&mut picker);
                }
                row.include(NAVIGATION, navigation.finish());
                row.include(PICKER, picker.finish());
            }
        }
        settings["detached"] =
            detached_uploads(root, &settings["references"]).unwrap_or_else(|_| {
                warnings.push(
                    "Could not measure unlinked files in Style references. Check folder access."
                        .to_owned(),
                );
                json!({"files":0,"bytes":0})
            });
        let mut stable = warnings
            .iter()
            .filter(|message| !message.starts_with("Library index unavailable · "))
            .cloned()
            .collect::<Vec<_>>();
        stable.sort_unstable();
        self.projects
            .insert(Arc::from(""), Snapshot::library(settings, &stable));
        journal.read(root, self.projects, since)
    }
}

impl Store {
    pub fn changes_since(&self, since: Option<u64>) -> Result<Value> {
        self.run(|root| {
            let mut settings = public_config(root, config(root)?)?;
            let mut state = self.state.lock();
            let mut warnings = Vec::new();
            let mut capture = Capture::default();
            match state
                .index
                .page_observations(root, &settings["style"], &mut warnings)
            {
                Ok(items) => {
                    for snapshot in items {
                        capture.add(root, snapshot.clone());
                    }
                }
                Err(err) if err.to_string().starts_with("Duplicate project ID") => return Err(err),
                Err(_) => {
                    warnings.clear();
                    for project in available(root, &mut warnings)? {
                        let mut snapshot = Projection::project(&project);
                        snapshot.public(
                            &style::public_style_data(root, &project)?,
                            &summarize_library_project(&project),
                        );
                        capture.add(root, snapshot);
                    }
                }
            }
            capture.publish(
                root,
                &mut settings,
                &mut warnings,
                &mut state.journal,
                since,
            )
        })
    }
}
