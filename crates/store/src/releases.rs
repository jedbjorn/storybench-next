use super::*;
use deliverables::{edit_deliverable, edit_release, prepare_release};
use files::{destination, disk_path, sync_copy, unique_names, upload};
use tempfile::TempDir;

fn package_text(target: &Path, previous: Option<&Value>) -> Result<()> {
    let current = lstat(target)?;
    let valid = match previous {
        Some(prev) => {
            yes(&prev["managed"])
                && current.is_some_and(|info| {
                    info.is_file() && links(&info) == 1 && prev["stamp"] == fingerprint(&info)
                })
        }
        None => current.is_none(),
    };
    check!(
        valid,
        format!(
            "{} was changed outside Storybench. Move it aside before updating.",
            target.file_name().unwrap_or_default().to_string_lossy()
        ),
        409
    );
    Ok(())
}

struct TextChange {
    field: String,
    target: PathBuf,
    previous: Option<usize>,
    tmp: PathBuf,
}
struct Package {
    index: usize,
    dir: PathBuf,
    _stage: Option<TempDir>,
    updates: Vec<TextChange>,
    copies: IndexMap<String, (PathBuf, String)>,
}

fn prepare_package(
    folder: &Path,
    p: &Value,
    index: usize,
    dir: PathBuf,
    patch: Option<&Value>,
) -> Result<Package> {
    let file = &p["files"][index];
    let mut stage = None;
    let mut temporary = |name: &str| -> Result<PathBuf> {
        if stage.is_none() {
            stage = Some(files::staging_dir(&dir, ".release-")?);
        }
        Ok(stage.as_ref().unwrap().path().join(name))
    };
    let mut updates = Vec::new();
    for key in ["titles", "description"] {
        if let Some(patch) = patch
            && !has(patch, key)
            && !(key == "titles" && has(patch, "title"))
        {
            continue;
        }
        let field = format!("{key}Id");
        let target = dir.join(format!("{key}.txt"));
        let previous = file[&field]
            .as_str()
            .map(|id| file_index(p, id))
            .transpose()?;
        package_text(&target, previous.map(|i| &p["files"][i]))?;
        let text = if key == "titles" {
            let first = if s(&file["title"]).is_empty() {
                s(&file["name"])
            } else {
                s(&file["title"])
            };
            std::iter::once(first)
                .chain(rows(&file["titles"]).iter().map(s))
                .collect::<IndexSet<_>>()
                .into_iter()
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            s(&file["description"]).to_owned()
        };
        if previous.is_some() && fs::read(&target)? == text.as_bytes() {
            continue;
        }
        let tmp = temporary(&format!("{key}.txt"))?;
        let mut out = File::create_new(&tmp)?;
        out.write_all(text.as_bytes())?;
        out.sync_all()?;
        updates.push(TextChange {
            field,
            target,
            previous,
            tmp,
        });
    }
    let mut copies = IndexMap::new();
    for id in rows(&file["thumbnailIds"])
        .iter()
        .chain(std::iter::once(&file["captionId"]))
        .filter_map(Value::as_str)
    {
        let asset = lookup_file(p, id)?;
        if asset["kind"] == "release" {
            continue;
        }
        let tmp = temporary(&uuid())?;
        let name = file_name(s(&asset["name"]))?;
        sync_copy(&checked_path(folder, s(&asset["path"]))?, &tmp)?;
        copies.insert(id.to_owned(), (tmp, name.to_owned()));
    }
    Ok(Package {
        index,
        dir,
        _stage: stage,
        updates,
        copies,
    })
}

fn write_package(folder: &Path, p: &mut Value, package: Package) -> Result<()> {
    let mut file = p["files"][package.index].clone();
    if has(&file, "thumbnailIds")
        && !has(&file, "canvaUrl")
        && let Some(design) = rows(&p["options"]).iter().find(|option| {
            option["source"] == "canva"
                && has(option, "editUrl")
                && rows(&file["thumbnailIds"]).contains(&option["fileId"])
        })
    {
        file["canvaUrl"] = design["editUrl"].clone();
    }
    for (id, (tmp, name)) in package.copies {
        let target = publish_upload(&tmp, &package.dir, &name)?;
        let i = register_copy(folder, p, &target)?;
        let member = &mut p["files"][i];
        let original = Value::String(id);
        if rows(&file["thumbnailIds"]).contains(&original) {
            member["thumbnailSourceId"] = original.clone();
            for thumbnail in rows_mut(&mut file["thumbnailIds"]) {
                if *thumbnail == original {
                    *thumbnail = member["id"].clone();
                }
            }
            if file["thumbnailId"] == original {
                file["thumbnailId"] = member["id"].clone();
            }
        }
        if file["captionId"] == original {
            member["captionSourceId"] = original;
            file["captionId"] = member["id"].clone();
        }
    }
    for change in package.updates {
        package_text(&change.target, change.previous.map(|i| &p["files"][i]))?;
        if let Some(i) = change.previous {
            fs::rename(&change.tmp, &change.target)?;
            let info = stat(&change.target)?;
            merge(
                &mut p["files"][i],
                &json!({"stamp":fingerprint(&info),"size":info.len(),"changedAt":now()}),
            );
        } else {
            fs::hard_link(&change.tmp, &change.target)?;
            fs::remove_file(&change.tmp)?;
            let i = register_copy(folder, p, &change.target)?;
            file[change.field] = p["files"][i]["id"].clone();
        }
    }
    p["files"][package.index] = file;
    Ok(())
}

/// Prepare the entire batch before modifying any package. The staging
/// directories are on the same filesystem as their respective destinations.
fn sync_packages(
    folder: &Path,
    p: &mut Value,
    edits: Vec<(usize, PathBuf, Option<&Value>)>,
) -> Result<()> {
    let prepared = edits
        .into_iter()
        .map(|(i, dir, patch)| prepare_package(folder, p, i, dir, patch))
        .collect::<Result<Vec<_>>>()?;
    for package in prepared {
        write_package(folder, p, package)?;
    }
    Ok(())
}

pub(super) fn publish_release(
    folder: &Path,
    p: &mut Value,
    dir: &Path,
    tmp: &Path,
    metadata: &Value,
) -> Result<usize> {
    let name = file_name(s(&metadata["name"]))?;
    let packaged = metadata["mode"] == "video" && movie(name);
    let stage = packaged
        .then(|| files::staging_dir(dir, ".release-"))
        .transpose()?;
    let staging = stage.as_ref().map_or(dir, |d| d.path());
    let path = publish_upload(tmp, staging, name)?;
    let i = register_copy(folder, p, &path)?;
    let name = p["files"][i]["name"].clone();
    merge(&mut p["files"][i], metadata);
    p["files"][i]["name"] = name;
    if packaged {
        if !has(&p["files"][i], "sourceId") {
            p["files"][i]["packaged"] = true.into();
        }
        sync_packages(folder, p, vec![(i, staging.to_owned(), None)])?;
        let file = &p["files"][i];
        let stem = Path::new(s(&file["name"]))
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy();
        let base = folder_name(if s(&file["title"]).is_empty() {
            &stem
        } else {
            s(&file["title"])
        });
        let target = dir.join(unique_names(dir, &base, false, false)?.next().unwrap());
        fs::rename(staging, &target)?;
        let actual = disk_path(target)?;
        let relative = actual
            .strip_prefix(folder)?
            .to_string_lossy()
            .replace(std::path::MAIN_SEPARATOR, "/");
        for member in &mut rows_mut(&mut p["files"])[i..] {
            member["path"] = format!("{relative}/{}", s(&member["name"])).into();
        }
    }
    Ok(i)
}

fn follow_staging(p: &mut Value, i: usize) -> Option<&'static str> {
    let release = &p["files"][i];
    if release["kind"] != "release" || release["mode"] != "video" || !movie(s(&release["name"])) {
        return None;
    }
    let source_index = file_index(p, s(&release["sourceId"])).ok()?;
    let source = &p["files"][source_index];
    if source["kind"] != "draft" || source["mode"] != "video" || !movie(s(&source["name"])) {
        return None;
    }
    if rows(&p["files"])
        .iter()
        .any(|f| f["kind"] == "draft" && f["previousId"] == source["id"])
    {
        return None;
    }
    if yes(&release["retired"]) {
        let staged = rows(&p["files"]).iter().any(|f| {
            f["kind"] == "release"
                && f["sourceId"] == source["id"]
                && !yes(&f["retired"])
                && !truthy(&f["missing"])
        });
        if !yes(&source["retired"]) || staged {
            return None;
        }
        p["files"][source_index]["retired"] = false.into();
        return Some("Restored review version");
    }
    if yes(&source["retired"]) {
        return None;
    }
    p["files"][source_index]["retired"] = true.into();
    Some("Retired review version")
}

fn summary(file: &Value) -> Value {
    let title_count = rows(&file["titles"]).len();
    let thumbnail_count = rows(&file["thumbnailIds"]).len();
    let mut missing = Vec::new();
    let mut result = json!({"fileId":file["id"],"path":file["path"],"mode":file["mode"]});
    if let Some(info) = release_info(file) {
        merge(&mut result, &info);
    }
    if !s(&file["title"]).is_empty() {
        result["title"] = file["title"].clone();
    }
    result["tags"] = file.get("tags").cloned().unwrap_or_else(|| json!([]));
    if file["mode"] == "video" {
        if title_count < 3 {
            missing.push("titles");
        }
        if js_trim(s(&file["description"])).is_empty() {
            missing.push("description");
        }
        if thumbnail_count < 3 {
            missing.push("thumbnailIds");
        }
        merge(
            &mut result,
            &json!({"titleCount":title_count,"thumbnailCount":thumbnail_count,"hasCanva":!s(&file["canvaUrl"]).is_empty()}),
        );
        for key in ["thumbnailId", "captionId"] {
            if !file[key].is_null() {
                result[key] = file[key].clone();
            }
        }
    }
    result["missing"] = json!(missing);
    result
}

impl Store {
    pub fn release_list(&self, id: &str, options: &Value) -> Result<Value> {
        let offset = options.get("offset").cloned().unwrap_or_else(|| 0.into());
        let limit = options.get("limit").cloned().unwrap_or_else(|| 25.into());
        let state = options.get("state").map_or("all", s);
        check!(whole(&offset), "Choose a valid release offset");
        check!(
            whole(&limit) && (1..=100).contains(&n(&limit)),
            "Choose a limit from 1 to 100"
        );
        check!(
            matches!(state, "staged" | "consumed" | "retired" | "all"),
            "Choose a release state"
        );
        let p = self.get(id)?;
        check!(!yes(&p["projectOnly"]), "Choose a production");
        let mut items = Vec::new();
        let mut total = 0;
        for file in rows(&p["files"]) {
            let Some(info) = release_info(file) else {
                continue;
            };
            if state != "all" && state != info["releaseState"] {
                continue;
            }
            if total >= n(&offset) && (items.len() as u64) < n(&limit) {
                items.push(summary(file));
            }
            total += 1;
        }
        let next = n(&offset) + items.len() as u64;
        let mut result = json!({"projectId":p.get("productionId").unwrap_or(&p["id"]),"productionId":id,"revision":p["revision"],"items":items,"total":total});
        if next < total {
            result["nextOffset"] = next.into();
        }
        Ok(result)
    }

    pub fn edit_releases(&self, id: &str, revision: Option<u64>, items: &Value) -> Result<Value> {
        let mut result = self.update_releases(id, revision, items)?;
        let files = remove(&mut result, "files").unwrap();
        result["updated"] = rows(&files).len().into();
        result["items"] = rows(&files).iter().map(summary).collect::<Vec<_>>().into();
        Ok(result)
    }

    pub fn update_release(
        &self,
        id: &str,
        file_id: &str,
        patch: &Value,
        revision: Option<u64>,
    ) -> Result<Value> {
        let mut result = self.apply_releases(id, revision, vec![(file_id, patch.clone())], true)?;
        Ok(result["files"][0].take())
    }
    pub fn update_releases(&self, id: &str, revision: Option<u64>, items: &Value) -> Result<Value> {
        check!(
            (1..=100).contains(&rows(items).len()),
            "Choose 1–100 releases"
        );
        let mut edits = Vec::new();
        for row in rows(items) {
            object(row, "a release edit")?;
            edits.push((s(&row["fileId"]), without(row, &["fileId"])));
        }
        self.apply_releases(id, revision, edits, false)
    }

    fn apply_releases(
        &self,
        id: &str,
        revision: Option<u64>,
        edits: Vec<(&str, Value)>,
        video_only: bool,
    ) -> Result<Value> {
        check!(
            revision.is_some_and(|r| r <= MAX_INTEGER),
            "Read the current revision before updating a release"
        );
        self.run(|root|{
            let mut p=current_project(root,id,revision)?;
            let folder=root.join(s(&p["folder"]));
            let mut seen=HashSet::new();
            let mut indices=Vec::new();
            let mut packages=Vec::new();
            for (file_id,patch) in &edits{
                let i=file_index(&p,file_id)?;
                check!(seen.insert(*file_id),"Choose each release only once");
                let file=&p["files"][i];
                check_destination(&p,s(&file["kind"]),&file["mode"])?;
                edit_release(&mut p,i,patch,video_only)?;
                let file=&p["files"][i];
                if file["mode"]=="video"&&(has(file,"sourceId")||yes(&file["packaged"]))&&
                    ["titles","description","thumbnailIds","captionId"].iter().any(|k|has(patch,k)){
                    let dir=checked_path(&folder,s(&file["path"]))?.parent().unwrap().to_owned();
                    packages.push((i,dir,Some(patch)));
                }
                indices.push(i);
            }
            sync_packages(&folder,&mut p,packages)?;
            let summary=if indices.len()==1{format!("Updated release · {}",s(&p["files"][indices[0]]["name"]))}
                else{format!("Updated {} releases",indices.len())};
            commit(root,&mut p,"agent",summary)?;
            let files:Vec<_>=indices.iter().map(|&i|public_file(&p["files"][i])).collect();
            Ok(json!({"productionId":p["id"],"projectId":p.get("productionId").unwrap_or(&p["id"]),"revision":p["revision"],"files":files}))
        })
    }

    pub fn deliverable(
        &self,
        id: &str,
        file_id: &str,
        patch: &Value,
        actor: &str,
        revision: Option<u64>,
    ) -> Result<Value> {
        self.run(|root| {
            let mut p = current_project(root, id, revision)?;
            let i = file_index(&p, file_id)?;
            let file = &p["files"][i];
            check_destination(&p, s(&file["kind"]), &file["mode"])?;
            check!(
                actor == "user" || file["kind"] == "draft",
                "Only the creator can update releases"
            );
            let mut patch = patch.clone();
            if let Some(digest) = remove(&mut patch, "cleanupDigest") {
                check!(
                    actor == "user"
                        && yes(&patch["consumed"])
                        && revision.is_some_and(|r| r <= MAX_INTEGER)
                        && file["kind"] == "release"
                        && file["mode"] == "video"
                        && movie(s(&file["name"])),
                    "Review cleanup before marking a video consumed"
                );
                if digest == "" {
                    remove(&mut p["files"][i], "assetCleanup");
                } else {
                    p["files"][i]["assetCleanup"] = cleanup::schedule(root, &p, file, &digest)?;
                }
            }
            let retiring = has(&patch, "retired") && p["files"][i]["retired"] != patch["retired"];
            let mut summary = edit_deliverable(&mut p, i, &patch)?;
            if retiring && let Some(review) = follow_staging(&mut p, i) {
                summary.push_str(" · ");
                summary.push_str(review);
            }
            let file = &mut p["files"][i];
            if !yes(&file["consumed"]) {
                remove(file, "assetCleanup");
            }
            if patch.as_object().unwrap().keys().any(|k| k != "retired")
                && (has(file, "sourceId") || yes(&file["packaged"]))
                && file["mode"] == "video"
                && movie(s(&file["name"]))
            {
                let path = s(&file["path"]).to_owned();
                let folder = root.join(s(&p["folder"]));
                let dir = checked_path(&folder, &path)?.parent().unwrap().to_owned();
                sync_packages(&folder, &mut p, vec![(i, dir, Some(&patch))])?;
            }
            commit(root, &mut p, actor, summary)?;
            Ok(public_file(&p["files"][i]))
        })
    }

    pub fn publish_deck(&self, id: &str, file_id: &str, revision: Option<u64>) -> Result<Value> {
        check!(
            revision.is_some_and(|r| r <= MAX_INTEGER),
            "Reload the deck before publishing."
        );
        let project = self.get(id)?;
        check!(
            project["revision"].as_u64() == revision,
            "The deck changed. Review the file list again.",
            409
        );
        storybench_core::verify_deck(&self.root, &project, file_id)?;
        self.copy_draft(id, file_id, &json!({}), revision, true)
    }

    pub fn release(
        &self,
        id: &str,
        file_id: &str,
        patch: &Value,
        actor: &str,
        revision: Option<u64>,
    ) -> Result<Value> {
        check!(actor == "user", "Only the creator can release a draft");
        self.copy_draft(id, file_id, patch, revision, false)
    }

    fn copy_draft(
        &self,
        id: &str,
        file_id: &str,
        patch: &Value,
        revision: Option<u64>,
        deck: bool,
    ) -> Result<Value> {
        let (source, dir, revision, archive) = self.run(|root| {
            let p = current_project(root, id, revision)?;
            let original = lookup_file(&p, file_id)?;
            check_destination(&p, "release", &original["mode"])?;
            prepare_release(&p, original, patch)?;
            let folder = root.join(s(&p["folder"]));
            let archive = if deck {
                let group = storybench_core::deck_files(&p, file_id)?;
                let prefix = s(&group["folder"]);
                let name = format!(
                    "{}.zip",
                    folder_name(basename(prefix.trim_end_matches('/')))
                );
                let mut entries = Vec::new();
                for f in rows(&group["files"]) {
                    let path = s(&f["path"]);
                    entries.push((
                        checked_path(&folder, path)?,
                        path[prefix.len()..].to_owned(),
                    ));
                }
                Some((name, entries))
            } else {
                None
            };
            let source = checked_path(&folder, s(&original["path"]))?;
            let dir = destination("release", &original["mode"])?
                .split('/')
                .try_fold(folder, |dir, name| directory(&dir, name))?;
            Ok((source, dir, p["revision"].as_u64(), archive))
        })?;
        // A release can be several GB. The library remains usable while
        // copying and any change to the review revision cancels publication.
        let tmp = if let Some((_, entries)) = &archive {
            let mut tmp = upload(&dir, io::empty())?;
            storybench_core::archive(tmp.as_file_mut(), entries)?;
            tmp.as_file().sync_all()?;
            tmp
        } else {
            upload(&dir, File::open(source)?)?
        }
        .into_temp_path();
        self.run(|root| {
            let mut p = current_project(root, id, revision)?;
            let i = file_index(&p, file_id)?;
            let original = &p["files"][i];
            let mut metadata = prepare_release(&p, original, patch)?;
            if let Some((name, _)) = archive {
                metadata["name"] = name.into();
            }
            let folder = root.join(s(&p["folder"]));
            let relative = destination("release", &original["mode"])?;
            check!(
                checked_path(&folder, &relative)? == dir,
                "Production moved during release",
                409
            );
            let superseded = !deck && original["mode"] == "video" && movie(s(&original["name"]));
            let j = publish_release(&folder, &mut p, &dir, &tmp, &metadata)?;
            p["files"][i]["retired"] = superseded.into();
            let suffix = if superseded {
                " · Retired review version"
            } else {
                ""
            };
            let summary = format!("Copied to Release · {}{suffix}", s(&p["files"][j]["name"]));
            commit(root, &mut p, "user", summary)?;
            Ok(public_file(&p["files"][j]))
        })
    }
}
