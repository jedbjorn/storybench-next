use super::*;

const COMMON: &[&str] = &["title", "format", "tags"];
const PUBLISHING: &[&str] = &["titles", "description", "thumbnailIds", "canvaUrl"];
const VIDEO: &[&str] = &[
    "titles",
    "description",
    "thumbnailIds",
    "canvaUrl",
    "thumbnailId",
    "captionId",
];
const RELEASE: &[&str] = &["consumed", "consumedAt", "url"];
const GENERATED: &[&str] = &["sourceId", "titlesId", "descriptionId"];

fn image(name: &str) -> bool {
    matches!(
        ext(name).as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "svg" | "avif" | "gif"
    )
}
fn caption(name: &str) -> bool {
    matches!(ext(name).as_str(), "vtt" | "srt")
}

type FileMap<'a> = HashMap<&'a str, &'a Value>;
fn file_map(p: &Value) -> FileMap<'_> {
    rows(&p["files"]).iter().map(|f| (s(&f["id"]), f)).collect()
}

fn list(value: &Value, label: &str, count: usize, limit: usize) -> Result<Value> {
    check!(
        value.is_array() && rows(value).len() <= count,
        format!("Choose up to {count} {label}")
    );
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for row in rows(value) {
        let item = string(row, label, limit, true)?;
        check!(seen.insert(item), format!("Duplicate {label}"));
        result.push(Value::from(item));
    }
    Ok(result.into())
}
fn attachment(
    files: &FileMap<'_>,
    file: &Value,
    id: &Value,
    valid: fn(&str) -> bool,
    message: &str,
) -> Result<()> {
    check!(
        files.get(s(id)).is_some_and(|item| {
            valid(s(&item["name"]))
                && ((item["kind"] == "asset" && s(&item["path"]).starts_with("Assets/"))
                    || (file["kind"] == "release"
                        && has(file, "path")
                        && (has(file, "sourceId") || yes(&file["packaged"]))
                        && dirname(s(&file["path"])) == dirname(s(&item["path"]))))
        }),
        message
    );
    Ok(())
}

fn apply(files: &FileMap<'_>, file: &mut Value, patch: &Value) -> Result<()> {
    check!(
        matches!(s(&file["kind"]), "draft" | "release") && !file["mode"].is_null(),
        "Choose a draft or release"
    );
    let draft = file["kind"] == "draft";
    for (field, val) in object(patch, "deliverable changes")? {
        let key = field.as_str();
        check!(
            key == "retired"
                || COMMON.contains(&key)
                || (draft && key == "previousId")
                || (!draft && RELEASE.contains(&key))
                || (VIDEO.contains(&key) && file["mode"] == "video" && movie(s(&file["name"]))),
            format!("Unsupported deliverable field {key}")
        );
        file[key] = match key {
            "title" => js_trim(string(val, "Title", 300, false)?).into(),
            "format" => {
                check!(
                    if file["mode"] == "slides" {
                        val == "presentation"
                    } else {
                        matches!(s(val), "long" | "short")
                    },
                    "Choose a compatible format"
                );
                val.clone()
            }
            "tags" => list(val, "tags", 30, 80)?,
            "titles" => list(val, "titles", 3, 300)?,
            "description" => string(val, "Description", 16000, false)?.into(),
            "canvaUrl" => {
                check!(!draft, "Add a Canva link in Release");
                let url = js_trim(string(val, "Canva URL", 2048, false)?)
                    .split(['?', '#'])
                    .next()
                    .unwrap();
                if val == "" || pattern!(r"^https://canva\.link/[a-zA-Z0-9_-]+/?$").is_match(url) {
                    url.into()
                } else {
                    normalize_edit_url(&json!(url))?.into()
                }
            }
            "thumbnailIds" => {
                let ids = list(val, "thumbnails", 3, 128)?;
                for id in rows(&ids) {
                    attachment(files, file, id, image, "Choose an image asset")?;
                }
                ids
            }
            "thumbnailId" => val.clone(),
            "captionId" => {
                if !val.is_null() {
                    attachment(files, file, val, caption, "Choose an SRT or VTT asset")?;
                }
                val.clone()
            }
            "retired" | "consumed" => {
                check!(val.is_boolean(), format!("Invalid {key} status"));
                val.clone()
            }
            "previousId" => {
                check!(
                    files.get(s(val)).is_some_and(|prev| prev["kind"] == "draft"
                        && prev["mode"] == file["mode"]
                        && prev["id"] != file["id"]),
                    "Choose a different draft in this mode"
                );
                check!(
                    file["previousId"].is_null() || file["previousId"] == *val,
                    "This draft already has a predecessor"
                );
                val.clone()
            }
            "consumedAt" => {
                if val.is_null() || val == "" {
                    Value::Null
                } else {
                    let date = s(val);
                    check!(
                        timestamp(val)
                            || (date.len() == 10
                                && chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                                    .is_ok_and(|d| d.to_string() == date)),
                        "Invalid publication date"
                    );
                    val.clone()
                }
            }
            "url" => {
                if val == "" {
                    "".into()
                } else {
                    let url = Value::String(style::address(val)?);
                    string(&url, "URL", 2048, false)?;
                    url
                }
            }
            _ => unreachable!(),
        };
    }
    if !file["thumbnailId"].is_null() && !rows(&file["thumbnailIds"]).contains(&file["thumbnailId"])
    {
        check!(
            !has(patch, "thumbnailId"),
            "Choose a selected thumbnail from the list"
        );
        file["thumbnailId"] = Value::Null;
    }
    check!(
        !yes(&file["retired"]) || !yes(&file["consumed"]),
        "Move a consumed release back to staged before retiring it"
    );
    if patch["consumed"] == false {
        file["consumedAt"] = Value::Null;
    }
    if yes(&patch["consumed"]) && file["consumedAt"].is_null() {
        file["consumedAt"] = now().into();
    }
    check!(
        !yes(&file["consumed"]) || !file["consumedAt"].is_null(),
        "Choose a date or move the release back to staged"
    );
    check!(
        file["consumedAt"].is_null() || yes(&file["consumed"]),
        "Mark the release used before setting a date"
    );
    Ok(())
}

pub fn release_info(file: &Value) -> Option<Value> {
    if file["kind"] != "release" || truthy(&file["missing"]) {
        return None;
    }
    let deck = file["mode"] == "slides";
    if !deck && (file["mode"] != "video" || !movie(s(&file["name"]))) {
        return None;
    }
    let format = if deck {
        "presentation"
    } else {
        file["format"].as_str().unwrap_or("unclassified")
    };
    let state = if yes(&file["retired"]) {
        "retired"
    } else if yes(&file["consumed"]) {
        "consumed"
    } else {
        "staged"
    };
    Some(json!({"format":format,"releaseState":state}))
}

pub(super) fn edit_release(p: &mut Value, i: usize, patch: &Value, video_only: bool) -> Result<()> {
    let mut file = p["files"][i].clone();
    check!(
        release_info(&file).is_some_and(|info| info["releaseState"] == "staged")
            && (!video_only || file["mode"] == "video"),
        if video_only {
            "Choose a staged video release"
        } else {
            "Choose a staged release"
        }
    );
    let fields = object(patch, "release changes")?;
    check!(
        !fields.is_empty()
            && fields
                .keys()
                .all(|k| matches!(k.as_str(), "format" | "tags")
                    || (file["mode"] == "video"
                        && (PUBLISHING.contains(&k.as_str()) || k == "captionId"))),
        "Only format, tags and video publishing details can be updated by an agent"
    );
    if !file["thumbnailId"].is_null() && has(patch, "thumbnailIds") {
        check!(
            rows(&patch["thumbnailIds"]).contains(&file["thumbnailId"]),
            "Keep the selected thumbnail"
        );
    }
    apply(&file_map(p), &mut file, patch)?;
    p["files"][i] = file;
    Ok(())
}

pub fn draft_format<'a>(project: &'a Value, file: &'a Value) -> Option<&'a str> {
    if has(file, "format") || file["mode"] != "video" {
        return file["format"].as_str();
    }
    let formats = rows(&project["files"])
        .iter()
        .filter(|f| {
            f["kind"] == "release"
                && f["sourceId"] == file["id"]
                && !yes(&f["retired"])
                && !truthy(&f["missing"])
        })
        .filter_map(|f| f["format"].as_str())
        .collect::<HashSet<_>>();
    if formats.len() == 1 {
        formats.into_iter().next()
    } else {
        None
    }
}

pub fn check_successor(project: &Value, previous: &Value, except: Option<&Value>) -> Result<()> {
    if let Some(next) = rows(&project["files"]).iter().find(|f| {
        except.is_none_or(|file| file["id"] != f["id"]) && f["previousId"] == previous["id"]
    }) {
        return Err(error(
            409,
            format!(
                "{} was already replaced by {}",
                s(&previous["name"]),
                s(&next["name"])
            ),
        ));
    }
    Ok(())
}

pub(super) fn edit_deliverable(p: &mut Value, i: usize, patch: &Value) -> Result<String> {
    let mut file = p["files"][i].clone();
    let draft = file["kind"] == "draft";
    if draft {
        check!(
            !object(patch, "draft changes")?
                .keys()
                .any(|k| PUBLISHING.contains(&k.as_str()) || k == "thumbnailId"),
            "Add publishing details in Release"
        );
    }
    let old = file["previousId"].clone();
    let files = file_map(p);
    apply(&files, &mut file, patch)?;
    if draft && file["retired"].is_null() {
        file["retired"] = false.into();
    }
    let name = s(&file["name"]);
    let summary = if !file["previousId"].is_null() && file["previousId"] != old {
        let previous = files[s(&file["previousId"])];
        let mut current = Some(previous);
        while let Some(item) = current {
            check!(item["id"] != file["id"], "A draft cannot replace itself");
            current = files.get(s(&item["previousId"])).copied();
        }
        check!(!yes(&file["retired"]), "Choose an active successor");
        check_successor(p, previous, Some(&file))?;
        let summary = format!("Replaced {} with {name}", s(&previous["name"]));
        if !has(&file, "format")
            && let Some(format) = draft_format(p, previous)
        {
            file["format"] = format.into();
        }
        let j = file_index(p, s(&previous["id"]))?;
        p["files"][j]["retired"] = true.into();
        for note in rows_mut(&mut p["notes"]) {
            if note["fileId"] != file["previousId"] || yes(&note["resolved"]) {
                continue;
            }
            if note["fromFileId"].is_null() {
                note["fromFileId"] = file["previousId"].clone();
            }
            note["fileId"] = file["id"].clone();
        }
        summary
    } else if has(patch, "retired") {
        format!(
            "{} {name}",
            if yes(&file["retired"]) {
                "Retired"
            } else {
                "Restored"
            }
        )
    } else if has(patch, "consumed") {
        format!(
            "{} · {name}",
            if yes(&file["consumed"]) {
                "Marked consumed"
            } else {
                "Moved to staged"
            }
        )
    } else {
        format!("Updated {} · {name}", s(&file["kind"]))
    };
    p["files"][i] = file;
    Ok(summary)
}

pub(super) fn prepare_release(p: &Value, original: &Value, patch: &Value) -> Result<Value> {
    check!(
        original["kind"] == "draft" && !original["mode"].is_null() && !yes(&original["retired"]),
        "Choose an active draft"
    );
    let mut file = json!({"kind":"release","mode":original["mode"],"name":original["name"],"sourceId":original["id"]});
    merge(&mut file, &pick(original, COMMON));
    merge(&mut file, &pick(original, VIDEO));
    apply(&file_map(p), &mut file, patch)?;
    Ok(file)
}

pub(super) fn validate(p: &Value) -> Result<()> {
    let files = file_map(p);
    let mut visited = HashSet::new();
    for file in rows(&p["files"]) {
        for (field, kind, msg) in [
            (
                "thumbnailSourceId",
                image as fn(&str) -> bool,
                "Invalid thumbnail source",
            ),
            (
                "captionSourceId",
                caption as fn(&str) -> bool,
                "Invalid caption source",
            ),
        ] {
            if let Some(id) = file.get(field) {
                check!(
                    file["kind"] == "release"
                        && file["mode"] == "video"
                        && kind(s(&file["name"]))
                        && valid_id(id)
                        && files
                            .get(s(id))
                            .is_none_or(|f| f["kind"] == "asset" && kind(s(&f["name"]))),
                    msg
                );
            }
        }
        if has(file, "packaged") {
            check!(
                yes(&file["packaged"])
                    && file["sourceId"].is_null()
                    && file["kind"] == "release"
                    && file["mode"] == "video"
                    && movie(s(&file["name"]))
                    && s(&file["path"]).split('/').count() == 4,
                "Invalid video package"
            );
        }
        let mut patch = Map::new();
        for &key in ["retired"]
            .iter()
            .chain(COMMON)
            .chain(VIDEO)
            .chain(["previousId"].iter())
            .chain(RELEASE)
        {
            if let Some(value) = file.get(key) {
                patch.insert(key.into(), value.clone());
            }
        }
        if !patch.is_empty() {
            let mut normalized = file.clone();
            apply(&files, &mut normalized, &Value::Object(patch))?;
            check!(normalized == *file, "Invalid deliverable metadata");
        }
        for &key in GENERATED {
            let Some(id) = file.get(key) else { continue };
            if file["mode"] == "video" && movie(s(&file["name"])) {
                check!(
                    s(&file["path"]).split('/').count() == 4,
                    "Invalid video package folder"
                );
            }
            let item = files.get(s(id));
            let valid = if key == "sourceId" {
                valid_id(id)
                    && item.is_none_or(|f| f["kind"] == "draft" && f["mode"] == file["mode"])
            } else {
                (has(file, "sourceId") || yes(&file["packaged"]))
                    && item.is_some_and(|f| {
                        f["kind"] == "release"
                            && f["name"] == format!("{}.txt", key.trim_end_matches("Id"))
                            && dirname(s(&f["path"])) == dirname(s(&file["path"]))
                    })
            };
            check!(
                file["kind"] == "release" && valid,
                "Invalid release attachment"
            );
        }
        if !has(file, "previousId") || visited.contains(s(&file["id"])) {
            continue;
        }
        let mut chain = HashSet::new();
        let mut row = Some(file);
        while let Some(item) = row {
            if visited.contains(s(&item["id"])) {
                break;
            }
            check!(chain.insert(s(&item["id"])), "Circular draft history");
            row = files.get(s(&item["previousId"])).copied();
        }
        visited.extend(chain);
    }
    Ok(())
}

pub(super) fn unlink_missing(file: &mut Value, ids: &HashSet<String>) {
    for key in [
        "previousId",
        "titlesId",
        "descriptionId",
        "captionId",
        "thumbnailId",
    ] {
        if !file[key].is_null() && !ids.contains(s(&file[key])) {
            remove(file, key);
        }
    }
    if let Some(items) = file.get_mut("thumbnailIds").and_then(Value::as_array_mut) {
        items.retain(|id| ids.contains(s(id)));
    }
}
