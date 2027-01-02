use std::collections::HashMap;

use serde_json::{Value, json};
use storybench_core::{Result, checked_path, error, sha256};
use storybench_store::{
    Store, effective_style, feedback_summary, html_info, is_html_asset, project_guidance,
    project_style_warning, release_info,
};
use storybench_video::story_for;

use super::{array, limit, merge, offset, page_result, select, text, truthy};

fn paginate(rows: impl IntoIterator<Item = Value>, options: &Value) -> Value {
    let rows = rows.into_iter().collect::<Vec<_>>();
    let total = rows.len() as u64;
    let offset = offset(options);
    let mut length = 0;
    let mut items = Vec::new();
    for row in rows
        .into_iter()
        .skip(offset.min(total) as usize)
        .take(limit(options, 15).min(total) as usize)
    {
        length += row.to_string().encode_utf16().count();
        if !items.is_empty() && length > 12000 {
            break;
        }
        items.push(row);
    }
    page_result(items, total, offset)
}

fn artifacts<'a>(project: &'a Value, opts: &'a Value) -> impl Iterator<Item = &'a Value> {
    array(&project["files"]).iter().filter(|file| {
        (!truthy(&opts["mode"]) || !truthy(&file["mode"]) || file["mode"] == opts["mode"])
            && (!truthy(&opts["kind"]) || file["kind"] == opts["kind"])
            && (!truthy(&opts["fileId"]) || file["id"] == opts["fileId"])
    })
}

fn summary(project: &Value) -> Value {
    let mut result = select(
        project,
        &[
            "id",
            "name",
            "mode",
            "template",
            "revision",
            "folder",
            "updatedAt",
        ],
    );
    let name = project["production"]
        .get("name")
        .unwrap_or(&project["productionName"]);
    if truthy(&project["fixedMode"]) {
        if !name.is_null() {
            result["projectName"] = name.clone();
        }
        if let Some(id) = project.get("productionId") {
            result["parentId"] = id.clone();
        }
        result["archived"] = json!(truthy(&project["archived"]));
    } else if !name.is_null() {
        result["productionName"] = name.clone();
    }
    let stats = &project["stats"];
    result["beats"] = stats.get("beats").cloned().unwrap_or_else(|| {
        json!(array(&project["beats"]).len() + array(&project["shortBeats"]).len())
    });
    for key in ["files", "options", "references"] {
        result[key] = stats
            .get(key)
            .cloned()
            .unwrap_or_else(|| json!(array(&project[key]).len()));
    }
    if let Some(choice) = if truthy(stats) {
        stats.get("choice")
    } else {
        project.get("choice")
    } {
        result["choice"] = choice.clone();
    }
    merge(
        &mut result,
        stats
            .get("feedback")
            .cloned()
            .unwrap_or_else(|| feedback_summary(project)),
    );
    result
}

fn js_prefix(s: &str, units: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(units).collect::<Vec<_>>())
}

pub fn project_context(store: &Store, options: &Value, external: bool) -> Result<Value> {
    let id = text(&options["projectId"]);
    let scope = options["scope"].as_str().unwrap_or("summary");
    if scope == "postures" {
        let view = crate::postures::read_postures(
            &store.project_folder(id)?,
            id,
            &json!({"topic": options["topic"], "history": options["includeHistory"]}),
        )?;
        let mut result = json!({"projectId": id});
        merge(
            &mut result,
            paginate(array(&view["items"]).iter().cloned(), options),
        );
        return Ok(result);
    }
    let project = store.get(id)?;
    let folder = checked_path(&store.root, text(&project["folder"]))?;
    let mut result = json!({"projectId": id, "revision": project["revision"], "folder": folder});
    match scope {
        "summary" => {
            result = summary(&project);
            merge(&mut result, project_guidance(&project, &folder));
            result["folder"] = json!(folder);
            if external {
                let creative = crate::postures::posture_context(&folder, id)?;
                if !creative.is_null() {
                    result["creativeDirection"] = creative;
                }
            }
            let brief = text(&project["brief"]);
            result["brief"] = json!(js_prefix(brief, 800));
            if brief.encode_utf16().count() > 800 {
                result["fullBrief"] = json!("Use story scope");
            }
            let mut targets = vec!["Source", "Assets"];
            if !truthy(&project["projectOnly"]) {
                let fixed = truthy(&project["fixedMode"]);
                if !fixed || project["mode"] == "video" {
                    targets.push("Drafts/Video");
                }
                if !fixed || project["mode"] != "video" {
                    targets.push("Drafts/Slides");
                }
                if !fixed || project["mode"] == "video" {
                    targets.push("Release/Video");
                }
                if !fixed || project["mode"] != "video" {
                    targets.push("Release/Slides");
                }
                targets.push("Work");
            }
            result["targets"] = json!(targets);
        }
        "style" => {
            if truthy(&project["fixedMode"]) && truthy(&project["disconnected"]) {
                merge(&mut result, project_style_warning(&project));
                return Ok(result);
            }
            let settings = store.settings()?;
            let style = &settings["style"];
            let screenshots = store.style_screenshots(id, None)?;
            if !array(&screenshots).is_empty() {
                result["screenshots"] = screenshots;
            }
            result["effective"] = effective_style(style, &project);
            result["overrides"] = project["style"].clone();
            if let Some(style) = project.get("projectStyle") {
                result["projectStyle"] = style.clone();
            }
            result["global"] = style.clone();
            let mut entries = style.as_object().into_iter().flatten().collect::<Vec<_>>();
            entries.sort_by_key(|(key, _)| *key);
            result["globalVersion"] = json!(&sha256(serde_json::to_vec(&entries)?)[..20]);
        }
        "story" => {
            let format = options["storyFormat"].as_str();
            if format.is_some() && project["mode"] != "video" {
                return Err(error(400, "Choose a video for storyFormat."));
            }
            merge(&mut result, project_guidance(&project, &folder));
            result["brief"] = project["brief"].clone();
            if project["mode"] == "video" {
                result["storyFormat"] = json!(format.unwrap_or("long"));
                result["shortBeatCount"] = json!(array(&project["shortBeats"]).len());
            }
            let story = story_for(&project, format, None);
            merge(
                &mut result,
                paginate(array(&story["beats"]).iter().cloned(), options),
            );
        }
        "html" | "files" => {
            let files = artifacts(&project, options)
                .filter(|file| scope != "html" || is_html_asset(file))
                .map(|file| {
                    let mut row = file.clone();
                    if let Some(info) = release_info(file) {
                        merge(&mut row, info);
                    }
                    merge(&mut row, html_info(file));
                    row
                });
            if scope == "html" {
                result["guidance"] = json!(storybench_store::HTML_GUIDANCE);
            }
            merge(&mut result, paginate(files, options));
        }
        "options" => {
            let paths = array(&project["files"])
                .iter()
                .map(|file| (text(&file["id"]), &file["path"]))
                .collect::<HashMap<_, _>>();
            let rows = array(&project["options"])
                .iter()
                .filter(|option| {
                    !truthy(&options["fileId"]) || options["fileId"] == option["fileId"]
                })
                .map(|option| {
                    let mut row = option.clone();
                    row["path"] = paths
                        .get(text(&option["fileId"]))
                        .map(|value| (*value).clone())
                        .unwrap_or_default();
                    row
                });
            if let Some(choice) = project.get("choice") {
                result["choice"] = choice.clone();
            }
            merge(&mut result, paginate(rows, options));
        }
        "feedback" => {
            let files = artifacts(&project, options)
                .filter(|file| file["kind"] == "draft" && !truthy(&file["retired"]))
                .map(|file| (text(&file["id"]), &file["path"]))
                .collect::<HashMap<_, _>>();
            let rows = array(&project["notes"]).iter().filter_map(|note| {
                let path = files.get(text(&note["fileId"]))?;
                if !truthy(&options["includeResolved"])
                    && (truthy(&note["resolved"]) || truthy(&note["addressed"]))
                {
                    return None;
                }
                let mut row = note.clone();
                row["path"] = (*path).clone();
                Some(row)
            });
            result["frameCommand"] = json!(crate::agents::frame_command(&store.root, id));
            merge(&mut result, paginate(rows, options));
        }
        "history" => {
            let history = store.history(id, options["since"].as_u64().unwrap_or(0))?;
            merge(
                &mut result,
                paginate(array(&history).iter().cloned(), options),
            );
        }
        _ => return Err(error(400, "Invalid project context scope.")),
    }
    Ok(result)
}
