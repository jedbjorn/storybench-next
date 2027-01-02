use super::*;
use hmac::{Hmac, Mac};
use sha2::Sha256;

pub type Purge<'a> = dyn FnMut(&[String]) -> Result<()> + 'a;

fn artifact_folder(file: &Value) -> &str {
    let path = s(&file["path"]);
    path.match_indices('/')
        .nth(2)
        .map_or(path, |(i, _)| &path[..i])
}
fn release_package(file: &Value) -> bool {
    file["mode"] == "video"
        && (has(file, "sourceId") || yes(&file["packaged"]))
        && s(&file["path"]).split('/').count() == 4
        && movie(s(&file["name"]))
}
fn active<'a>(p: &'a Value, kind: &str) -> Vec<&'a Value> {
    let group = |f: &Value| {
        if kind == "draft" {
            storybench_core::is_deck_path(s(&f["path"]))
        } else {
            release_package(f)
        }
    };
    let files = rows(&p["files"])
        .iter()
        .filter(|f| f["kind"] == kind && !f["mode"].is_null() && !truthy(&f["missing"]))
        .collect::<Vec<_>>();
    let groups = files
        .iter()
        .filter(|f| group(f))
        .map(|f| artifact_folder(f))
        .collect::<HashSet<_>>();
    files
        .into_iter()
        .filter(|f| !yes(&f["retired"]) && (group(f) || !groups.contains(artifact_folder(f))))
        .collect()
}

fn specimens<'a>(project: &'a Value, global: &'a Value) -> impl Iterator<Item = &'a Value> {
    [&project["proposal"], global]
        .into_iter()
        .flat_map(|proposal| rows(&proposal["specimens"]))
        .filter(|item| item["projectId"] == project["id"])
        .map(|item| &item["fileId"])
}
pub(super) fn protected_files(project: &Value, global: &Value) -> HashSet<String> {
    let mut ids = HashSet::new();
    let mut hold = |id: &Value| {
        if let Some(id) = id.as_str() {
            ids.insert(id.to_owned());
        }
    };
    for key in ["choice", "coverId", "coverFileId"] {
        hold(&project[key]);
    }
    hold(&project["cover"]["id"]);
    for id in beats(project).flat_map(|b| rows(&b["assets"])) {
        hold(id);
    }
    for note in rows(&project["notes"]) {
        hold(&note["fileId"]);
        hold(&note["fromFileId"]);
    }
    for row in rows(&project["references"])
        .iter()
        .chain(rows(&project["options"]))
    {
        hold(&row["fileId"]);
    }
    for id in specimens(project, global) {
        hold(id);
    }
    for file in rows(&project["files"]) {
        for id in rows(&file["thumbnailIds"]) {
            hold(id);
        }
        for key in [
            "thumbnailId",
            "thumbnailSourceId",
            "captionId",
            "captionSourceId",
            "coverId",
            "posterId",
            "sourceId",
            "previousId",
            "titlesId",
            "descriptionId",
        ] {
            hold(&file[key]);
        }
    }
    ids
}
pub(super) fn cleanup_block(project: &Value, release: &Value) -> &'static str {
    let releases = active(project, "release");
    if !releases.iter().any(|file| {
        file["id"] == release["id"] && file["mode"] == "video" && movie(s(&file["name"]))
    }) {
        return "Choose a video release before scheduling cleanup.";
    }
    if releases
        .iter()
        .any(|file| file["id"] != release["id"] && !yes(&file["consumed"]))
    {
        return "Cleanup is paused while other releases are still staged.";
    }
    let mut delivered = HashMap::<&str, &str>::new();
    for file in releases {
        let date = s(&file["createdAt"]);
        delivered
            .entry(s(&file["sourceId"]))
            .and_modify(|at| *at = (*at).max(date))
            .or_insert(date);
    }
    if active(project, "draft").iter().any(|file| {
        delivered
            .get(s(&file["id"]))
            .is_none_or(|at| s(&file["changedAt"]) > *at)
    }) {
        return "Cleanup is paused while active drafts have no consumed release.";
    }
    ""
}
fn candidates<'a>(
    project: &'a Value,
    release: &Value,
    global: &Value,
) -> (Vec<&'a Value>, &'static str) {
    let blocked = cleanup_block(project, release);
    if !blocked.is_empty() {
        return (Vec::new(), blocked);
    }
    let keep = protected_files(project, global);
    let roots = rows(&project["files"])
        .iter()
        .filter_map(html_folder)
        .collect::<HashSet<_>>();
    let referenced = rows(&project["references"])
        .iter()
        .map(|r| s(&r["path"]))
        .collect::<HashSet<_>>();
    let files = rows(&project["files"])
        .iter()
        .filter(|f| {
            let path = s(&f["path"]);
            if !yes(&f["managed"])
                || s(&f["changedAt"]) > managed_at(f)
                || yes(&f["pinned"])
                || truthy(&f["missing"])
                || keep.contains(s(&f["id"]))
                || files::html_root(&roots, path).is_some()
                || referenced.contains(path)
            {
                return false;
            }
            if f["kind"] == "work" {
                return f["name"] != "source-masked.mp4" && path.starts_with("Work/");
            }
            f["kind"] == "asset"
                && path.starts_with("Assets/")
                && matches!(
                    ext(s(&f["name"])).as_str(),
                    "avif" | "gif" | "jpg" | "jpeg" | "png" | "webp" | "srt" | "vtt" | "txt"
                )
        })
        .collect();
    (files, blocked)
}
pub fn cleanup_candidates(project: &Value, release: &Value, global: &Value) -> Value {
    let (files, blocked) = candidates(project, release, global);
    json!({"files":files,"blocked":blocked})
}

fn managed_at(file: &Value) -> &str {
    file["managedAt"]
        .as_str()
        .unwrap_or_else(|| s(&file["createdAt"]))
}
fn legacy(file: &Value) -> bool {
    let path = s(&file["path"]);
    if has(file, "retired")
        || file["kind"] != "draft"
        || !yes(&file["managed"])
        || n(&file["size"]) == 0
        || path.split('/').count() != 3
        || classify(path, &Value::Null, false).1 != file["mode"].as_str()
    {
        return false;
    }
    if file["mode"] == "video" {
        movie(s(&file["name"]))
    } else {
        file["mode"] == "slides" && ext(s(&file["name"])) == "pdf"
    }
}
fn eligible<'a>(p: &'a Value, policy: &Value, now: i64, global: &Value) -> Vec<&'a Value> {
    let mut keep = rows(&p["notes"])
        .iter()
        .filter(|note| !yes(&note["resolved"]))
        .map(|note| s(&note["fileId"]))
        .collect::<HashSet<_>>();
    keep.extend(beats(p).flat_map(|b| rows(&b["assets"])).map(s));
    keep.extend(rows(&p["references"]).iter().map(|r| s(&r["fileId"])));
    keep.extend(specimens(p, global).map(s));
    let mut ordered = rows(&p["files"]).iter().collect::<Vec<_>>();
    ordered.sort_by_key(|file| managed_at(file));
    let mut next = HashMap::new();
    let mut expired = Vec::new();
    for file in ordered.into_iter().rev() {
        let path = s(&file["path"]);
        let at = file.get("managedAt").unwrap_or(&file["createdAt"]);
        let (since, days) = if legacy(file) {
            (next.insert(s(&file["mode"]), at), n(&policy["draftDays"]))
        } else if file["kind"] == "work"
            && file["name"] != "source-masked.mp4"
            && yes(&file["managed"])
            && (path.starts_with("Work/") || files::pipeline_work(path))
        {
            (Some(at), n(&policy["workDays"]))
        } else {
            continue;
        };
        if keep.contains(s(&file["id"])) || yes(&file["pinned"]) {
            continue;
        }
        if since
            .and_then(to_millis)
            .is_some_and(|at| now - at >= days as i64 * 86_400_000)
        {
            expired.push(file);
        }
    }
    expired
}
fn can_remove(root: &Path, p: &Value, file: &Value, scheduled: bool) -> Result<bool> {
    let path = s(&file["path"]);
    let kind = s(&file["kind"]);
    check!(
        (matches!(kind, "draft" | "work")
            || (scheduled && kind == "asset" && path.starts_with("Assets/")))
            && classify(path, p, yes(&file["managed"])).0 == kind,
        "File does not belong to an expiring category"
    );
    let target = checked_path(&root.join(s(&p["folder"])), path)?;
    Ok(lstat(&target)?.is_some_and(|info| {
        info.is_file() && links(&info) == 1 && fingerprint(&info) == file["stamp"]
    }))
}

pub(super) fn cleanup_key(root: &Path, create: bool) -> Result<Option<Vec<u8>>> {
    let location = root.join(".storybench/cleanup.key");
    if let Some(info) = lstat(&location)? {
        check!(
            info.is_file() && links(&info) == 1 && info.len() == 32,
            "Invalid cleanup key"
        );
        return Ok(Some(fs::read(location)?));
    }
    if !create {
        return Ok(None);
    }
    let mut key = vec![0u8; 32];
    getrandom::fill(&mut key).map_err(|e| anyhow::anyhow!("{e}"))?;
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.create_new(true).write(true).open(location)?;
    file.write_all(&key)?;
    file.sync_all()?;
    Ok(Some(key))
}

fn sign_schedule(key: &[u8], p: &Value, release: &Value, schedule: &Value) -> Result<String> {
    let fields = json!([
        p["id"],
        release["id"],
        release["stamp"],
        schedule["scheduledAt"],
        schedule["dueAt"],
        schedule["items"]
    ]);
    let mut hmac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    hmac.update(&serde_json::to_vec(&fields)?);
    Ok(format!("{:x}", hmac.finalize().into_bytes()))
}

fn consumption_plan(root: &Path, p: &Value, release: &Value) -> Result<Value> {
    check!(
        !yes(&release["retired"])
            && !yes(&release["consumed"])
            && release["kind"] == "release"
            && release["mode"] == "video"
            && movie(s(&release["name"])),
        "Choose a staged video release"
    );
    let (files, blocked) = candidates(p, release, &config(root)?["proposal"]);
    let mut items = Vec::new();
    let mut stamps = Vec::new();
    let mut bytes = 0;
    for file in files {
        if !can_remove(root, p, file, true)? {
            continue;
        }
        bytes += n(&file["size"]);
        items.push(pick(file, &["id", "path", "size", "stamp"]));
        stamps.push(json!([file["id"], file["stamp"]]));
    }
    let digest = sha256(serde_json::to_vec(&json!([
        p["id"],
        p["revision"],
        release["id"],
        stamps
    ]))?);
    Ok(
        json!({"digest":digest,"blocked":blocked,"bytes":bytes,"revision":p["revision"],"items":items}),
    )
}
pub(super) fn schedule(root: &Path, p: &Value, release: &Value, digest: &Value) -> Result<Value> {
    let plan = consumption_plan(root, p, release)?;
    check!(
        !rows(&plan["items"]).is_empty() && plan["digest"] == *digest,
        "Cleanup plan changed. Review it again.",
        409
    );
    let at = Utc::now().timestamp_millis();
    let items = rows(&plan["items"])
        .iter()
        .map(|file| pick(file, &["id", "stamp"]))
        .collect::<Vec<_>>();
    let mut schedule = json!({"scheduledAt":iso(at),"dueAt":iso(at+GRACE_PERIOD),"items":items});
    let key = cleanup_key(root, true)?.unwrap();
    schedule["signature"] = sign_schedule(&key, p, release, &schedule)?.into();
    Ok(schedule)
}

impl Store {
    pub fn consumption(&self, id: &str, file_id: &str) -> Result<Value> {
        self.run(|root| {
            let p = project_for(root, id, true)?;
            let mut plan = consumption_plan(root, &p, lookup_file(&p, file_id)?)?;
            for item in rows_mut(&mut plan["items"]) {
                remove(item, "stamp");
            }
            Ok(plan)
        })
    }
    pub fn cleanup(&self, apply: bool, digest: Option<&str>) -> Result<Value> {
        self.cleanup_with_purge(apply, digest, Some(&mut |_| Ok(())))
    }
    pub fn cleanup_with_purge(
        &self,
        apply: bool,
        digest: Option<&str>,
        purge: Option<&mut Purge<'_>>,
    ) -> Result<Value> {
        self.run(|root| clean_workspace(root, apply, digest, purge, Utc::now().timestamp_millis()))
    }
}

fn retire_due(
    root: &Path,
    projects: &mut [Value],
    index: usize,
    key: Option<&[u8]>,
    purge: &mut Purge<'_>,
) -> Result<()> {
    let owner = &projects[index];
    let parent = if let Some(parent_id) = owner["productionId"].as_str() {
        let i = projects
            .iter()
            .position(|p| {
                p["id"] == parent_id
                    && yes(&p["projectOnly"])
                    && !yes(&p["retired"])
                    && rows(&p["outputIds"]).contains(&owner["id"])
            })
            .ok_or_else(|| {
                error(
                    400,
                    "Reconnect the production to its active project before cleanup.",
                )
            })?;
        if !writable(&checked_path(root, s(&projects[i]["folder"]))?) {
            return Err(io::Error::last_os_error().into());
        }
        Some(i)
    } else {
        None
    };
    let members = if parent.is_some() {
        vec![owner.clone()]
    } else {
        retirement::project_members(owner, projects)?
    };
    let key = key.ok_or_else(|| error(400, "Missing cleanup key"))?;
    let approved = retirement::plan(root, &members, key, s(&owner["retirement"]["dueAt"]))?;
    check!(
        approved.signature == owner["retirement"]["signature"],
        "Project changed since retirement"
    );
    approved.remove(purge)?;
    if let Some(i) = parent {
        let id = owner["id"].clone();
        let summary = format!("Removed retired production · {}", s(&owner["name"]));
        let p = &mut projects[i];
        check!(
            *p == project_for(root, s(&p["id"]), false)?,
            "Parent project changed during cleanup."
        );
        rows_mut(&mut p["outputIds"]).retain(|value| *value != id);
        commit(root, p, "system", summary)?;
    }
    Ok(())
}

fn clean_workspace(
    root: &Path,
    apply: bool,
    digest: Option<&str>,
    purge: Option<&mut Purge<'_>>,
    now: i64,
) -> Result<Value> {
    let settings = config(root)?;
    let policy = &settings["policy"];
    let proposal = &settings["proposal"];
    let automatic = digest == Some("automatic");
    let key = if automatic {
        cleanup_key(root, false)?
    } else {
        None
    };
    let retention = !automatic || yes(&policy["automatic"]);
    let mut warnings = Vec::new();
    let mut projects = read_projects(root, &mut warnings)?;
    let retired = retired_ids(&projects);
    if apply
        && automatic
        && let Some(purge) = purge
    {
        for i in 0..projects.len() {
            if !to_millis(&projects[i]["retirement"]["dueAt"]).is_some_and(|due| due <= now) {
                continue;
            }
            if let Err(err) = retire_due(root, &mut projects, i, key.as_deref(), purge) {
                let owner = &projects[i];
                let folder = s(&owner["folder"]);
                warnings.push(format!("{folder} · {err}"));
                if !root.join(folder).join(MANIFEST).exists() {
                    continue;
                }
                let mut current = project_for(root, s(&owner["id"]), false)?;
                if *owner == current {
                    commit(
                        root,
                        &mut current,
                        "system",
                        "Paused cleanup. Restore and retire again to reschedule.",
                    )?;
                }
            }
        }
    }

    let due = |f: &Value| to_millis(&f["assetCleanup"]["dueAt"]).is_some_and(|due| due <= now);
    let mut changed = IndexMap::<usize, HashSet<String>>::new();
    let mut targets = Vec::new();
    let mut items = Vec::new();
    let mut bytes = 0;
    for (i, p) in projects.iter_mut().enumerate() {
        if retired.contains(s(&p["id"])) || !(retention || rows(&p["files"]).iter().any(due)) {
            continue;
        }
        if let Err(err) = reconcile(root, p) {
            warnings.push(format!("{} · {err}", s(&p["folder"])));
            continue;
        }
        let mut reserved = HashSet::new();
        let mut scheduled = IndexSet::new();
        let mut completed = Vec::new();
        for (j, release) in rows(&p["files"]).iter().enumerate() {
            let Some(schedule) = release.get("assetCleanup") else {
                continue;
            };
            for item in rows(&schedule["items"]) {
                reserved.insert(s(&item["id"]).to_owned());
            }
            let Some(key) = key.as_deref() else { continue };
            if !due(release) {
                continue;
            }
            if schedule["signature"] == sign_schedule(key, p, release, schedule)? {
                let approved = rows(&schedule["items"])
                    .iter()
                    .map(|item| (s(&item["id"]), s(&item["stamp"])))
                    .collect::<HashMap<_, _>>();
                for file in candidates(p, release, proposal).0 {
                    if approved.get(s(&file["id"])).copied() == file["stamp"].as_str() {
                        scheduled.insert(s(&file["id"]).to_owned());
                    }
                }
            }
            completed.push(j);
        }
        for j in completed {
            remove(&mut p["files"][j], "assetCleanup");
            changed.entry(i).or_default();
        }
        let expired = if retention {
            eligible(p, policy, now, proposal)
        } else {
            Vec::new()
        };
        let approved = scheduled
            .iter()
            .map(|id| lookup_file(p, id))
            .collect::<Result<Vec<_>>>()?;
        for file in expired
            .into_iter()
            .filter(|f| !reserved.contains(s(&f["id"])))
            .chain(approved)
        {
            let approved = scheduled.contains(s(&file["id"]));
            if !can_remove(root, p, file, approved)? {
                continue;
            }
            targets.push((i, file.clone(), approved));
            items.push(json!({"projectId":p["id"],"fileId":file["id"],
                "path":format!("{}/{}",s(&p["folder"]),s(&file["path"])),"size":file["size"]}));
            bytes += n(&file["size"]);
        }
    }
    if apply {
        if let Some(digest) = digest
            && !automatic
        {
            check!(
                sha256(serde_json::to_vec(&items)?) == digest,
                "Cleanup plan changed. Review it again.",
                409
            );
        }
        // An interrupted sweep leaves visible missing files, which the next
        // reconciliation records. Never remove a containing directory here.
        for (i, file, approved) in targets {
            let p = &projects[i];
            check!(
                can_remove(root, p, &file, approved)?,
                "File changed during cleanup.",
                409
            );
            fs::remove_file(root.join(s(&p["folder"])).join(s(&file["path"])))?;
            changed
                .entry(i)
                .or_default()
                .insert(s(&file["id"]).to_owned());
        }
        for (i, removed) in changed {
            let p = &mut projects[i];
            rows_mut(&mut p["files"]).retain(|file| !removed.contains(s(&file["id"])));
            commit(
                root,
                p,
                if automatic { "system" } else { "user" },
                format!("Cleaned {} expired files", removed.len()),
            )?;
        }
    }
    Ok(json!({"bytes":bytes,"items":items,"warnings":warnings}))
}

#[cfg(test)]
mod tests;
