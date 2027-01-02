use super::*;

static DEFAULTS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("templates.json")).expect("bundled templates")
});
pub fn fields() -> Value {
    DEFAULTS["fields"].clone()
}
pub fn templates() -> Value {
    DEFAULTS["templates"].clone()
}
pub(super) fn preset(name: &str) -> &'static Value {
    &DEFAULTS["templates"][name]
}
pub(super) fn style_field(name: &str) -> bool {
    has(&DEFAULTS["fields"], name)
}

pub fn effective_style(global: &Value, project: &Value) -> Value {
    let template = preset(s(&project["template"]));
    let same_mode = template["mode"] == project["mode"];
    let mut result = template["style"].clone();
    if result.is_null() {
        result = json!({});
    }
    if yes(&project["fixedMode"]) && !same_mode {
        remove(&mut result, "deliverables");
    }
    let owned = rows(&template["owns"]);
    for (i, layer) in [global, &project["projectStyle"], &project["style"]]
        .into_iter()
        .enumerate()
    {
        for (k, v) in layer.as_object().into_iter().flatten() {
            if style_field(k)
                && !js_trim(s(v)).is_empty()
                && (i == 2 || !same_mode || !owned.iter().any(|key| key == k))
            {
                result[k] = v.clone();
            }
        }
    }
    let privacy = [
        &template["style"],
        global,
        &project["projectStyle"],
        &project["style"],
    ]
    .into_iter()
    .map(|layer| s(&layer["privacy"]))
    .filter(|x| !x.is_empty())
    .collect::<IndexSet<_>>();
    result["privacy"] = privacy.into_iter().collect::<Vec<_>>().join("\n").into();
    result
}

pub(super) fn object<'a>(value: &'a Value, label: &str) -> Result<&'a Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| error(400, format!("Expected {label}")))
}

pub(super) fn string<'a>(
    value: &'a Value,
    label: &str,
    max: usize,
    required: bool,
) -> Result<&'a str> {
    check!(
        value.is_string()
            && s(value).encode_utf16().count() <= max
            && (!required || !js_trim(s(value)).is_empty()),
        format!("{label} must be {}–{max} characters", u8::from(required))
    );
    Ok(if required {
        js_trim(s(value))
    } else {
        s(value)
    })
}

pub(super) fn style(value: &Value) -> Result<Value> {
    for (key, val) in object(value, "style")? {
        check!(style_field(key), format!("Unknown style field {key}"));
        string(val, key, 16000, false)?;
    }
    Ok(value.clone())
}

pub(super) fn policy(value: &Value) -> Result<Value> {
    object(value, "retention settings")?;
    for key in ["workDays", "draftDays"] {
        check!(
            value[key].as_u64().is_some_and(|x| x <= 3650),
            "Retention must be 0–3650 whole days"
        );
    }
    check!(
        value["automatic"].is_boolean(),
        "Choose whether automatic cleanup is enabled"
    );
    Ok(pick(value, &["workDays", "draftDays", "automatic"]))
}

pub(super) fn check_mode(value: &Value) -> Result<&str> {
    check!(
        matches!(s(value), "video" | "slides"),
        "Choose video or slides"
    );
    Ok(s(value))
}

fn checked_rows(
    array: &Value,
    label: &str,
    mut convert: impl FnMut(&Value, &mut Value) -> Result<()>,
) -> Result<Value> {
    check!(array.is_array(), format!("Expected an array of {label}"));
    let mut seen = HashSet::new();
    let mut output = Vec::new();
    for row in rows(array) {
        object(row, label)?;
        let id = if row["id"].is_null() {
            Value::from(uuid())
        } else {
            row["id"].clone()
        };
        check!(
            valid_id(&id) && seen.insert(s(&id).to_owned()),
            format!("Invalid or duplicate ID in {label}")
        );
        let mut next = json!({"id":id});
        convert(row, &mut next)?;
        output.push(next);
    }
    Ok(output.into())
}

fn notes(array: &Value, project: &Value) -> Result<Value> {
    let old: HashMap<_, _> = rows(&project["notes"])
        .iter()
        .map(|r| (s(&r["id"]), r))
        .collect();
    let files: HashMap<_, _> = rows(&project["files"])
        .iter()
        .map(|r| (s(&r["id"]), r))
        .collect();
    let retired = |id: &Value| files.get(s(id)).is_some_and(|x| yes(&x["retired"]));
    let result = checked_rows(array, "notes", |row, note| {
        let previous = old.get(s(&row["id"]));
        check!(
            previous.map_or_else(
                || files.contains_key(s(&row["fileId"])),
                |p| p["fileId"] == row["fileId"]
            ),
            "Missing or changed review target"
        );
        check!(
            previous.is_some() || !retired(&row["fileId"]),
            "Restore the draft before commenting"
        );
        note["fileId"] = row["fileId"].clone();
        if let Some(from) = previous.and_then(|p| p.get("fromFileId")) {
            note["fromFileId"] = from.clone();
        }
        note["text"] = string(&row["text"], "Comment", 4000, true)?.into();
        note["createdAt"] = previous
            .map(|p| p["createdAt"].clone())
            .unwrap_or_else(|| now().into());
        note["resolved"] = if row["resolved"].is_null() {
            false.into()
        } else {
            row["resolved"].clone()
        };
        check!(note["resolved"].is_boolean(), "Invalid review status");
        if let Some(x) = row
            .get("addressed")
            .or_else(|| previous.and_then(|p| p.get("addressed")))
        {
            check!(x.is_boolean(), "Invalid feedback status");
            note["addressed"] = x.clone();
        }
        if !row["time"].is_null() {
            check!(
                row["time"].as_f64().is_some_and(|x| x >= 0.0),
                "Invalid start time"
            );
            note["time"] = row["time"].clone();
        }
        if !row["end"].is_null() {
            check!(
                row["end"]
                    .as_f64()
                    .zip(note["time"].as_f64())
                    .is_some_and(|(end, time)| end >= time),
                "Invalid end time"
            );
            note["end"] = row["end"].clone();
        }
        if !row["slide"].is_null() {
            check!(positive(&row["slide"]), "Invalid slide");
            note["slide"] = row["slide"].clone();
        }
        if !row["slideKey"].is_null() {
            check!(
                has(note, "slide") && !s(&row["slideKey"]).contains(js_whitespace),
                "Choose a deck slide"
            );
            note["slideKey"] = string(&row["slideKey"], "Slide identifier", 300, true)?.into();
        }
        if !row["stage"].is_null() {
            check!(
                has(note, "slideKey") && positive(&row["stage"]),
                "Invalid slide stage"
            );
            note["stage"] = row["stage"].clone();
        }
        if !row["stageLabel"].is_null() {
            check!(has(note, "stage"), "Choose a stage");
            note["stageLabel"] = string(&row["stageLabel"], "Stage label", 500, false)?.into();
        }
        if !row["box"].is_null() {
            let b = &row["box"];
            let [x, y, w, h] = ["x", "y", "w", "h"].map(|k| b[k].as_f64().unwrap_or(f64::NAN));
            check!(
                x >= 0.0
                    && y >= 0.0
                    && w > 0.0
                    && h > 0.0
                    && x + w <= 1.000011
                    && y + h <= 1.000011,
                "Annotation must fit inside the frame"
            );
            note["box"] = pick(b, &["x", "y", "w", "h"]);
        }
        Ok(())
    })?;
    for previous in old.values() {
        if retired(&previous["fileId"]) {
            check!(
                find_id(&result, &previous["id"]) == Some(*previous),
                "Restore the draft before changing feedback"
            );
        }
    }
    Ok(result)
}

fn story(array: &Value, project: &Value, key: &str) -> Result<Value> {
    let file_ids: HashSet<_> = rows(&project["files"])
        .iter()
        .map(|f| s(&f["id"]))
        .collect();
    let old: HashMap<_, _> = rows(&project[key])
        .iter()
        .map(|r| (s(&r["id"]), r))
        .collect();
    checked_rows(array, "beats", |row, beat| {
        let assets = &row["assets"];
        check!(
            (assets.is_null() || assets.is_array())
                && rows(assets).iter().all(|id| file_ids.contains(s(id))),
            "Missing beat attachment"
        );
        beat["title"] = string(&row["title"], "Beat title", 300, true)?.into();
        beat["body"] = if row["body"].is_null() {
            "".into()
        } else {
            string(&row["body"], "Beat text", 100000, false)?.into()
        };
        let ids = rows(assets).iter().map(s).collect::<IndexSet<_>>();
        beat["assets"] = json!(ids.into_iter().collect::<Vec<_>>());
        let optional = |field: &str| {
            row.get(field)
                .or_else(|| old.get(s(&row["id"])).and_then(|p| p.get(field)))
        };
        if let Some(episode) = optional("episode") {
            check!(positive(episode), "Invalid episode number");
            beat["episode"] = episode.clone();
        }
        for (field, label, max) in [
            ("speakerNotes", "Speaker notes", 16000),
            ("visualIdea", "Visual idea", 4000),
        ] {
            if let Some(val) = optional(field)
                && !js_trim(string(val, label, max, false)?).is_empty()
            {
                beat[field] = val.clone();
            }
        }
        Ok(())
    })
}

pub fn normalize_edit_url(value: &Value) -> Result<String> {
    let clean = js_trim(s(value))
        .split(['?', '#'])
        .next()
        .unwrap_or_default();
    check!(
        pattern!(
            r"^https://www\.canva\.com/(?:design/(?:[a-zA-Z0-9_-]+/){1,2}edit|d/[a-zA-Z0-9_-]+)/?$"
        )
        .is_match(clean),
        "Use a Canva design edit URL on https://www.canva.com"
    );
    Ok(clean.trim_end_matches('/').to_owned())
}

fn graphic_options(array: &Value, project: &Value) -> Result<Value> {
    check!(array.is_array(), "Expected graphic options");
    let mut seen = HashSet::new();
    let mut output = Vec::new();
    for row in rows(array) {
        object(row, "graphic option")?;
        let file = find_id(&project["files"], &row["fileId"]);
        check!(
            file.is_some_and(|f| f["kind"] == "asset"
                && matches!(
                    ext(s(&f["name"])).as_str(),
                    "png" | "jpg" | "jpeg" | "webp" | "svg"
                )),
            "Choose an image asset"
        );
        check!(seen.insert(s(&row["fileId"])), "Duplicate graphic option");
        let source = row.get("source").map_or("local", s);
        check!(
            matches!(source, "local" | "canva"),
            "Unknown graphic source"
        );
        let mut next = json!({"fileId":row["fileId"],"title":string(&row["title"],"Graphic title",140,true)?,"source":source});
        if let Some(value) = row.get("editUrl") {
            next["editUrl"] = normalize_edit_url(value)?.into();
        }
        if let Some(page) = row.get("page") {
            check!(positive(page), "Invalid graphic page");
            next["page"] = page.clone();
        }
        output.push(next);
    }
    Ok(output.into())
}

pub(super) fn patch_project(p: &mut Value, patch: &Value) -> Result<()> {
    for (key, value) in object(patch, "project changes")? {
        p[key] = match key.as_str() {
            "name" => {
                let name = string(value, "Name", 140, true)?;
                if yes(&p["projectOnly"]) {
                    p["productionName"] = name.into();
                }
                name.into()
            }
            "archived" => {
                check!(value.is_boolean(), "Invalid archive status");
                value.clone()
            }
            "brief" => string(value, "Brief", 100000, false)?.into(),
            "mode" => {
                check!(
                    !yes(&p["fixedMode"]) || p["mode"] == *value,
                    "A production’s format is fixed"
                );
                check_mode(value)?.into()
            }
            "style" => style(value)?,
            "beats" => story(value, p, key)?,
            "shortBeats" => {
                check!(
                    !yes(&p["projectOnly"])
                        && (p["mode"] == "video" || (!yes(&p["fixedMode"]) && has(p, key))),
                    "Choose a video production"
                );
                story(value, p, key)?
            }
            "options" => graphic_options(value, p)?,
            "choice" => value.clone(),
            "notes" => notes(value, p)?,
            "template" => {
                check!(
                    value.is_string() && !preset(s(value)).is_null(),
                    "Unknown template"
                );
                value.clone()
            }
            _ => return Err(error(400, format!("Unknown project field {key}"))),
        };
    }
    if !p["choice"].is_null()
        && !rows(&p["options"])
            .iter()
            .any(|opt| opt["fileId"] == p["choice"])
    {
        check!(!has(patch, "choice"), "Choose an existing graphic option");
        p["choice"] = Value::Null;
    }
    Ok(())
}

pub(super) fn new_project(input: &Value) -> Result<Value> {
    let mut p = json!({"id":uuid(),"revision":0,"files":[],"style":{},"notes":[],"options":[],"choice":null,"references":[],"proposal":null,"history":[]});
    let template = input
        .get("template")
        .cloned()
        .unwrap_or_else(|| "blank".into());
    let brief = input.get("brief").cloned().unwrap_or_else(|| "".into());
    patch_project(
        &mut p,
        &json!({"name":input["name"],"template":template,"brief":brief}),
    )?;
    let preset = preset(s(&template));
    let mode = if input["mode"].is_null() {
        &preset["mode"]
    } else {
        &input["mode"]
    };
    let beats = rows(&preset["beats"])
        .iter()
        .map(|title| json!({"title":title}))
        .collect::<Vec<_>>();
    patch_project(&mut p, &json!({"mode":mode,"beats":beats}))?;
    Ok(p)
}

pub(super) fn summarize(patch: &Value, before: &Value, after: &Value) -> String {
    let mut labels = Vec::new();
    let file_label = |id: &Value| {
        find_id(&after["files"], id).map_or(String::new(), |f| format!(" · {}", s(&f["name"])))
    };
    for key in patch
        .as_object()
        .into_iter()
        .flatten()
        .map(|(k, _)| k.as_str())
    {
        let next = rows(&after[key]);
        let label = match key {
            "notes" => {
                let old: HashMap<_, _> = rows(&before[key])
                    .iter()
                    .map(|r| (s(&r["id"]), &r["resolved"]))
                    .collect();
                let added: Vec<_> = next
                    .iter()
                    .filter(|r| !old.contains_key(s(&r["id"])))
                    .collect();
                if added.len() == 1 {
                    format!(
                        "comment on {}",
                        lookup_file(after, s(&added[0]["fileId"]))
                            .map(|f| s(&f["name"]))
                            .unwrap_or_default()
                    )
                } else if !added.is_empty() {
                    format!("{} comments", added.len())
                } else if next.len() < old.len() {
                    "feedback list".to_owned()
                } else if next.iter().any(|r| old[s(&r["id"])] != &r["resolved"]) {
                    "review status".to_owned()
                } else {
                    "feedback".to_owned()
                }
            }
            "options" => format!("graphic options ({})", next.len()),
            "choice" => {
                if after[key].is_null() {
                    format!("cleared graphic choice{}", file_label(&before[key]))
                } else {
                    format!("graphic choice{}", file_label(&after[key]))
                }
            }
            "mode" => format!("{} view", s(&after[key])),
            "archived" => if yes(&after[key]) {
                "archived"
            } else {
                "restored from archive"
            }
            .into(),
            "shortBeats" => format!("shorts ({} beats)", next.len()),
            "beats" => format!("story ({} beats)", next.len()),
            _ => key.to_owned(),
        };
        labels.push(label);
    }
    if !before["choice"].is_null() && after["choice"].is_null() && !has(patch, "choice") {
        labels.push(format!(
            "cleared graphic choice{}",
            file_label(&before["choice"])
        ));
    }
    format!("Updated {}", labels.join(", "))
}
