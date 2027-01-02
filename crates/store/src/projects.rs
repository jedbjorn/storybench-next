use super::*;
use files::{Copies, shared_kind};

pub const MISSING_PROJECT_STYLE: &str = "Project style and privacy requirements are unavailable. Stop and ask the creator to reconnect the project folder before drafting, processing media or sharing any material.";

pub fn project_style_warning(p: &Value) -> Value {
    if yes(&p["fixedMode"]) && yes(&p["disconnected"]) {
        json!({"projectStyleUnavailable":true,"instruction":MISSING_PROJECT_STYLE})
    } else {
        json!({})
    }
}

pub fn shared_scope(folder: &Path, project_id: &str) -> Result<(PathBuf, String)> {
    let location = folder.join(MANIFEST);
    check!(
        lstat(&location)?.is_some_and(|info| info.is_file()),
        "Production folder unavailable.",
        404
    );
    let data = read_json(&location)?;
    check!(
        data["id"] == project_id,
        "Production changed. Reopen it before continuing.",
        409
    );
    if !has(&data, "productionId") {
        return Ok((folder.to_owned(), project_id.to_owned()));
    }
    let root = folder
        .parent()
        .ok_or_else(|| error(404, "Production folder unavailable."))?;
    let primary = primary_for(root, &data)?;
    Ok((
        checked_path(root, s(&primary["folder"]))?,
        s(&primary["id"]).to_owned(),
    ))
}

pub fn project_guidance(p: &Value, cwd: &Path) -> Value {
    if !yes(&p["fixedMode"]) || !has(p, "productionId") {
        return json!({});
    }
    let unavailable = json!({"projectBriefUnavailable":true});
    if yes(&p["disconnected"]) {
        let mut result = project_style_warning(p);
        merge(&mut result, &unavailable);
        return result;
    }
    let Ok((folder, id)) = shared_scope(cwd, s(&p["id"])) else {
        return unavailable;
    };
    if id != p["productionId"] {
        return unavailable;
    }
    let Ok(brief) = brief(&folder, None) else {
        return unavailable;
    };
    let mut result = json!({"project":p["productionName"]});
    if !js_trim(s(&brief["brief"])).is_empty() {
        result["projectBrief"] = brief["brief"].clone();
    }
    if has(p, "sourceId") {
        result["relatedProductionId"] = p["sourceId"].clone();
    }
    result
}

fn valid_brief(value: &Value) -> Result<&str> {
    check!(
        value.is_string() && s(value).encode_utf16().count() <= 16000 && !s(value).contains('\0'),
        "Use up to 16,000 characters of text in PROJECT.md."
    );
    Ok(s(value))
}
fn brief(folder: &Path, input: Option<&Value>) -> Result<Value> {
    let file = checked_path(folder, "PROJECT.md")?;
    let current = if let Some(info) = lstat(&file)? {
        check!(
            info.is_file() && links(&info) == 1,
            "Expected a regular PROJECT.md file."
        );
        check!(
            info.len() <= 48000,
            "PROJECT.md exceeds the 16,000 character limit."
        );
        String::from_utf8_lossy(&fs::read(&file)?).into_owned()
    } else {
        String::new()
    };
    valid_brief(&json!(current))?;
    if let Some(input) = input {
        let next = valid_brief(&input["brief"])?;
        check!(
            input["previous"] == current,
            "PROJECT.md changed. Copy your edits and reload the page to compare.",
            409
        );
        if next != current {
            write_text(&file, next)?;
        }
        return Ok(json!({"brief":next}));
    }
    Ok(json!({"brief":current}))
}
fn write_brief(root: &Path, p: &mut Value, input: &Value) -> Result<Value> {
    let folder = checked_path(root, s(&p["folder"]))?;
    let result = brief(&folder, Some(input))?;
    if let Some(info) = lstat(&folder.join("PROJECT.md"))? {
        p["briefStamp"] = fingerprint(&info).into();
    } else {
        remove(p, "briefStamp");
    }
    Ok(result)
}

pub(super) fn group_outputs(projects: &mut [Value], warnings: &mut Vec<String>) {
    let by_id: HashMap<_, _> = projects
        .iter()
        .enumerate()
        .map(|(i, p)| (s(&p["id"]).to_owned(), i))
        .collect();
    for i in 0..projects.len() {
        let p = &projects[i];
        if !has(p, "outputIds") {
            continue;
        }
        let mut members = vec![];
        if !yes(&p["projectOnly"]) {
            members.push(i);
        }
        for id in rows(&p["outputIds"]) {
            if let Some(&j) = by_id.get(s(id))
                && projects[j]["productionId"] == p["id"]
            {
                members.push(j);
            } else {
                warnings.push(format!(
                    "{} · A production folder is missing or disconnected.",
                    s(&p["name"])
                ));
            }
        }
        let outputs: Vec<_> = members
            .iter()
            .map(|&j| &projects[j])
            .filter(|member| !has(member, "productionId") || !yes(&member["retired"]))
            .map(|member| {
                pick(
                    member,
                    &["id", "name", "mode", "fixedMode", "sourceId", "archived"],
                )
            })
            .collect();
        let mut production = json!({"id":p["id"],"name":p["productionName"],"outputs":outputs});
        if yes(&p["retired"]) {
            production["retired"] = true.into();
        }
        let style = p.get("style").filter(|_| yes(&p["projectOnly"])).cloned();
        projects[i]["production"] = production.clone();
        for j in members {
            projects[j]["production"] = production.clone();
            if let Some(style) = &style
                && has(&projects[j], "style")
            {
                projects[j]["projectStyle"] = style.clone();
            }
        }
    }
    for p in projects {
        if has(p, "productionId") && !has(p, "production") {
            warnings.push(format!(
                "{} · Restore the original project folder to reconnect creative decisions.",
                s(&p["name"])
            ));
        }
    }
}

fn output_siblings(root: &Path, primary: &Value, output: &Value) -> Result<Vec<Value>> {
    let members: HashSet<_> = rows(&primary["outputIds"]).iter().map(s).collect();
    let existing: Vec<_> = read_projects(root, &mut vec![])?
        .into_iter()
        .filter(|p| {
            p["id"] == primary["id"]
                || (members.contains(s(&p["id"])) && p["productionId"] == primary["id"])
        })
        .collect();
    let name = key(s(&output["name"]));
    check!(
        !existing.iter().any(|p| !yes(&p["projectOnly"])
            && p["id"] != output["id"]
            && p["mode"] == output["mode"]
            && key(s(&p["name"])) == name),
        "Choose a unique production name for this format."
    );
    Ok(existing)
}

fn new_production(primary: &Value, input: &Value, source: Option<&Value>) -> Result<Value> {
    object(input, "production details")?;
    check_mode(&input["mode"])?;
    let mut fields = pick(input, &["name", "mode", "template", "brief"]);
    if fields["template"].is_null() {
        if let Some(source) = source {
            fields["template"] = source["template"].clone();
        } else {
            remove(&mut fields, "template");
        }
    }
    if let Some(source) = source {
        fields["brief"] = source["brief"].clone();
    }
    let mut next = data::new_project(&fields)?;
    if let Some(source) = source {
        next["sourceId"] = source["id"].clone();
        if !s(&source["style"]["privacy"]).is_empty() {
            next["style"]["privacy"] = source["style"]["privacy"].clone();
        }
    }
    merge(
        &mut next,
        &json!({"format":1,"fixedMode":true,"productionId":primary["id"]}),
    );
    Ok(next)
}

/// Publish the child first and the reciprocal link last. A failed directory
/// sync may already have published the parent's new manifest.
fn publish_production(
    root: &Path,
    mut primary: Value,
    mut next: Value,
    actor: &str,
    initialize: impl FnOnce(&mut Value) -> Result<()>,
) -> Result<Value> {
    let mut projects = if n(&primary["revision"]) > 0 {
        output_siblings(root, &primary, &next)?
    } else {
        Vec::new()
    };
    let name = s(&next["name"]).to_owned();
    next["folder"] = create_folder(
        root,
        &format!("{} - {name}", s(&primary["productionName"])),
        &next,
    )?
    .into();
    initialize(&mut next)?;
    commit(root, &mut next, actor, format!("Created production {name}"))?;
    rows_mut(&mut primary["outputIds"]).push(next["id"].clone());
    if let Err(err) = commit(
        root,
        &mut primary,
        actor,
        format!("Added production {name}"),
    ) {
        let child = root.join(s(&next["folder"])).join(MANIFEST);
        let owner = root.join(s(&primary["folder"])).join(MANIFEST);
        if (!owner.exists() || !rows(&read_json(&owner)?["outputIds"]).contains(&next["id"]))
            && read_json(&child)? == next
        {
            fs::remove_file(child)?;
        }
        return Err(err);
    }
    projects.retain(|p| p["id"] != primary["id"]);
    projects.insert(0, primary);
    projects.push(public_project(root, &next)?);
    group_outputs(&mut projects, &mut vec![]);
    Ok(projects.pop().unwrap())
}

fn create_anchor(
    root: &Path,
    input: &Value,
    actor: &str,
    initialize: impl FnOnce(&mut Value) -> Result<()>,
) -> Result<Value> {
    let mut p = data::new_project(&pick(input, &["name"]))?;
    if let Some(value) = input.get("brief") {
        valid_brief(value)?;
    }
    merge(
        &mut p,
        &json!({"format":1,"projectOnly":true,"productionName":js_trim(s(&input["name"])),"outputIds":[]}),
    );
    let next = input
        .get("initial")
        .map(|initial| new_production(&p, initial, None))
        .transpose()?;
    check!(
        !has(&input["initial"], "sourceId"),
        "Choose a production from this project."
    );
    p["folder"] = create_folder(root, s(&p["name"]), &p)?.into();
    if let Some(brief) = input.get("brief") {
        write_brief(root, &mut p, &json!({"brief":brief,"previous":""}))?;
    }
    if let Some(next) = next {
        return publish_production(root, p, next, actor, initialize);
    }
    let summary = format!("Created project {}", s(&p["name"]));
    commit(root, &mut p, actor, summary)?;
    let mut result = public_project(root, &p)?;
    group_outputs(std::slice::from_mut(&mut result), &mut vec![]);
    Ok(result)
}

fn copy_sample(source: &Path, target: &Path) -> Result<()> {
    fs::create_dir(target)?;
    for item in fs::read_dir(source)? {
        let item = item?;
        let dst = target.join(item.file_name());
        if item.file_type()?.is_dir() {
            copy_sample(&item.path(), &dst)?;
        } else {
            fs::copy(item.path(), &dst)?;
        }
    }
    Ok(())
}

impl Store {
    pub fn get(&self, id: &str) -> Result<Value> {
        self.run(|root| selected_project(root, &project_for(root, id, true)?))
    }
    pub fn project_folder(&self, id: &str) -> Result<PathBuf> {
        self.run(|root| checked_path(root, s(&project_for(root, id, false)?["folder"])))
    }
    pub fn create(&self, input: &Value, actor: &str) -> Result<Value> {
        self.run(|root| {
            object(input, "project details")?;
            if yes(&input["projectOnly"]) {
                return create_anchor(root, input, actor, |_| Ok(()));
            }
            let mut p = data::new_project(input)?;
            p["format"] = 1.into();
            p["folder"] = create_folder(root, s(&p["name"]), &p)?.into();
            let summary = format!("Created {}", s(&p["name"]));
            commit(root, &mut p, actor, summary)?;
            public_project(root, &p)
        })
    }

    pub fn create_output(&self, id: &str, input: &Value, actor: &str) -> Result<Value> {
        self.create_output_with(id, input, actor, || Ok(()))
    }

    /// Runs the caller's progress callback after copying attachments and
    /// before reacquiring the library lock for publication.
    pub fn create_output_with(
        &self,
        id: &str,
        input: &Value,
        actor: &str,
        on_staged: impl FnOnce() -> Result<()>,
    ) -> Result<Value> {
        enum Plan {
            Ready(Value),
            Copy { next: Value, source: Value },
        }
        let plan = self.run(|root| {
            let current = project_for(root, id, false)?;
            let mut primary = primary_for(root, &current)?;
            check!(
                !yes(&current["retired"]) && !yes(&primary["retired"]),
                "Restore this work first.",
                409
            );
            if primary["productionName"].is_null() {
                primary["productionName"] = primary["name"].clone();
            }
            if primary["outputIds"].is_null() {
                primary["outputIds"] = json!([]);
            }
            object(input, "production details")?;
            let Some(source_id) = input.get("sourceId") else {
                let legacy = !yes(&primary["projectOnly"]) && !has(input, "mode");
                let mut data = input.clone();
                if legacy {
                    data["mode"] = current["mode"].clone();
                    data["template"] = primary["template"].clone();
                }
                let mut next = new_production(&primary, &data, None)?;
                if legacy {
                    remove(&mut next, "fixedMode");
                    next["beats"] = json!([]);
                    next["style"] = primary["style"].clone();
                }
                return Ok(Plan::Ready(publish_production(
                    root,
                    primary,
                    next,
                    actor,
                    |_| Ok(()),
                )?));
            };
            check!(
                rows(&primary["outputIds"]).contains(source_id),
                "Choose a production from this project."
            );
            let mut source = project_for(root, s(source_id), false)?;
            check!(
                !yes(&source["retired"]),
                "Restore this production first.",
                409
            );
            check!(
                source["productionId"] == primary["id"],
                "Production is disconnected.",
                409
            );
            reconcile(root, &mut source)?;
            let next = new_production(&primary, input, Some(&source))?;
            output_siblings(root, &primary, &next)?;
            Ok(Plan::Copy { next, source })
        })?;
        let (next, source) = match plan {
            Plan::Ready(result) => return Ok(result),
            Plan::Copy { next, source } => (next, source),
        };
        let video = next["mode"] == "video";
        let attached = rows(&source["beats"])
            .iter()
            .chain(rows(&source["shortBeats"]).iter().filter(|_| video))
            .flat_map(|b| rows(&b["assets"]))
            .map(s)
            .collect::<HashSet<_>>();
        let files = rows(&source["files"])
            .iter()
            .filter(|file| shared_kind(s(&file["kind"])) && attached.contains(s(&file["id"])))
            .collect::<Vec<_>>();
        let copies = Copies::stage(&self.root, &source, &files)?;
        on_staged()?;
        self.run(|root| {
            let original = current_project(root, s(&source["id"]), source["revision"].as_u64())?;
            let primary = primary_for(root, &original)?;
            check!(
                primary["id"] == next["productionId"],
                "Production changed. Retry the copy.",
                409
            );
            publish_production(root, primary, next, actor, |target| {
                let ids = copies.publish(root, target)?;
                let copy = |beats: &Value| {
                    rows(beats)
                        .iter()
                        .map(|beat| {
                            let mut row = without(beat, &["id", "assets"]);
                            if !video {
                                remove(&mut row, "episode");
                            }
                            row["assets"] = rows(&beat["assets"])
                                .iter()
                                .filter_map(|id| ids.get(s(id)))
                                .map(|&i| target["files"][i]["id"].clone())
                                .collect::<Vec<_>>()
                                .into();
                            row
                        })
                        .collect::<Vec<_>>()
                };
                let mut patch = json!({"beats":copy(&source["beats"])});
                if video && has(&source, "shortBeats") {
                    patch["shortBeats"] = copy(&source["shortBeats"]).into();
                }
                patch_project(target, &patch)
            })
        })
    }

    pub fn copy_asset(
        &self,
        id: &str,
        file_id: &str,
        revision: Option<u64>,
        actor: &str,
    ) -> Result<Value> {
        self.copy_asset_with(id, file_id, revision, actor, || Ok(()))
    }

    /// As with output copies, the staged files are still private here.
    pub fn copy_asset_with(
        &self,
        id: &str,
        file_id: &str,
        revision: Option<u64>,
        actor: &str,
        on_staged: impl FnOnce() -> Result<()>,
    ) -> Result<Value> {
        let (source, revision) = self.run(|root| {
            let production = current_project(root, id, revision)?;
            let mut source = primary_for(root, &production)?;
            check!(
                has(&production, "productionId") && yes(&source["projectOnly"]),
                "Choose a production in a project."
            );
            reconcile(root, &mut source)?;
            let file = lookup_file(&source, file_id)?;
            check!(shared_kind(s(&file["kind"])), "Choose a project asset.");
            Ok((source, production["revision"].as_u64()))
        })?;
        let copies = Copies::stage(&self.root, &source, &[lookup_file(&source, file_id)?])?;
        on_staged()?;
        self.run(|root| {
            let mut p = current_project(root, id, revision)?;
            let mut primary = primary_for(root, &p)?;
            let changed = "Project changed. Retry the copy.";
            check!(
                primary["id"] == source["id"] && yes(&primary["projectOnly"]),
                changed,
                409
            );
            reconcile(root, &mut primary)?;
            check!(primary["revision"] == source["revision"], changed, 409);
            let ids = copies.publish(root, &mut p)?;
            let mut file = public_file(&p["files"][ids[file_id]]);
            commit(
                root,
                &mut p,
                actor,
                format!("Copied project asset · {}", s(&file["name"])),
            )?;
            file["revision"] = p["revision"].clone();
            Ok(file)
        })
    }

    pub fn project_brief(&self, id: &str, input: Option<&Value>, actor: &str) -> Result<Value> {
        self.run(|root| {
            let mut p = project_for(root, id, false)?;
            check!(yes(&p["projectOnly"]), "Choose a project.");
            let Some(input) = input else {
                return brief(&checked_path(root, s(&p["folder"]))?, None);
            };
            let before = p["briefStamp"].clone();
            let result = write_brief(root, &mut p, input)?;
            if p["briefStamp"] != before {
                commit(root, &mut p, actor, "Updated project brief")?;
            }
            Ok(result)
        })
    }

    pub fn rename_production(&self, id: &str, input: &Value) -> Result<Value> {
        self.run(|root| {
            let mut primary = primary_for(root, &project_for(root, id, false)?)?;
            check!(
                has(&primary, "outputIds") && input["previous"] == primary["productionName"],
                "Project changed. Reload before renaming.",
                409
            );
            let name = string(&input["name"], "Project name", 140, true)?;
            primary["productionName"] = name.into();
            if yes(&primary["projectOnly"]) {
                primary["name"] = name.into();
            }
            commit(
                root,
                &mut primary,
                "user",
                format!("Renamed project to {name}"),
            )?;
            Ok(json!({"id":primary["id"],"name":name}))
        })
    }

    pub fn create_sample(&self) -> Result<Value> {
        self.run(|root|{
            let sample=storybench_core::resources().join("examples/line-atlas");
            let spec=read_json(&sample.join("source/deck.json"))?;
            let input=json!({"name":"Line Atlas","initial":{"name":"The Tideglass Line","mode":"slides","template":"presentation",
                "brief":"Take the audience on the first coastal train of the morning. Let the pictures reveal the journey one detail at a time."}});
            let beats=rows(&spec["slides"]).iter().map(|slide|json!({
                "title":slide["title"],
                "body":s(&slide["heading"]).replace('*',"").replace('\n'," "),
                "speakerNotes":rows(&slide["notes"]).iter().map(s).collect::<Vec<_>>().join("\n\n"),
                "visualIdea":format!("{}\n{}",s(&slide["alt"]),rows(&slide["stages"]).iter().map(s).collect::<Vec<_>>().join(" → ")),
            })).collect::<Vec<_>>();
            create_anchor(root,&input,"user",|p|{
                patch_project(p,&json!({"beats":beats}))?;
                let folder=root.join(s(&p["folder"]));
                copy_sample(&sample.join("source"),&folder.join("Source/Line atlas"))?;
                copy_sample(&sample.join("dist"),&folder.join("Drafts/Slides/First journey"))?;
                let at=now();
                p["files"]=files::walk(&folder,|_|{})?.into_iter()
                    .map(|(path,info)|file_record(p,&path,&info,false,&at)).collect::<Vec<_>>().into();
                Ok(())
            })
        })
    }

    pub fn update(
        &self,
        id: &str,
        patch: &Value,
        actor: &str,
        revision: Option<u64>,
    ) -> Result<Value> {
        self.run(|root| {
            let mut p = current_project(root, id, revision)?;
            check!(
                !yes(&p["retired"]),
                "Restore this work before editing.",
                409
            );
            let before = pick(&p, &["name", "mode", "notes", "choice"]);
            if yes(&p["projectOnly"]) {
                check!(
                    object(patch, "project changes")?
                        .keys()
                        .all(|k| matches!(k.as_str(), "name" | "style")),
                    "Choose a production for this change."
                );
            }
            patch_project(&mut p, patch)?;
            if !yes(&p["projectOnly"])
                && (p["name"] != before["name"] || p["mode"] != before["mode"])
                && (has(&p, "productionId") || has(&p, "outputIds"))
            {
                output_siblings(root, &primary_for(root, &p)?, &p)?;
            }
            let summary = data::summarize(patch, &before, &p);
            commit(root, &mut p, actor, summary)?;
            selected_project(root, &p)
        })
    }

    pub fn address(
        &self,
        id: &str,
        note_id: &str,
        addressed: bool,
        actor: &str,
        revision: Option<u64>,
    ) -> Result<Value> {
        self.run(|root| {
            let mut p = current_project(root, id, revision)?;
            let i = rows(&p["notes"])
                .iter()
                .position(|row| row["id"] == note_id)
                .ok_or_else(|| error(404, "Feedback not found"))?;
            let note = &p["notes"][i];
            let file = lookup_file(&p, s(&note["fileId"]))?;
            check!(
                file["kind"] == "draft" && !yes(&file["retired"]) && !yes(&note["resolved"]),
                "Choose open feedback on an active draft"
            );
            let summary = format!(
                "{} feedback · {}",
                if addressed { "Addressed" } else { "Reopened" },
                s(&file["name"])
            );
            p["notes"][i]["addressed"] = addressed.into();
            commit(root, &mut p, actor, summary)?;
            Ok(p["notes"][i].take())
        })
    }
    pub fn history(&self, id: &str, since: u64) -> Result<Value> {
        self.run(|root| {
            let mut p = project_for(root, id, true)?;
            rows_mut(&mut p["history"]).retain(|event| n(&event["revision"]) > since);
            Ok(p["history"].take())
        })
    }
    pub fn pin(&self, id: &str, file_id: &str, pinned: bool, actor: &str) -> Result<Value> {
        self.run(|root| {
            let mut p = project_for(root, id, true)?;
            let i = file_index(&p, file_id)?;
            p["files"][i]["pinned"] = pinned.into();
            let summary = format!(
                "{} {}",
                if pinned { "Pinned" } else { "Unpinned" },
                s(&p["files"][i]["name"])
            );
            commit(root, &mut p, actor, summary)?;
            Ok(public_file(&p["files"][i]))
        })
    }

    pub fn decide_arc(
        &self,
        id: &str,
        data: &Value,
        decision: impl FnOnce(
            &Path,
            &Value,
            &mut dyn FnMut(&Value, &str) -> Result<()>,
            &dyn Fn() -> bool,
        ) -> Result<Value>,
        browser: impl FnOnce(&Value, &Value) -> Result<Value>,
    ) -> Result<Value> {
        self.run(|root| {
            let mut p = project_for(root, id, true)?;
            check!(!yes(&p["projectOnly"]), "Choose a production.");
            let folder = checked_path(root, s(&p["folder"]))?;
            let key = if data["storyFormat"] == "short" {
                "shortBeats"
            } else {
                "beats"
            };
            let original = p.clone();
            let can_rollback = || {
                read_json(&folder.join(MANIFEST)).is_ok_and(|disk| {
                    disk["id"] == id
                        && disk["revision"] == original["revision"]
                        && disk.get(key) == original.get(key)
                })
            };
            let mut apply = |beats: &Value, title: &str| {
                patch_project(&mut p, &json!({(key):beats}))?;
                let verb = if data["action"] == "restore" {
                    "Restored Story"
                } else {
                    "Applied story option"
                };
                let kind = if key == "shortBeats" {
                    "Shorts · "
                } else {
                    ""
                };
                commit(root, &mut p, "user", format!("{verb} · {kind}{title}"))
            };
            let state = decision(&folder, &original, &mut apply, &can_rollback)?;
            browser(&state, &p)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use storybench_core::status;

    #[test]
    fn edits_during_shared_or_companion_copy_abort_publication() -> Result<()> {
        let dir = tempfile::Builder::new()
            .prefix("storybench-copy-")
            .tempdir()?;
        let store = Store::new(dir.path())?;
        let editor = Store::new(dir.path())?;
        let video = store.create(
            &json!({
                "name":"Guide", "projectOnly":true, "initial":{"name":"Episode","mode":"video"}
            }),
            "user",
        )?;
        let parent = s(&video["productionId"]);
        let child = s(&video["id"]);
        store.add_html_folder(
            parent,
            vec![
                ("Trip/index.html".into(), b"page".as_slice()),
                ("Trip/map.png".into(), b"map".as_slice()),
            ],
        )?;
        let guide = store.get(parent)?;
        let entry = s(&guide["files"][0]["id"]);
        let uncommitted = || -> Result<Vec<String>> {
            Ok(entries(&dir.path().join(".storybench"))?
                .into_iter()
                .filter(|name| name.starts_with("copy-"))
                .collect())
        };
        // Interleave a second client's edit with the real unlocked stage.
        // Neither the filesystem's clone speed nor thread order affects this.
        let result =
            store.copy_asset_with(child, entry, video["revision"].as_u64(), "user", || {
                assert_eq!(uncommitted()?.len(), 1);
                editor.update(parent, &json!({"name":"Updated guide"}), "user", None)?;
                Ok(())
            });
        assert_eq!(status(&result.unwrap_err()), 409);
        assert!(uncommitted()?.is_empty());
        assert_eq!(store.get(child)?["files"], json!([]));
        let local = store.copy_asset(child, entry, video["revision"].as_u64(), "user")?;
        assert_eq!(local["path"], "Assets/Trip/index.html");
        store.update(
            child,
            &json!({
                "beats":[{"title":"Map", "assets":[local["id"]]}]
            }),
            "user",
            None,
        )?;
        let next = json!({"name":"Companion","mode":"slides","sourceId":child});
        let result = store.create_output_with(child, &next, "user", || {
            assert_eq!(uncommitted()?.len(), 1);
            editor.update(child, &json!({"brief":"New edit"}), "user", None)?;
            Ok(())
        });
        assert_eq!(status(&result.unwrap_err()), 409);
        assert!(uncommitted()?.is_empty());
        assert_eq!(store.get(parent)?["outputIds"], json!([child]));
        let retry = store.create_output(child, &next, "user")?;
        assert_eq!(retry["brief"], "New edit");
        assert_eq!(rows(&retry["files"]).len(), 2);
        let copied = store.path(s(&retry["id"]), s(&retry["files"][0]["id"]))?;
        fs::write(copied, "Edited locally")?;
        assert_eq!(fs::read(store.path(child, s(&local["id"]))?)?, b"page");
        Ok(())
    }
}
