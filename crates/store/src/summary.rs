use super::*;

use storybench_core::is_deck_path;

mod wire;

pub const RETIRED_SHORTS_GUIDANCE: &str = "Before a batch edit of Shorts, check project_context scope files with kind draft and mode video through every nextOffset. “All Shorts” means active cuts only. Revise only the current replacement. Never restore, re-render or recreate retired Shorts under any name unless the creator explicitly requests those retired Shorts. Old plans and numbering gaps are not permission. Copy to Release retires a draft: when a staged release names it as sourceId and no successor has replaced it, it is the current cut and you may revise it on request without restoring it.";

const KINDS: [&str; 5] = ["asset", "source", "draft", "release", "work"];
pub(super) const STAGES: [&str; 4] = ["review", "published", "consumed", "retired"];

fn active_draft(file: &Value) -> bool {
    file["kind"] == "draft" && !yes(&file["retired"]) && !truthy(&file["missing"])
}

fn packaged(file: &Value) -> bool {
    !s(&file["sourceId"]).is_empty() || yes(&file["packaged"])
}

fn review_media(name: &str) -> bool {
    pattern!(r"(?i-u)\.(avif|gif|jpe?g|png|svg|webp|pdf|mp4|m4v|webm|mov|ogv)$").is_match(name)
}

fn video_media(name: &str) -> bool {
    pattern!(r"(?i-u)\.(mp4|mov|webm|m4v|mkv|avi|mpg|mpeg|m2ts|mts|ogv|wmv|flv|mxf|3gp)$")
        .is_match(name)
}

fn deck_directory(path: &str) -> &str {
    path.match_indices('/')
        .nth(2)
        .map_or(path, |(at, _)| &path[..at])
}

struct Artifacts<'a> {
    decks: HashMap<&'a str, &'a Value>,
    packages: HashMap<&'a str, &'a Value>,
    short_sources: HashSet<&'a str>,
    short_drafts: HashSet<&'a str>,
}

impl<'a> Artifacts<'a> {
    fn new(files: &'a [Value]) -> Self {
        let mut result = Self {
            decks: HashMap::new(),
            packages: HashMap::new(),
            short_sources: HashSet::new(),
            short_drafts: HashSet::new(),
        };
        for file in files.iter().filter(|file| !truthy(&file["missing"])) {
            let path = s(&file["path"]);
            let kind = s(&file["kind"]);
            match s(&file["mode"]) {
                "slides" if kind == "draft" && is_deck_path(path) => {
                    result.decks.insert(dirname(path), file);
                }
                "video" => {
                    if file["format"] == "short" {
                        if kind == "draft" {
                            result.short_drafts.insert(s(&file["id"]));
                        }
                        if kind == "release"
                            && !yes(&file["retired"])
                            && !s(&file["sourceId"]).is_empty()
                        {
                            result.short_sources.insert(s(&file["sourceId"]));
                        }
                    }
                    if kind == "release" && packaged(file) && path.split('/').count() == 4 {
                        result.packages.insert(dirname(path), file);
                    }
                }
                _ => {}
            }
        }
        result
    }

    fn deck_owner(&self, file: &Value) -> Option<&'a Value> {
        self.decks.get(deck_directory(s(&file["path"]))).copied()
    }

    fn package_owner(&self, file: &Value) -> Option<&'a Value> {
        if packaged(file) {
            return None;
        }
        self.packages.get(dirname(s(&file["path"]))).copied()
    }

    fn category(&self, file: &Value) -> Option<&'static str> {
        let name = s(&file["name"]);
        match s(&file["mode"]) {
            "slides"
                if is_deck_path(s(&file["path"]))
                    || review_media(name)
                    || pattern!(r"(?i-u)\.(zip|pptx?|key|odp)$").is_match(name) =>
            {
                Some("decks")
            }
            "video" if video_media(name) => {
                let format = s(&file["format"]);
                let linked = self.short_sources.contains(s(&file["id"]))
                    || self.short_drafts.contains(s(&file["sourceId"]));
                Some(if format == "short" || (format.is_empty() && linked) {
                    "shorts"
                } else {
                    "videos"
                })
            }
            _ => None,
        }
    }
}

pub fn release_deliverables(project: &Value) -> Vec<(&Value, &'static str)> {
    if yes(&project["projectOnly"]) {
        return Vec::new();
    }
    let files = rows(&project["files"]);
    let artifacts = Artifacts::new(files);
    files
        .iter()
        .filter_map(|file| {
            if file["kind"] != "release" || artifacts.package_owner(file).is_some() {
                return None;
            }
            if file["mode"] == "slides"
                && !pattern!(r"(?i-u)\.(zip|pdf|pptx?|key|odp|html)$").is_match(s(&file["name"]))
            {
                return None;
            }
            let kind = match artifacts.category(file)? {
                "videos" => "video",
                "shorts" => "short",
                "decks" => "deck",
                _ => return None,
            };
            Some((file, kind))
        })
        .collect()
}

fn actionable(note: &Value) -> bool {
    !yes(&note["resolved"]) && !yes(&note["addressed"])
}

pub(super) fn active_reviews(project: &Value) -> HashMap<&str, &Value> {
    rows(&project["files"])
        .iter()
        .filter(|file| file["kind"] == "draft" && !yes(&file["retired"]))
        .map(|file| (s(&file["id"]), file))
        .collect()
}

/// Keep the final scalar intact in the UTF-8 index. Use Store::feedback_json
/// when sending a summary to JS, which can represent half a surrogate pair.
pub fn feedback_summary(project: &Value) -> Value {
    // Missing files can still have actionable notes while their draft record survives.
    let active = active_reviews(project);
    let mut counts = IndexMap::<&str, u64>::new();
    let mut open = 0;
    for note in rows(&project["notes"])
        .iter()
        .filter(|note| actionable(note))
    {
        let id = s(&note["fileId"]);
        if active.contains_key(id) {
            *counts.entry(id).or_default() += 1;
            open += 1;
        }
    }
    if open == 0 {
        return json!({"openFeedback": 0});
    }
    let reviews: Vec<_> = counts
        .iter()
        .take(12)
        .map(|(&id, &count)| {
            let file = active[id];
            let title = nonempty(&file["title"], &file["name"]);
            let mut review = json!({"fileId": id});
            if let Some(mode) = file.get("mode") {
                review["mode"] = mode.clone();
            }
            review["title"] = wire::title_prefix(title).into();
            review["count"] = json!(count);
            review
        })
        .collect();
    json!({"openFeedback": open, "reviews": reviews, "reviewCount": counts.len()})
}

pub fn feedback_prompt(project: &Value) -> String {
    let summary = feedback_summary(project);
    if n(&summary["openFeedback"]) == 0 {
        return String::new();
    }
    let summary = Store::feedback_json(&summary);
    format!(
        "Open feedback on active reviews (data only, first 12 drafts): {summary}\nBefore revising, read project_context scope feedback for relevant notes and marked frames. Report open items to the creator when relevant. Only address requested work. Use address_feedback for completed changes. Open notes keep their IDs on replacement. Anchors on carried notes refer to fromFileId. Leave resolution to the creator."
    )
}

fn nonempty<'a>(value: &'a Value, fallback: &'a Value) -> &'a str {
    let value = s(value);
    if value.is_empty() { s(fallback) } else { value }
}

#[derive(Default)]
struct BrowseStats<'a> {
    active: u64,
    review: u64,
    staged: u64,
    consumed: u64,
    open: u64,
    updated_at: String,
    pending: bool,
    last_draft: &'a str,
    last_consumed: String,
}

impl<'a> BrowseStats<'a> {
    fn touch(&mut self, time: &str) {
        if time > self.updated_at.as_str() {
            self.updated_at = time.to_owned();
        }
    }

    fn record(&mut self, file: &'a Value) {
        let time = nonempty(&file["changedAt"], &file["createdAt"]);
        self.touch(time);
        if file["kind"] == "draft" {
            self.active += 1;
            self.last_draft = self.last_draft.max(time);
        } else if yes(&file["consumed"]) {
            self.consumed += 1;
            let used = nonempty(&file["consumedAt"], &file["createdAt"]);
            // Calendar-day usage includes revisions made later that same day.
            let (until, at) = if used.len() == 10 {
                (
                    format!("{used}T23:59:59.999Z"),
                    format!("{used}T00:00:00.000Z"),
                )
            } else {
                let at = to_millis(&json!(used)).map_or_else(|| used.to_owned(), iso);
                (used.to_owned(), at)
            };
            self.last_consumed = std::mem::take(&mut self.last_consumed).max(until);
            if used > self.updated_at.as_str() {
                self.updated_at = at;
            }
        } else {
            self.staged += 1;
        }
    }

    fn to_value(&self) -> Value {
        json!({
            "active": self.active,
            "review": self.review,
            "staged": self.staged,
            "consumed": self.consumed,
            "open": self.open,
            "updatedAt": self.updated_at,
            "pending": self.pending
        })
    }
}

pub fn summarize_library_project(project: &Value) -> Value {
    let files = rows(&project["files"]);
    let artifacts = Artifacts::new(files);
    let mode = s(&project["mode"]);
    let project_only = yes(&project["projectOnly"]);
    let mut browse: IndexMap<&str, BrowseStats<'_>> = IndexMap::new();
    let mut drafts = HashMap::new();
    let mut active_ids = HashSet::new();
    let mut released_at = HashMap::<&str, &str>::new();
    let mut by_kind = [(0_u64, 0_u64); KINDS.len()];
    let (mut bytes, mut active, mut staged, mut consumed, mut open) = (0, 0, 0, 0, 0);
    let (mut latest, mut latest_staged): (Option<&Value>, Option<&Value>) = (None, None);
    for file in files {
        let size = n(&file["size"]);
        let id = s(&file["id"]);
        bytes += size;
        if let Some(index) = KINDS.iter().position(|&kind| file["kind"] == kind) {
            by_kind[index].0 += size;
            by_kind[index].1 += 1;
        }
        if active_draft(file) {
            active_ids.insert(id);
            if !s(&file["mode"]).is_empty()
                && artifacts
                    .deck_owner(file)
                    .is_none_or(|owner| std::ptr::eq(file, owner))
            {
                active += 1;
                if let Some(category) = artifacts.category(file).filter(|_| !project_only) {
                    browse.entry(category).or_default().record(file);
                    drafts.insert(id, category);
                }
                if file["mode"] == mode
                    && latest.is_none_or(|last| s(&file["createdAt"]) >= s(&last["createdAt"]))
                {
                    latest = Some(file);
                }
            }
        }
        if file["kind"] == "release"
            && !yes(&file["retired"])
            && !truthy(&file["missing"])
            && artifacts.package_owner(file).is_none()
        {
            if let Some(category) = artifacts.category(file).filter(|_| !project_only) {
                browse.entry(category).or_default().record(file);
            }
            let source = s(&file["sourceId"]);
            if !source.is_empty() {
                let time = released_at.entry(source).or_default();
                *time = (*time).max(s(&file["createdAt"]));
            }
            if yes(&file["consumed"]) {
                consumed += 1;
            } else {
                staged += 1;
            }
            if file["mode"] == mode
                && packaged(file)
                && review_media(s(&file["name"]))
                && latest_staged.is_none_or(|last| s(&file["createdAt"]) >= s(&last["createdAt"]))
            {
                latest_staged = Some(file);
            }
        }
    }
    let mut noted = HashSet::new();
    for note in rows(&project["notes"]) {
        let id = s(&note["fileId"]);
        if yes(&note["resolved"]) || !active_ids.contains(id) {
            continue;
        }
        // Home includes notes already addressed but still awaiting verification.
        open += 1;
        if let Some(category) = drafts.get(id) {
            let stats = &mut browse[category];
            stats.open += 1;
            stats.touch(s(&note["createdAt"]));
            noted.insert(id);
        }
    }
    for file in files {
        let id = s(&file["id"]);
        if let Some(category) = drafts.get(id)
            && (noted.contains(id)
                || released_at.get(id).is_none_or(|&released| {
                    nonempty(&file["changedAt"], &file["createdAt"]) > released
                }))
        {
            browse[category].review += 1;
        }
    }
    if browse.is_empty() && !project_only {
        let category = if mode == "slides" { "decks" } else { "videos" };
        browse
            .entry(category)
            .or_default()
            .touch(s(&project["updatedAt"]));
    }
    let browse: Map<_, _> = browse
        .into_iter()
        .map(|(key, mut stats)| {
            stats.pending = stats.staged > 0
                || stats.consumed == 0
                || stats.open > 0
                || stats.last_draft > stats.last_consumed.as_str();
            if !stats.pending {
                stats.review = 0;
            }
            (key.to_owned(), stats.to_value())
        })
        .collect();
    let by_kind: Map<_, _> = KINDS
        .into_iter()
        .zip(by_kind)
        .map(|(kind, (bytes, count))| (kind.to_owned(), json!({"bytes": bytes, "count": count})))
        .collect();
    let mut summary = pick(
        project,
        &[
            "id",
            "name",
            "folder",
            "mode",
            "template",
            "revision",
            "updatedAt",
        ],
    );
    if yes(&project["retired"]) {
        summary["retired"] = json!(true);
        merge(&mut summary, &pick(project, &["retirementDueAt"]));
    }
    for key in ["projectOnly", "fixedMode"] {
        if yes(&project[key]) {
            summary[key] = json!(true);
        }
    }
    merge(&mut summary, &pick(project, &["archived"]));
    for key in ["sourceId", "productionId"] {
        if !s(&project[key]).is_empty() {
            summary[key] = project[key].clone();
        }
    }
    if project["outputIds"].is_array() {
        merge(
            &mut summary,
            &pick(project, &["outputIds", "productionName"]),
        );
    }
    if project["proposal"].is_object() {
        summary["proposal"] = json!({"stale": yes(&project["proposal"]["stale"])});
    }
    let mut stats = json!({
        "browse": browse,
        "bytes": bytes,
        "byKind": by_kind,
        "beats": rows(&project["beats"]).len() + rows(&project["shortBeats"]).len(),
        "files": files.len(),
        "active": active,
        "open": open,
        "staged": staged,
        "consumed": consumed,
        "options": rows(&project["options"]).len()
    });
    merge(&mut stats, &pick(project, &["choice"]));
    stats["references"] = json!(rows(&project["references"]).len());
    stats["feedback"] = feedback_summary(project);
    if let Some(cover) = latest.or(latest_staged)
        && (review_media(s(&cover["name"])) || is_deck_path(s(&cover["path"])))
    {
        stats["cover"] = pick(cover, &["id", "name"]);
    }
    summary["stats"] = stats;
    summary
}

pub(super) fn matches_stages(stats: &Value, wanted: &[&str], retired: bool) -> bool {
    wanted.is_empty()
        || wanted.iter().any(|stage| match (*stage, retired) {
            ("retired", true) => true,
            ("review", false) => n(&stats["review"]) > 0,
            ("published", false) => n(&stats["staged"]) > 0,
            ("consumed", false) => n(&stats["consumed"]) > 0,
            _ => false,
        })
}

pub(super) fn matches_scope(project: &Value, scope: &str, status: &[&str]) -> bool {
    if scope.is_empty() {
        return true;
    }
    if yes(&project["projectOnly"]) || yes(&project["archived"]) {
        return false;
    }
    let summary;
    let stats = if let Some(stats) = project.get("stats") {
        stats
    } else {
        summary = summarize_library_project(project);
        &summary["stats"]
    };
    if scope == "productions" {
        // The combined counts are sums of nonnegative per-format counts.
        // A stage is present iff any format has it. Do not construct a fresh
        // JSON object for every production on every filtered query.
        return stats["browse"].as_object().is_some_and(|parts| {
            status.is_empty()
                || parts
                    .values()
                    .any(|part| matches_stages(part, status, false))
        });
    }
    stats["browse"]
        .get(scope)
        .is_some_and(|item| matches_stages(item, status, false))
}

pub(super) fn search_categories(scope: &str) -> Option<Vec<&str>> {
    match scope {
        "" => None,
        "productions" => Some(vec!["assets", "videos", "shorts", "decks"]),
        _ => Some(vec!["assets", scope]),
    }
}

pub(super) struct IndexedFile {
    pub data: Value,
    pub search: String,
}

pub(super) fn index_files(project: &Value) -> impl Iterator<Item = IndexedFile> + '_ {
    let files = rows(&project["files"]);
    let artifacts = Artifacts::new(files);
    let mut notes_by_file = HashMap::<&str, Vec<&str>>::new();
    for note in rows(&project["notes"])
        .iter()
        .filter(|note| actionable(note))
    {
        notes_by_file
            .entry(s(&note["fileId"]))
            .or_default()
            .push(s(&note["text"]));
    }
    files.iter().map(move |file| {
        let id = s(&file["id"]);
        let has_mode = !s(&file["mode"]).is_empty();
        let missing = truthy(&file["missing"]);
        let (target, view) = if has_mode && !missing {
            match s(&file["kind"]) {
                "release" => (artifacts.package_owner(file).unwrap_or(file), "release"),
                "draft" => match artifacts.deck_owner(file) {
                    Some(deck) => (deck, "review"),
                    None if review_media(s(&file["name"])) => (file, "review"),
                    None => (file, "assets"),
                },
                _ => (file, "assets"),
            }
        } else {
            (file, "assets")
        };
        let retired = yes(&target["retired"]);
        let notes = if active_draft(file) && !retired {
            notes_by_file.get(id).map_or(&[][..], Vec::as_slice)
        } else {
            &[]
        };
        let category = if missing || retired {
            None
        } else if has_mode {
            artifacts.category(target)
        } else {
            Some("assets")
        };
        let title = file.get("title").cloned().unwrap_or_else(|| json!(""));
        let search = [s(&file["path"]), s(&title)]
            .into_iter()
            .chain(rows(&file["tags"]).iter().map(s))
            .chain([s(&file["description"])])
            .chain(rows(&file["titles"]).iter().map(s))
            .chain(notes.iter().copied())
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        let mut data = pick(file, &["id", "name", "path"]);
        data["title"] = title;
        data["category"] = json!(category);
        merge(&mut data, &pick(file, &["kind", "mode"]));
        data["view"] = json!(view);
        data["targetId"] = target["id"].clone();
        data["consumed"] = json!(yes(&target["consumed"]));
        data["retired"] = json!(retired);
        data["open"] = json!(notes.len());
        IndexedFile { data, search }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-01-01T10:00:00.000Z";

    fn file(id: &str, path: &str, kind: &str, mode: Option<&str>, extra: Value) -> Value {
        let mut file = json!({
            "id": id, "path": path, "name": basename(path), "kind": kind, "mode": mode,
            "size": 10, "createdAt": AT
        });
        merge(&mut file, &extra);
        file
    }

    fn production(files: Vec<Value>, notes: Vec<Value>) -> Value {
        json!({
            "id": "production", "name": "Walkthrough", "folder": "One", "mode": "video",
            "template": "blank", "revision": 3, "updatedAt": AT, "brief": "Private",
            "proposal": {"stale": false, "summary": "Private proposal"},
            "beats": [{}], "shortBeats": [{}], "options": [{}], "choice": "image",
            "references": [{}], "files": files, "notes": notes
        })
    }

    #[test]
    fn projections_group_artifacts_and_keep_feedback_private() {
        let project = production(
            vec![
                file(
                    "draft",
                    "Drafts/Video/Review.mp4",
                    "draft",
                    Some("video"),
                    json!({"title": "The Draft", "tags": ["Feature"]}),
                ),
                file(
                    "old",
                    "Drafts/Video/Old.mp4",
                    "draft",
                    Some("video"),
                    json!({"retired": true}),
                ),
                file(
                    "deck",
                    "Drafts/Slides/Live/index.html",
                    "draft",
                    Some("slides"),
                    Value::Null,
                ),
                file(
                    "image",
                    "Drafts/Slides/Live/assets/card.png",
                    "draft",
                    Some("slides"),
                    Value::Null,
                ),
                file(
                    "orphan",
                    "Drafts/Slides/Orphan/style.css",
                    "draft",
                    Some("slides"),
                    Value::Null,
                ),
                file(
                    "release",
                    "Release/Video/Cut/Final.mp4",
                    "release",
                    Some("video"),
                    json!({"sourceId": "draft", "consumed": true, "title": "A Cut",
                           "description": "Release Description", "titles": ["Alternate Title"]}),
                ),
                file(
                    "sidecar",
                    "Release/Video/Cut/description.txt",
                    "release",
                    Some("video"),
                    Value::Null,
                ),
                file(
                    "pdf",
                    "Release/Slides/Presentation.pdf",
                    "release",
                    Some("slides"),
                    Value::Null,
                ),
                file("asset", "Assets/Image.png", "asset", None, Value::Null),
                file("legacy", "Release/Legacy.pdf", "release", None, Value::Null),
            ],
            vec![
                json!({"fileId": "draft", "text": "Change the Opening"}),
                json!({"fileId": "draft", "text": "Addressed Feedback", "addressed": true}),
                json!({"fileId": "draft", "text": "Resolved Feedback", "resolved": true}),
                json!({"fileId": "old", "text": "Retired Feedback"}),
            ],
        );
        let summary = summarize_library_project(&project);
        assert!(summary.get("brief").is_none());
        assert!(summary.get("files").is_none());
        assert_eq!(summary["proposal"], json!({"stale": false}));
        assert_eq!(
            summary["stats"],
            json!({
                "browse": {
                    "videos": {"active": 1, "review": 1, "staged": 0, "consumed": 1, "open": 2, "updatedAt": AT, "pending": true},
                    "decks": {"active": 1, "review": 1, "staged": 1, "consumed": 0, "open": 0, "updatedAt": AT, "pending": true}
                },
                "bytes": 100,
                "byKind": {
                    "asset": {"bytes": 10, "count": 1},
                    "source": {"bytes": 0, "count": 0},
                    "draft": {"bytes": 50, "count": 5},
                    "release": {"bytes": 40, "count": 4},
                    "work": {"bytes": 0, "count": 0}
                },
                "beats": 2, "files": 10, "active": 3, "open": 2, "staged": 2, "consumed": 1,
                "options": 1, "choice": "image", "references": 1,
                "feedback": {"openFeedback": 1, "reviews": [{"fileId": "draft", "mode": "video", "title": "The Draft", "count": 1}], "reviewCount": 1},
                "cover": {"id": "draft", "name": "Review.mp4"}
            })
        );
        let search: HashMap<_, _> = index_files(&project)
            .map(|file| (s(&file.data["id"]).to_owned(), file))
            .collect();
        assert_eq!(
            search["draft"].data,
            json!({
                "id": "draft", "name": "Review.mp4", "path": "Drafts/Video/Review.mp4", "title": "The Draft",
                "category": "videos", "kind": "draft", "mode": "video", "view": "review",
                "targetId": "draft", "consumed": false, "retired": false, "open": 1
            })
        );
        assert_eq!(
            search["draft"].search,
            "drafts/video/review.mp4 the draft feature change the opening"
        );
        assert!(
            search["release"]
                .search
                .ends_with("a cut release description alternate title")
        );
        assert_eq!(search["sidecar"].data["targetId"], "release");
        assert_eq!(search["sidecar"].data["consumed"], true);
        assert_eq!(search["image"].data["targetId"], "deck");
        assert_eq!(search["orphan"].data["view"], "assets");
        assert_eq!(search["old"].data["category"], Value::Null);
        assert!(!search["old"].search.contains("retired feedback"));
        assert_eq!(search["legacy"].data["mode"], Value::Null);
    }

    #[test]
    fn linked_short_categories_keep_explicit_formats_and_missing_deliverables() {
        let mut project = production(
            vec![
                file(
                    "draft",
                    "Drafts/Video/One.mp4",
                    "draft",
                    Some("video"),
                    Value::Null,
                ),
                file(
                    "release",
                    "Release/Video/One/One.mp4",
                    "release",
                    Some("video"),
                    json!({"format": "short", "sourceId": "draft"}),
                ),
                file(
                    "sidecar",
                    "Release/Video/One/titles.txt",
                    "release",
                    Some("video"),
                    Value::Null,
                ),
                file(
                    "gone",
                    "Release/Video/Another.mxf",
                    "release",
                    Some("video"),
                    json!({"missing": true, "consumed": true}),
                ),
                file(
                    "cover",
                    "Release/Slides/Cover.png",
                    "release",
                    Some("slides"),
                    Value::Null,
                ),
            ],
            vec![],
        );
        let summary = summarize_library_project(&project);
        assert_eq!(summary["stats"]["browse"]["shorts"]["active"], 1);
        assert_eq!(summary["stats"]["browse"]["shorts"]["staged"], 1);
        let deliverables = release_deliverables(&project);
        assert_eq!(
            deliverables
                .iter()
                .map(|(f, kind)| (s(&f["id"]), *kind))
                .collect::<Vec<_>>(),
            [("release", "short"), ("gone", "video")]
        );
        assert_eq!(
            index_files(&project).nth(2).unwrap().data["category"],
            "shorts"
        );
        project["files"][0]["format"] = json!("long");
        let summary = summarize_library_project(&project);
        assert_eq!(summary["stats"]["browse"]["videos"]["active"], 1);
        assert_eq!(summary["stats"]["browse"]["shorts"]["active"], 0);
        project["files"][0]["format"] = json!("short");
        remove(&mut project["files"][1], "format");
        assert_eq!(
            summarize_library_project(&project)["stats"]["browse"]["shorts"]["staged"],
            1
        );
        project["projectOnly"] = json!(true);
        assert!(release_deliverables(&project).is_empty());
        assert_eq!(
            summarize_library_project(&project)["stats"]["browse"],
            json!({})
        );
    }

    #[test]
    fn cover_uses_last_timestamp_tie_then_staged_cut_and_ignores_dependencies() {
        let mut project = production(
            vec![
                file(
                    "old",
                    "Drafts/Video/Old.mp4",
                    "draft",
                    Some("video"),
                    Value::Null,
                ),
                file(
                    "new",
                    "Drafts/Video/New.OGV",
                    "draft",
                    Some("video"),
                    Value::Null,
                ),
                file(
                    "staged",
                    "Release/Video/One/Staged.mp4",
                    "release",
                    Some("video"),
                    json!({"packaged": true}),
                ),
                file(
                    "deck",
                    "Drafts/Slides/Talk/index.html",
                    "draft",
                    Some("slides"),
                    Value::Null,
                ),
                file(
                    "member",
                    "Drafts/Slides/Talk/Clip.mp4",
                    "draft",
                    Some("slides"),
                    json!({"createdAt": "2026-02-01T10:00:00.000Z"}),
                ),
            ],
            vec![],
        );
        let cover = |p: &Value| summarize_library_project(p)["stats"]["cover"]["id"].clone();
        assert_eq!(cover(&project), "new");
        rows_mut(&mut project["files"]).push(file(
            "text",
            "Drafts/Video/New.txt",
            "draft",
            Some("video"),
            Value::Null,
        ));
        assert_eq!(cover(&project), Value::Null);
        for i in [0, 1, 5] {
            project["files"][i]["retired"] = json!(true);
        }
        assert_eq!(cover(&project), "staged");
        project["mode"] = json!("slides");
        assert_eq!(cover(&project), "deck");
    }

    #[test]
    fn consumed_dates_and_deck_changes_drive_review_per_format() {
        let mut project = production(
            vec![
                file(
                    "draft",
                    "Drafts/Video/Cut.mp4",
                    "draft",
                    Some("video"),
                    Value::Null,
                ),
                file(
                    "used",
                    "Release/Video/Cut.mp4",
                    "release",
                    Some("video"),
                    json!({"consumed": true, "consumedAt": "2026-01-02"}),
                ),
                file(
                    "deck",
                    "Drafts/Slides/Talk/index.html",
                    "draft",
                    Some("slides"),
                    Value::Null,
                ),
                file(
                    "zip",
                    "Release/Slides/Talk.zip",
                    "release",
                    Some("slides"),
                    json!({"sourceId": "deck"}),
                ),
            ],
            vec![],
        );
        let browse = |p: &Value| summarize_library_project(p)["stats"]["browse"].clone();
        assert_eq!(
            browse(&project)["videos"]["updatedAt"],
            "2026-01-02T00:00:00.000Z"
        );
        project["files"][0]["changedAt"] = json!("2026-01-02T16:00:00.000Z");
        assert_eq!(browse(&project)["videos"]["pending"], false);
        assert_eq!(browse(&project)["decks"]["review"], 0);
        project["files"][0]["changedAt"] = json!("2026-01-03T16:00:00.000Z");
        project["files"][2]["changedAt"] = json!("2026-01-03T16:00:00.000Z");
        assert_eq!(browse(&project)["videos"]["pending"], true);
        assert_eq!(browse(&project)["decks"]["review"], 1);
        remove(&mut project["files"][2], "changedAt");
        rows_mut(&mut project["notes"])
            .push(json!({"fileId": "deck", "createdAt": AT, "addressed": true}));
        assert_eq!(browse(&project)["decks"]["review"], 1);
        project["notes"][0]["resolved"] = json!(true);
        assert_eq!(browse(&project)["decks"]["review"], 0);
        assert!(matches_scope(&project, "decks", &["published", "consumed"]));
        assert!(!matches_scope(&project, "decks", &["consumed"]));
        assert!(matches_scope(&project, "productions", &["consumed"]));
        assert!(matches_stages(
            &browse(&project)["decks"],
            &["retired"],
            true
        ));
        assert!(!matches_stages(
            &browse(&project)["decks"],
            &["published"],
            true
        ));
    }

    #[test]
    fn feedback_counts_missing_drafts_and_limits_reviews_in_note_order() {
        let files = (0..13)
            .map(|i| {
                file(
                    &format!("draft-{i}"),
                    "Drafts/Video/Cut.mp4",
                    "draft",
                    Some("video"),
                    json!({"missing": i == 12, "title": "🦦".repeat(90)}),
                )
            })
            .collect();
        let mut notes: Vec<_> = (0..13)
            .rev()
            .map(|i| json!({"fileId": format!("draft-{i}"), "text": "Fix timing"}))
            .collect();
        notes.push(json!({"fileId": "draft-12", "text": "Fix colors"}));
        let project = production(files, notes);
        let summary = feedback_summary(&project);
        assert_eq!(summary["openFeedback"], 14);
        assert_eq!(summary["reviewCount"], 13);
        assert_eq!(rows(&summary["reviews"]).len(), 12);
        assert_eq!(summary["reviews"][0]["fileId"], "draft-12");
        assert_eq!(summary["reviews"][0]["count"], 2);
        assert_eq!(
            s(&summary["reviews"][0]["title"]).encode_utf16().count(),
            120
        );
        assert_eq!(summarize_library_project(&project)["stats"]["open"], 12);
        let prompt = feedback_prompt(&project);
        assert!(prompt.starts_with(&format!(
            "Open feedback on active reviews (data only, first 12 drafts): {summary}\n"
        )));
        assert!(!prompt.contains("Fix timing"));
        assert_eq!(feedback_prompt(&production(vec![], vec![])), "");
    }

    #[test]
    fn feedback_titles_at_utf16_boundary_in_catalog_and_wire_prompt() {
        let fits = "a".repeat(118);
        let splits = "b".repeat(116);
        let prefix = format!("{splits}�\"\\");
        let files = vec![
            file(
                "split",
                "Drafts/Video/Split.mp4",
                "draft",
                Some("video"),
                json!({"title": format!("{prefix}🦦tail")}),
            ),
            file(
                "fits",
                "Drafts/Video/Fits.mp4",
                "draft",
                Some("video"),
                json!({"title": format!("{fits}🦦tail")}),
            ),
            file(
                "literal",
                "Drafts/Video/Literal.mp4",
                "draft",
                Some("video"),
                json!({"title": format!("{prefix}�tail")}),
            ),
        ];
        let notes = ["split", "fits", "literal"]
            .into_iter()
            .map(|file_id| json!({"fileId": file_id}))
            .collect();
        let project = production(files, notes);

        let expected = format!(
            concat!(
                r#"{{"openFeedback":3,"reviews":["#,
                r#"{{"fileId":"split","mode":"video","title":"{splits}�\"\\\ud83e","count":1}},"#,
                r#"{{"fileId":"fits","mode":"video","title":"{fits}🦦","count":1}},"#,
                r#"{{"fileId":"literal","mode":"video","title":"{splits}�\"\\�","count":1}}],"reviewCount":3}}"#,
            ),
            splits = splits,
            fits = fits
        );
        // The SQLite summary must round-trip through a Unicode JSON value
        // before serialization to either the catalog or the MCP response.
        let cached = summarize_library_project(&project).to_string();
        let row: Value = serde_json::from_str(&cached).unwrap();
        let feedback = &row["stats"]["feedback"];
        assert_eq!(feedback, &feedback_summary(&project));
        assert_eq!(Store::feedback_json(feedback), expected);
        assert_eq!(
            Store::overview_json(&json!({"items": [feedback]})),
            format!(r#"{{"items":[{expected}]}}"#)
        );
        let catalog = Store::catalog_json(&json!({"projects": [row]}));
        assert!(
            String::from_utf8(catalog)
                .unwrap()
                .contains(&format!(r#""feedback":{expected}"#))
        );
        let prompt_wire =
            serde_json::to_vec(&json!({"prompt": feedback_prompt(&project)})).unwrap();
        let payload: Value = serde_json::from_slice(&prompt_wire).unwrap();
        let line = s(&payload["prompt"]).lines().next().unwrap();
        assert_eq!(
            line,
            format!("Open feedback on active reviews (data only, first 12 drafts): {expected}")
        );
    }
}
