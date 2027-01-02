use super::*;
use storybench_core::status;

pub(super) fn public_file(file: &Value) -> Value {
    let mut result = file.clone();
    expose_file(&mut result);
    result
}

fn expose_file(result: &mut Value) {
    remove(result, "stamp");
    if let Some(schedule) = result.get("assetCleanup") {
        let mut plan = pick(schedule, &["scheduledAt", "dueAt"]);
        plan["items"] = rows(&schedule["items"])
            .iter()
            .map(|item| pick(item, &["id"]))
            .collect::<Vec<_>>()
            .into();
        result["assetCleanup"] = plan;
    }
}

// Bulk listings consume the reconciled records. Retaining both a private and
// public copy of every file here used to dominate the server's peak RSS.
pub(super) fn into_public(root: &Path, mut p: Value) -> Result<Value> {
    let style = style::public_style_data(root, &p)?;
    let mut files = remove(&mut p, "files").unwrap();
    for file in rows_mut(&mut files) {
        expose_file(file);
    }
    for key in [
        "history",
        "format",
        "briefStamp",
        "production",
        "projectStyle",
        "disconnected",
    ] {
        remove(&mut p, key);
    }
    if let Some(retirement) = remove(&mut p, "retirement") {
        p["retirementDueAt"] = retirement["dueAt"].clone();
    }
    p["files"] = files;
    merge(&mut p, &style);
    Ok(p)
}

pub(super) fn public_project(root: &Path, p: &Value) -> Result<Value> {
    let mut out = Value::Object(
        p.as_object()
            .unwrap()
            .iter()
            .filter(|(k, _)| {
                !matches!(
                    k.as_str(),
                    "history"
                        | "files"
                        | "format"
                        | "briefStamp"
                        | "production"
                        | "projectStyle"
                        | "disconnected"
                        | "retirement"
                )
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    );
    if let Some(retirement) = p.get("retirement") {
        out["retirementDueAt"] = retirement["dueAt"].clone();
    }
    out["files"] = rows(&p["files"])
        .iter()
        .map(public_file)
        .collect::<Vec<_>>()
        .into();
    merge(&mut out, &style::public_style_data(root, p)?);
    Ok(out)
}

pub(super) fn selected_project(root: &Path, p: &Value) -> Result<Value> {
    let mut result = public_project(root, p)?;
    if has(p, "productionId") {
        match primary_for(root, p) {
            Ok(primary) => {
                if yes(&primary["retired"]) {
                    result["retired"] = true.into();
                }
                result["productionName"] = primary["productionName"].clone();
                if yes(&primary["projectOnly"]) {
                    result["projectStyle"] = primary["style"].clone();
                }
            }
            Err(err) if matches!(status(&err), 404 | 409) => result["disconnected"] = true.into(),
            Err(err) => return Err(err),
        }
    }
    Ok(result)
}

pub(super) fn commit(
    root: &Path,
    p: &mut Value,
    actor: &str,
    summary: impl Into<String>,
) -> Result<()> {
    record(root, p, actor, summary.into(), None)
}
pub(super) fn record(
    root: &Path,
    p: &mut Value,
    actor: &str,
    mut summary: String,
    retiring: Option<Vec<Value>>,
) -> Result<()> {
    // Reopening related work revokes any previously approved expiry.
    for i in 0..rows(&p["files"]).len() {
        let file = &p["files"][i];
        if has(file, "assetCleanup") && !cleanup::cleanup_block(p, file).is_empty() {
            summary.push_str(" · cancelled cleanup for ");
            summary.push_str(s(&file["name"]));
            remove(&mut p["files"][i], "assetCleanup");
        }
    }
    let at = now();
    let revision = n(&p["revision"]) + 1;
    p["revision"] = revision.into();
    p["updatedAt"] = at.clone().into();
    rows_mut(&mut p["history"])
        .push(json!({"revision":revision,"actor":actor,"summary":summary,"at":at}));
    if let Some(mut members) = retiring {
        let due = iso(Utc::now().timestamp_millis() + GRACE_PERIOD);
        members[0] = p.clone();
        let key = cleanup::cleanup_key(root, true)?.unwrap();
        let plan = retirement::plan(root, &members, &key, &due)?;
        p["retirement"] = json!({"dueAt":due,"signature":plan.signature});
    } else {
        remove(p, "retirement");
    }
    let location = root.join(s(&p["folder"])).join(MANIFEST);
    write_json(&location, p)
}

fn track_deck(path: &str, changed: &mut HashSet<String>) {
    if let Some(name) = path
        .strip_prefix("Drafts/Slides/")
        .and_then(|x| x.split_once('/'))
        .map(|x| x.0)
    {
        changed.insert(format!("Drafts/Slides/{name}"));
    }
}
pub(super) fn reconcile(root: &Path, p: &mut Value) -> Result<()> {
    reconcile_observed(root, p, |_| {})
}
pub(super) fn reconcile_observed(
    root: &Path,
    p: &mut Value,
    observe: impl FnMut(&Path),
) -> Result<()> {
    let mut seen = files::walk(&root.join(s(&p["folder"])), observe)?;
    let mut brief_changed = false;
    if yes(&p["projectOnly"]) {
        let stamp = seen
            .shift_remove("PROJECT.md")
            .map(|info| Value::from(fingerprint(&info)));
        brief_changed = stamp.as_ref() != p.get("briefStamp");
        if let Some(stamp) = stamp {
            p["briefStamp"] = stamp;
        } else {
            remove(p, "briefStamp");
        }
    }
    let at = now();
    let mut changed_decks = HashSet::new();
    let mut edited = 0;
    let mut cleared = String::new();
    let old = std::mem::take(rows_mut(&mut p["files"]));
    let before = old.len();
    let mut files = Vec::with_capacity(before.max(seen.len()));
    let mut matched = vec![false; seen.len()];
    for mut file in old {
        let relative = s(&file["path"]);
        let info = seen.get_full(relative).map(|(index, _, info)| {
            matched[index] = true;
            info
        });
        let stamp = info.map(fingerprint);
        if stamp.as_deref() != file["stamp"].as_str() {
            if p["choice"] == file["id"] {
                p["choice"] = Value::Null;
                cleared = format!(" · cleared graphic choice · {}", s(&file["name"]));
            }
            track_deck(relative, &mut changed_decks);
            let Some(info) = info else { continue };
            let (kind, mode) = classify(relative, p, false);
            remove(&mut file, "assetCleanup");
            merge(
                &mut file,
                &json!({"kind":kind,"mode":mode,"stamp":stamp,"size":info.len(),"managed":false,"changedAt":at}),
            );
            edited += 1;
        }
        files.push(file);
    }
    let removed = before - files.len();
    if removed != 0 {
        let ids = files
            .iter()
            .map(|f| s(&f["id"]).to_owned())
            .collect::<HashSet<_>>();
        for file in &mut files {
            deliverables::unlink_missing(file, &ids);
        }
        rows_mut(&mut p["options"]).retain(|opt| ids.contains(s(&opt["fileId"])));
        for key in ["beats", "shortBeats"] {
            if let Some(beats) = p.get_mut(key).and_then(Value::as_array_mut) {
                for beat in beats {
                    rows_mut(&mut beat["assets"]).retain(|id| ids.contains(s(id)));
                }
            }
        }
    }
    let added = seen.len() - files.len();
    for ((relative, info), known) in seen.into_iter().zip(matched) {
        if known {
            continue;
        }
        track_deck(&relative, &mut changed_decks);
        files.push(file_record(p, &relative, &info, false, &at));
    }
    if !changed_decks.is_empty() {
        for file in &mut files {
            if file["name"] == "index.html"
                && file["createdAt"] != at
                && changed_decks.contains(dirname(s(&file["path"])))
            {
                file["changedAt"] = at.clone().into();
            }
        }
    }
    p["files"] = files.into();
    let references = style::refresh_references(root, p)?;
    if added + edited + removed > 0 || references || brief_changed {
        let suffix = if brief_changed {
            " · Project brief changed"
        } else {
            ""
        };
        commit(
            root,
            p,
            "system",
            format!(
                "On disk · {added} added, {edited} changed, {removed} missing{cleared}{suffix}"
            ),
        )?;
    }
    Ok(())
}

// JSON.parse has one numeric type. An integral exponent or decimal spelling
// must pass exactly the same checks as its integer equivalent.
fn normalize_numbers(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(normalize_numbers),
        Value::Object(object) => object.values_mut().for_each(normalize_numbers),
        Value::Number(number) if number.is_f64() => {
            let x = number.as_f64().unwrap();
            if x.fract() == 0.0 && x.abs() <= MAX_INTEGER as f64 {
                *value = Value::from(x as i64);
            }
        }
        _ => {}
    }
}

fn defaults(p: &mut Value) {
    if !has(p, "options") {
        p["options"] = json!([]);
    }
    if !has(p, "choice") {
        p["choice"] = Value::Null;
    }
    style::discard_legacy_routing(p);
    if !has(p, "references") {
        p["references"] = json!([]);
    }
    if !has(p, "proposal") {
        p["proposal"] = Value::Null;
    }
}

fn validate_manifest(p: &mut Value) -> Result<()> {
    check!(
        p["format"] == 1
            && valid_id(&p["id"])
            && timestamp(&p["updatedAt"])
            && positive(&p["revision"])
            && ["files", "beats", "notes", "history"]
                .iter()
                .all(|&k| p[k].is_array()),
        "Unsupported Storybench manifest"
    );
    check!(
        rows(&p["history"]).len() as u64 == n(&p["revision"])
            && rows(&p["history"]).iter().enumerate().all(|(i, event)| {
                event["revision"] == i + 1
                    && timestamp(&event["at"])
                    && matches!(s(&event["actor"]), "user" | "agent" | "system")
                    && event["summary"].is_string()
            }),
        "Invalid production history"
    );
    let mut ids = HashSet::new();
    let mut paths = HashSet::new();
    check!(
        rows(&p["files"])
            .iter()
            .all(|f| ids.insert(s(&f["id"])) && paths.insert(s(&f["path"]))),
        "Duplicate file entry"
    );
    for file in rows(&p["files"]) {
        let path = relative_path(s(&file["path"]))?;
        let (kind, mode) = classify(path, p, yes(&file["managed"]));
        if let Some(plan) = file.get("assetCleanup") {
            check!(
                file["kind"] == "release"
                    && yes(&file["consumed"])
                    && file["mode"] == "video"
                    && movie(s(&file["name"]))
                    && timestamp(&plan["scheduledAt"])
                    && timestamp(&plan["dueAt"])
                    && to_millis(&plan["dueAt"]).unwrap()
                        - to_millis(&plan["scheduledAt"]).unwrap()
                        == GRACE_PERIOD
                    && plan["signature"].is_string()
                    && !rows(&plan["items"]).is_empty()
                    && rows(&plan["items"])
                        .iter()
                        .all(|item| valid_id(&item["id"]) && item["stamp"].is_string()),
                "Invalid release cleanup schedule"
            );
        }
        check!(
            valid_id(&file["id"])
                && file["kind"] == kind
                && file.get("mode") == Some(&json!(mode))
                && file["name"] == basename(path)
                && whole(&file["size"])
                && file["pinned"].is_boolean()
                && file["managed"].is_boolean()
                && file["stamp"].is_string()
                && timestamp(&file["createdAt"])
                && file.get("managedAt").is_none_or(timestamp)
                && file.get("changedAt").is_none_or(timestamp),
            "Invalid file metadata"
        );
    }
    check!(
        rows(&p["notes"])
            .iter()
            .all(|note| valid_id(&note["fileId"])
                && note.get("fromFileId").is_none_or(valid_id)
                && timestamp(&note["createdAt"])),
        "Invalid review target"
    );
    deliverables::validate(p)?;
    defaults(p);
    if let Some(retired) = p.get("retired") {
        check!(retired.is_boolean(), "Invalid retirement status");
    }
    if let Some(plan) = p.get("retirement") {
        check!(
            yes(&p["retired"]) && timestamp(&plan["dueAt"]) && plan["signature"].is_string(),
            "Invalid retirement schedule"
        );
    }
    if let Some(archived) = p.get("archived") {
        check!(archived.is_boolean(), "Invalid archive status");
    }
    if has(p, "projectOnly") {
        check!(
            yes(&p["projectOnly"])
                && p["outputIds"].is_array()
                && p["productionName"] == p["name"]
                && p["template"] == "blank"
                && rows(&p["beats"]).is_empty()
                && rows(&p["notes"]).is_empty()
                && rows(&p["options"]).is_empty()
                && s(&p["brief"]).is_empty(),
            "Invalid project"
        );
    }
    if has(p, "fixedMode") {
        check!(
            yes(&p["fixedMode"]) && valid_id(&p["productionId"]),
            "Invalid production format"
        );
    }
    if let Some(source) = p.get("sourceId") {
        check!(
            yes(&p["fixedMode"])
                && valid_id(source)
                && *source != p["id"]
                && *source != p["productionId"],
            "Invalid production source"
        );
    }
    if let Some(parent) = p.get("productionId") {
        check!(
            valid_id(parent) && *parent != p["id"],
            "Invalid production parent"
        );
    }
    if has(p, "outputIds") || has(p, "productionName") {
        let mut seen = HashSet::new();
        check!(
            !has(p, "productionId")
                && p["outputIds"].is_array()
                && rows(&p["outputIds"])
                    .iter()
                    .all(|id| valid_id(id) && *id != p["id"] && seen.insert(s(id))),
            "Invalid production membership"
        );
        string(&p["productionName"], "Production name", 140, true)?;
    }
    style::validate_style_data(p)?;
    let keys = [
        "name", "brief", "template", "mode", "beats", "style", "notes", "options", "choice",
    ];
    check!(keys.iter().all(|k| has(p, k)), "Invalid project data");
    let mut editable = pick(p, &keys);
    if has(p, "shortBeats") {
        editable["shortBeats"] = p["shortBeats"].clone();
    }
    // Validation uses the same normalizers as edits, including legacy optional
    // beat fields. Keep history and unrelated metadata out of the scratch copy.
    let mut normalized = pick(
        p,
        &[
            "notes",
            "mode",
            "fixedMode",
            "projectOnly",
            "productionName",
            "beats",
            "shortBeats",
            "options",
            "choice",
        ],
    );
    // The edit normalizers inspect attachments but never edit the file list.
    normalized["files"] = p["files"].take();
    patch_project(&mut normalized, &editable)?;
    p["files"] = normalized["files"].take();
    check!(
        editable
            .as_object()
            .unwrap()
            .iter()
            .all(|(k, v)| normalized[k] == *v),
        "Invalid project data"
    );
    Ok(())
}

pub(super) struct Entry {
    pub folder: String,
    pub location: PathBuf,
    pub stamp: String,
}

pub(super) fn inventory(root: &Path, warnings: &mut Vec<String>) -> Result<(Vec<Entry>, bool)> {
    let mut result = Vec::new();
    let mut dirs = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        if !name.as_encoded_bytes().starts_with(b".") && entry.file_type()?.is_dir() {
            dirs.push(name);
        }
    }
    let count = dirs.len();
    dirs.sort_unstable();
    for name in dirs {
        let location = root.join(&name).join(MANIFEST);
        let folder = name
            .into_string()
            .unwrap_or_else(|name| name.to_string_lossy().into_owned());
        let read = || -> Result<Option<String>> {
            let Some(info) = lstat(&location)? else {
                return Ok(None);
            };
            relative_path(&folder)?;
            check!(info.is_file(), "Invalid metadata file");
            Ok(Some(fingerprint(&info)))
        };
        match read() {
            Ok(Some(stamp)) => result.push(Entry {
                folder,
                location,
                stamp,
            }),
            Ok(None) => (),
            Err(err) => warnings.push(format!("{folder} · {err}")),
        }
    }
    let complete = count == result.len();
    Ok((result, complete))
}

// Keep only the identity and digest of validated input. A bulk sweep must
// not clone every manifest just to evict the last few parsed copies.
struct Known {
    stamp: String,
    id: String,
    digest: String,
}

static KNOWN: LazyLock<Mutex<IndexMap<PathBuf, Known>>> = LazyLock::new(Default::default);

pub(super) fn known_stamp(location: &Path) -> Option<String> {
    KNOWN.lock().get(location).map(|known| known.stamp.clone())
}

fn duplicate(folder: &str) -> anyhow::Error {
    error(
        400,
        format!("Duplicate project ID in {folder}. Move one copy outside this workspace."),
    )
}

/// The fingerprint is from the actual manifest directory entry. No decision
/// about a file, folder or mutation is based on the search projection.
pub(super) fn read_manifest(entry: &Entry) -> Result<Value> {
    let mut file = read_nofollow(&entry.location)?;
    let info = fstat(&file)?;
    check!(
        info.is_file() && fingerprint(&info) == entry.stamp,
        "Invalid metadata file"
    );
    let mut bytes = Vec::with_capacity((info.len() as usize).min(1 << 20) + 1);
    file.read_to_end(&mut bytes)?;
    let digest = sha256(&bytes);
    let validated = KNOWN
        .lock()
        .get(&entry.location)
        .is_some_and(|known| known.stamp == entry.stamp && known.digest == digest);
    let mut p: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes))?;
    normalize_numbers(&mut p);
    if validated {
        defaults(&mut p);
    } else {
        validate_manifest(&mut p)?;
        let mut known = KNOWN.lock();
        if known.len() >= 16384 {
            known.swap_remove_index(0);
        }
        known.insert(
            entry.location.clone(),
            Known {
                stamp: entry.stamp.clone(),
                id: s(&p["id"]).to_owned(),
                digest,
            },
        );
    }
    p["folder"] = entry.folder.clone().into();
    Ok(p)
}

pub(super) fn visit_projects(
    root: &Path,
    warnings: &mut Vec<String>,
    wanted: Option<&str>,
    mut visit: impl FnMut(Entry, Value, &mut Vec<String>) -> Result<()>,
) -> Result<()> {
    let mut ids = HashSet::new();
    for entry in inventory(root, warnings)?.0 {
        if let Some(wanted) = wanted {
            let known = KNOWN.lock();
            if let Some(saved) = known.get(&entry.location)
                && saved.stamp == entry.stamp
                && saved.id != wanted
            {
                if !ids.insert(saved.id.clone()) {
                    return Err(duplicate(&entry.folder));
                }
                continue;
            }
        }
        match read_manifest(&entry) {
            Ok(p) => {
                if !ids.insert(s(&p["id"]).to_owned()) {
                    return Err(duplicate(&entry.folder));
                }
                if wanted.is_none_or(|id| p["id"] == id) {
                    visit(entry, p, warnings)?;
                }
            }
            Err(err) => warnings.push(format!("{} · {err}", entry.folder)),
        }
    }
    Ok(())
}
pub(super) fn read_projects(root: &Path, warnings: &mut Vec<String>) -> Result<Vec<Value>> {
    let mut projects = Vec::new();
    visit_projects(root, warnings, None, |_, project, _| {
        projects.push(project);
        Ok(())
    })?;
    Ok(projects)
}
pub(super) fn available(root: &Path, warnings: &mut Vec<String>) -> Result<Vec<Value>> {
    let mut projects = Vec::new();
    for mut p in read_projects(root, warnings)? {
        match reconcile(root, &mut p) {
            Ok(()) => projects.push(p),
            Err(err) => warnings.push(format!("{} · {err}", s(&p["folder"]))),
        }
    }
    Ok(projects)
}
pub(super) fn project_for(root: &Path, id: &str, refresh: bool) -> Result<Value> {
    let mut project = None;
    visit_projects(root, &mut vec![], Some(id), |_, p, _| {
        project = Some(p);
        Ok(())
    })?;
    let mut p = project.ok_or_else(|| error(404, "Production not found"))?;
    if refresh {
        reconcile(root, &mut p)?;
    }
    Ok(p)
}
pub(super) fn current_project(root: &Path, id: &str, revision: Option<u64>) -> Result<Value> {
    let p = project_for(root, id, true)?;
    check!(
        revision.is_none_or(|r| p["revision"] == r),
        "Production changed. Reload before saving.",
        409
    );
    Ok(p)
}
pub(super) fn primary_for(root: &Path, p: &Value) -> Result<Value> {
    if !has(p, "productionId") {
        return Ok(p.clone());
    }
    let parent = project_for(root, s(&p["productionId"]), false)?;
    check!(
        rows(&parent["outputIds"]).contains(&p["id"]),
        "Production is missing its project link.",
        409
    );
    Ok(parent)
}
