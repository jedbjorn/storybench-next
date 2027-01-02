use super::{array, string, trim};
use crate::agents;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::path::Path;
use storybench_core::{checked_path, sha256};
use storybench_store::{
    Store, effective_style, feedback_summary, normalize_edit_url, project_style_warning,
    shared_scope, templates,
};

pub(super) fn pick(v: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|&k| v.get(k).map(|v| (k.into(), v.clone())))
            .collect(),
    )
}
fn without(v: &Value, keys: &[&str]) -> Value {
    let mut out = v.clone();
    out.as_object_mut()
        .unwrap()
        .retain(|k, _| !keys.contains(&k.as_str()));
    out
}
fn extend(out: &mut Value, v: Value) {
    if let Value::Object(m) = v {
        out.as_object_mut().unwrap().extend(m)
    }
}

fn style_version(style: &Value) -> String {
    let mut entries: Vec<_> = style.as_object().into_iter().flatten().collect();
    entries.sort_by_key(|(k, _)| *k);
    sha256(serde_json::to_vec(&entries).unwrap())[..20].to_owned()
}

fn merge_style(mut style: Value, patch: &Value) -> Value {
    for (key, v) in patch.as_object().into_iter().flatten() {
        let text = trim(string(v));
        if text.is_empty() {
            style.as_object_mut().unwrap().shift_remove(key);
        } else {
            style[key] = json!(text)
        }
    }
    style
}

fn summary(p: &Value) -> Value {
    let mut result = pick(p, &["id", "name"]);
    let name = if p["production"]["name"].is_null() {
        p.get("productionName")
    } else {
        p["production"].get("name")
    };
    let fixed = p["fixedMode"] == true;
    if let Some(name) = name {
        result[if fixed {
            "projectName"
        } else {
            "productionName"
        }] = name.clone()
    }
    if fixed {
        extend(
            &mut result,
            json!({"parentId":p["productionId"],"archived":p["archived"]==true}),
        );
    }
    extend(
        &mut result,
        pick(p, &["mode", "template", "revision", "folder", "updatedAt"]),
    );
    let stats = &p["stats"];
    for field in ["beats", "files", "options", "choice", "references"] {
        if field == "choice" {
            extend(
                &mut result,
                pick(if stats.is_object() { stats } else { p }, &[field]),
            );
        } else {
            let count = stats[field].as_u64().unwrap_or_else(|| {
                let extra = if field == "beats" {
                    array(&p["shortBeats"]).len()
                } else {
                    0
                };
                (array(&p[field]).len() + extra) as u64
            });
            result[field] = json!(count);
        }
    }
    extend(
        &mut result,
        if stats["feedback"].is_null() {
            feedback_summary(p)
        } else {
            stats["feedback"].clone()
        },
    );
    result
}

// Count UTF-16 code units as the desktop client does. A page always contains
// at least one complete remaining record, even when it exceeds the budget.
fn page(mut header: Value, rows: Vec<Value>, args: &Value) -> Value {
    let offset = args["offset"].as_u64().unwrap_or_default() as usize;
    let limit = args["limit"].as_u64().unwrap_or(15) as usize;
    let total = rows.len();
    let mut length = 0;
    let mut items = Vec::new();
    for row in rows.into_iter().skip(offset).take(limit) {
        length += Store::feedback_json(&row).encode_utf16().count();
        if !items.is_empty() && length > 12000 {
            break;
        }
        items.push(row);
    }
    let next = offset + items.len();
    header["items"] = Value::Array(items);
    header["total"] = json!(total);
    if next < total {
        header["nextOffset"] = json!(next)
    }
    header
}

fn overview(store: &Store, root: &Path, bound: &str, a: &Value) -> Result<Value> {
    let state = store.catalog("")?;
    let search = string(&a["search"]).to_lowercase();
    let parents = a["projectsOnly"] == true;
    let rows = array(&state["projects"])
        .iter()
        .filter(|p| {
            (bound.is_empty() || p["id"] == bound)
                && p["retired"] != true
                && p["production"]["retired"] != true
                && (p["projectOnly"] == true) == parents
                && [string(&p["name"]), string(&p["production"]["name"])]
                    .iter()
                    .any(|name| name.to_lowercase().contains(&search))
        })
        .map(|p| {
            if parents {
                json!({"parentId":p["id"],"name":p["name"]})
            } else {
                summary(p)
            }
        })
        .collect();
    let defaults = templates();
    let header = json!({"root":root,"templates":defaults.as_object().unwrap().keys().collect::<Vec<_>>(),
        "globalVersion":style_version(&state["style"]),"pipelinesAvailable":true,"globalReferences":array(&state["references"]).len()});
    Ok(page(header, rows, a))
}

fn reference_summary(item: &Value) -> Value {
    let mut result = pick(item, &["id", "version", "title", "role", "status"]);
    if !string(&item["styleField"]).is_empty() {
        result["styleField"] = item["styleField"].clone()
    }
    result
}
fn owner(store: &Store, a: &Value) -> Result<Option<String>> {
    let id = a["projectId"].as_str();
    if a["shared"] != true {
        return Ok(id.map(str::to_owned));
    }
    let Some(id) = id else {
        bail!("Choose a production for shared references.")
    };
    let (_, parent) = shared_scope(&store.project_folder(id)?, id)?;
    ensure!(parent != id, "This production has no parent project.");
    Ok(Some(parent))
}

fn references(store: &Store, a: &Value) -> Result<Value> {
    let owner = owner(store, a)?;
    let state = match owner.as_deref() {
        Some(id) => store.get(id)?,
        None => store.settings()?,
    };
    let shared = a["shared"] == true;
    let mut result = pick(a, &["projectId"]);
    if shared {
        result["shared"] = json!(true)
    }
    if a["includeStyle"] == true {
        let production = if shared {
            &store.get(string(&a["projectId"]))?
        } else {
            &state
        };
        if production["fixedMode"] == true && production["disconnected"] == true {
            extend(&mut result, project_style_warning(production));
            return Ok(result);
        }
        result["style"] = if owner.is_none() {
            state["style"].clone()
        } else {
            effective_style(&store.settings()?["style"], production)
        };
    }
    let refs = array(&state["references"]);
    let Some(id) = a["id"].as_str() else {
        let rows = refs
            .iter()
            .filter(|r| a["status"].is_null() || a["status"] == r["status"])
            .map(reference_summary)
            .collect();
        return Ok(page(result, rows, a));
    };
    let Some(row) = refs.iter().find(|r| r["id"] == id) else {
        bail!("Style reference not found in this scope.")
    };
    ensure!(
        a["status"].is_null() || a["status"] == row["status"],
        "Reference status changed. Refresh the list."
    );
    let mut item = reference_summary(row);
    extend(&mut item, pick(row, &["instructions"]));
    if row["status"] == "ready" || row["status"] == "analyzed" {
        if !string(&row["url"]).is_empty() {
            item["url"] = row["url"].clone()
        } else {
            item["path"] = json!(store.reference_path(owner.as_deref(), id)?)
        }
        if row["status"] == "ready" {
            result["handoff"] = agents::reference_handoff_value(&item, shared)
        } else {
            extend(&mut item, pick(row, &["findings"]))
        }
    }
    result["items"] = json!([item]);
    result["total"] = json!(1);
    Ok(result)
}
fn register(store: &Store, id: &str, a: &Value) -> Result<Value> {
    let relative = string(&a["path"]);
    let mut option = a["option"].clone();
    if option.is_object() {
        let valid = relative.strip_prefix("Assets/").is_some_and(|name| {
            !name.contains('/')
                && name.rsplit_once('.').is_some_and(|(stem, ext)| {
                    !stem.is_empty()
                        && matches!(
                            ext.to_ascii_lowercase().as_str(),
                            "png" | "jpg" | "jpeg" | "webp" | "svg"
                        )
                })
        });
        ensure!(
            valid,
            "Place a review option under Assets as a PNG, JPEG, WebP or SVG."
        );
        if let Some(link) = option.get("editUrl") {
            option["editUrl"] = json!(normalize_edit_url(link)?)
        }
    }
    let file = if relative.starts_with("Pipeline/") {
        ensure!(
            a["releaseAccepted"] == true,
            "Confirm the creator accepted delivery before registering plugin work."
        );
        store.register_work(id, relative)?
    } else {
        let p = store.get(id)?;
        let source = checked_path(&checked_path(&store.root, string(&p["folder"]))?, relative)?;
        let dest = match relative.split('/').collect::<Vec<_>>().as_slice() {
            ["Drafts", "Slides", _, "index.html"] => {
                json!({"name":"index.html","kind":"draft","mode":"slides"})
            }
            ["Assets", ..]
                if relative.to_ascii_lowercase().ends_with(".html")
                    || relative.to_ascii_lowercase().ends_with(".htm") =>
            {
                json!({"kind":"asset"})
            }
            [
                kind @ ("Drafts" | "Release"),
                mode @ ("Video" | "Slides"),
                name,
            ] => {
                json!({"name":name,"kind":if *kind=="Drafts"{"draft"}else{"release"},"mode":mode.to_ascii_lowercase()})
            }
            [kind @ ("Work" | "Assets"), name] => {
                json!({"name":name,"kind":if *kind=="Work"{"work"}else{"asset"},"mode":null})
            }
            _ => bail!(
                "Use Assets/<name>/index.html, Drafts/Slides/<version>/index.html or place a single output directly in Drafts/Video, Drafts/Slides, Release/Video, Release/Slides, Assets or Work."
            ),
        };
        let file = store.add_local_file(id, &dest, &source, "agent")?;
        if option.is_object() {
            // Re-read after registration advances the revision.
            let current = store.get(id)?;
            let mut options = array(&current["options"]).to_vec();
            let mut row = json!({"fileId":file["id"]});
            extend(&mut row, option);
            if let Some(old) = options.iter_mut().find(|r| r["fileId"] == file["id"]) {
                *old = row
            } else {
                options.push(row)
            }
            store.update(
                id,
                &json!({"options":options}),
                "agent",
                current["revision"].as_u64(),
            )?;
        }
        file
    };
    Ok(json!({"fileId":file["id"],"path":file["path"],"size":file["size"]}))
}

pub(super) fn call(
    store: &Store,
    root: &Path,
    bound: &str,
    name: &str,
    a: &Value,
) -> Result<Value> {
    let id = string(&a["projectId"]);
    let rev = a["revision"].as_u64();
    let file_id = string(&a["fileId"]);
    match name {
        "workspace_overview" => overview(store, root, bound, a),
        "create_project" => {
            let mut initial = a.clone();
            if a["mode"].is_null() {
                initial["mode"] = templates()[string(&a["template"])]["mode"].clone()
            }
            Ok(summary(&store.create(
                &json!({"name":a["name"],"projectOnly":true,"initial":initial}),
                "agent",
            )?))
        }
        "create_production" => {
            let parent = string(&a["parentId"]);
            ensure!(
                store.get(parent)?["projectOnly"] == true,
                "Choose a project parentId."
            );
            ensure!(
                a["sourceId"].is_null() || a["template"].is_null() && a["brief"].is_null(),
                "A copy uses the original template and brief."
            );
            Ok(summary(&store.create_output(
                parent,
                &without(a, &["parentId"]),
                "agent",
            )?))
        }
        "update_project" => {
            let mut patch = without(a, &["projectId", "revision"]);
            ensure!(patch != json!({}), "Provide a project change");
            if a["style"].is_object() {
                patch["style"] = merge_style(store.get(id)?["style"].take(), &a["style"])
            }
            Ok(summary(&store.update(id, &patch, "agent", rev)?))
        }
        "update_global_style" => {
            let previous = store.settings()?["style"].take();
            ensure!(
                a["globalVersion"] == style_version(&previous),
                "Global style changed. Read the style again."
            );
            let next = merge_style(previous.clone(), &a["style"]);
            let result = store.configure(&json!({"style":next}), "agent", Some(&previous))?;
            Ok(json!({"globalVersion":style_version(&result["style"])}))
        }
        "update_review" => {
            ensure!(a["patch"] != json!({}), "Provide a review change.");
            let file = store.deliverable(id, file_id, &a["patch"], "agent", rev)?;
            Ok(json!({"fileId":file["id"],"path":file["path"],"retired":file["retired"]==true}))
        }
        "update_release" => {
            ensure!(a["patch"] != json!({}), "Provide a release change.");
            store.update_release(id, file_id, &a["patch"], rev)
        }
        "address_feedback" => store.address(
            id,
            string(&a["noteId"]),
            a["addressed"] == true,
            "agent",
            rev,
        ),
        "import_source" => store.import_source(id, &pick(a, &["paths", "folder"]), "agent", None),
        "register_artifact" => register(store, id, a),
        "pipeline_skill" => {
            let p = store.get(id)?;
            if p["fixedMode"] == true && p["disconnected"] == true {
                return Ok(project_style_warning(&p));
            }
            let folder = checked_path(root, string(&p["folder"]))?;
            let mut out =
                json!({"project":folder,"style":effective_style(&store.settings()?["style"],&p)});
            extend(
                &mut out,
                agents::pipeline(string(&a["mode"]), string(&a["step"]), &folder)?,
            );
            Ok(out)
        }
        "style_references" => references(store, a),
        "add_style_reference" => {
            ensure!(
                a["fileId"].is_null() != a["url"].is_null(),
                "Provide exactly one URL or project file ID."
            );
            ensure!(
                !a["projectId"].is_null() || a["fileId"].is_null(),
                "Add a global file in Storybench or use its production scope."
            );
            Ok(reference_summary(&store.reference(
                a["projectId"].as_str(),
                "add",
                &without(a, &["projectId"]),
                "agent",
            )?))
        }
        "record_findings" => {
            let scope = owner(store, a)?;
            Ok(reference_summary(&store.reference(
                scope.as_deref(),
                "analyze",
                &without(a, &["projectId", "shared"]),
                "agent",
            )?))
        }
        _ => bail!("Tool {name} not found"),
    }
}
