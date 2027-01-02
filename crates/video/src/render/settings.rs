use super::{read_manifest, same};
use crate::cache::is_hash;
use crate::input::{assert_video_input, valid_path, valid_ref};
use crate::timeline::{shot_source, span, valid_name as valid_timeline};
use crate::{allowed, check, compact, num, pick, present, remove, rows, text, uint};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::path::Path;
use storybench_core::{Result, error};

const LAYOUT_FIELDS: [&str; 4] = ["picture", "crop", "masks", "mute"];
const RECT_FIELDS: [&str; 4] = ["x", "y", "width", "height"];
const SETTINGS: [&str; 10] = [
    "timeline",
    "brief",
    "revision",
    "name",
    "width",
    "height",
    "fps",
    "audio",
    "layouts",
    "proofTimes",
];
const MAX_SAFE_INT: u64 = (1 << 53) - 1;

pub(super) fn check_name(name: &str) -> Result<()> {
    check(
        (1..=80).contains(&name.len())
            && name.bytes().enumerate().all(|(index, b)| {
                b.is_ascii_alphanumeric() || (index > 0 && matches!(b, b'-' | b'_'))
            }),
        "Render name does not match the permitted pattern.",
    )
}

fn integer(value: &Value, min: u64, max: u64) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.fract() == 0.0 && (min as f64..=max as f64).contains(&n))
}

fn rectangle(value: &Value) -> Result<Value> {
    let valid = allowed(value, &RECT_FIELDS)
        && RECT_FIELDS.into_iter().all(|field| {
            let minimum = u64::from(matches!(field, "width" | "height"));
            integer(&value[field], minimum, 8192)
        });
    check(valid, "Use a valid crop or mask rectangle.")?;
    Ok(
        json!({"x":num(&value["x"]) as u64,"y":num(&value["y"]) as u64,
        "width":num(&value["width"]) as u64,"height":num(&value["height"]) as u64}),
    )
}

fn masks(value: &Value) -> Result<Value> {
    check(
        value.as_array().is_some_and(|masks| masks.len() <= 20),
        "Use up to 20 mask rectangles.",
    )?;
    Ok(Value::Array(
        rows(value).iter().map(rectangle).collect::<Result<_>>()?,
    ))
}

fn layout(value: &Value, patch: bool) -> Result<Value> {
    let fields = ["segment", "picture", "crop", "masks", "mute"];
    check(
        allowed(value, &fields)
            && (1..=160).contains(&text(&value["segment"]).encode_utf16().count()),
        "Use a valid render layout and segment ID.",
    )?;
    let mut result = pick(value, &["segment"]);
    for key in LAYOUT_FIELDS {
        let Some(value) = value.get(key) else {
            continue;
        };
        result[key] = if value.is_null() && patch {
            Value::Null
        } else {
            match key {
                "picture" => {
                    check(
                        valid_path(text(value)),
                        "Use a portable project-relative path.",
                    )?;
                    value.clone()
                }
                "crop" => rectangle(value)?,
                "masks" => masks(value)?,
                _ => {
                    check(value.is_boolean(), "Layout mute must be a boolean.")?;
                    value.clone()
                }
            }
        };
    }
    Ok(result)
}

fn settings(value: &Value, request: bool) -> Result<Value> {
    check(
        value.is_object()
            && value
                .as_object()
                .unwrap()
                .keys()
                .all(|key| SETTINGS.contains(&key.as_str()) || (request && key == "inheritFrom")),
        "Invalid render settings field.",
    )?;
    check(
        valid_timeline(text(&value["timeline"])),
        "Invalid video timeline name",
    )?;
    check(
        value
            .get("brief")
            .is_none_or(|brief| valid_timeline(text(brief))),
        "Invalid video editing brief name",
    )?;
    check(
        integer(&value["revision"], 1, MAX_SAFE_INT),
        "Invalid video timeline revision",
    )?;
    check_name(text(&value["name"]))?;
    if let Some(previous) = value.get("inheritFrom") {
        check_name(text(previous))?;
    }
    let mut result = pick(value, &SETTINGS);
    result["revision"] = json!(num(&value["revision"]) as u64);
    for field in ["width", "height"] {
        if request && value.get(field).is_none() {
            continue;
        }
        let limit = &value[field];
        check(
            integer(limit, 2, 8192),
            format!("Use a canvas {field} from 2 to 8192."),
        )?;
        let limit = num(limit) as u64;
        check(limit.is_multiple_of(2), "Use an even canvas dimension")?;
        result[field] = json!(limit);
    }
    if let Some(fps) = value.get("fps") {
        check(
            integer(fps, 1, 60) && super::media::RATE.is_multiple_of(num(fps) as u64),
            "Use a frame rate from 1 to 60 that divides 48000, such as 24, 25, 30, 50 or 60",
        )?;
        result["fps"] = json!(num(fps) as u64);
    } else if !request {
        result["fps"] = json!(30);
    }
    if let Some(audio) = value.get("audio") {
        check(
            matches!(text(audio), "source" | "alternate" | "mute"),
            "Invalid render audio selection.",
        )?;
    } else if !request {
        result["audio"] = json!("source");
    }
    if let Some(layouts) = value.get("layouts") {
        check(
            layouts
                .as_array()
                .is_some_and(|layouts| layouts.len() <= 500),
            "Use up to 500 render layouts.",
        )?;
        result["layouts"] = Value::Array(
            rows(layouts)
                .iter()
                .map(|item| layout(item, request))
                .collect::<Result<_>>()?,
        );
    } else if !request {
        result["layouts"] = json!([]);
    }
    if let Some(times) = value.get("proofTimes") {
        check(
            times.as_array().is_some_and(|times| {
                times.len() <= 24 && times.iter().all(|t| t.as_f64().is_some_and(|t| t >= 0.0))
            }),
            "Use up to 24 nonnegative proof times.",
        )?;
    }
    let mut result = pick(&result, &SETTINGS);
    if let Some(previous) = value.get("inheritFrom") {
        result["inheritFrom"] = previous.clone();
    }
    Ok(result)
}

pub(super) fn parse_request(value: &Value) -> Result<Value> {
    settings(value, true)
}

pub(super) fn parse_manifest(value: &Value) -> Result<Value> {
    let invalid = "Invalid render manifest.";
    check(
        num(&value["format"]) == 1.0
            && integer(&value["frames"], 1, MAX_SAFE_INT)
            && is_hash(text(&value["timelineFingerprint"]))
            && is_hash(text(&value["sha256"]))
            && matches!(text(&value["audio"]), "source" | "alternate" | "silence")
            && value["cuts"]
                .as_array()
                .is_some_and(|cuts| (1..=500).contains(&cuts.len()))
            && value["proofs"]
                .as_array()
                .is_some_and(|proofs| proofs.len() <= 24),
        invalid,
    )?;
    let fields = [
        "format",
        "settings",
        "inheritFrom",
        "briefRevision",
        "cuts",
        "reuse",
        "pictures",
        "sources",
        "timelineFingerprint",
        "frames",
        "sha256",
        "audio",
        "proofs",
    ];
    let mut result = pick(value, &fields);
    result["format"] = json!(1);
    result["frames"] = json!(num(&value["frames"]) as u64);
    result["settings"] = settings(&value["settings"], false)?;
    if let Some(previous) = value.get("inheritFrom") {
        check_name(text(previous))?;
    }
    if let Some(revision) = value.get("briefRevision") {
        check(integer(revision, 1, MAX_SAFE_INT), invalid)?;
        result["briefRevision"] = json!(num(revision) as u64);
    }
    const CUT_FIELDS: [&str; 9] = [
        "id",
        "src",
        "sourceIndex",
        "duration",
        "frames",
        "crop",
        "masks",
        "mute",
        "visual",
    ];
    let cuts = rows(&value["cuts"])
        .iter()
        .map(|cut| {
            check(
                !text(&cut["id"]).is_empty()
                    && cut["mute"].is_boolean()
                    && cut.get("visual").is_none_or(Value::is_string)
                    && rows(&cut["frames"]).len() == 2
                    && integer(&cut["frames"][0], 0, MAX_SAFE_INT)
                    && integer(&cut["frames"][1], 1, MAX_SAFE_INT)
                    && cut.get("src").is_none_or(|src| {
                        rows(src).len() == 2 && rows(src).iter().all(Value::is_number)
                    })
                    && cut
                        .get("sourceIndex")
                        .is_none_or(|index| integer(index, 0, 49))
                    && cut
                        .get("duration")
                        .is_none_or(|duration| num(duration) > 0.0),
                invalid,
            )?;
            let mut cut = pick(cut, &CUT_FIELDS);
            cut["frames"] = json!([num(&cut["frames"][0]) as u64, num(&cut["frames"][1]) as u64]);
            if let Some(index) = cut.get("sourceIndex") {
                cut["sourceIndex"] = json!(num(index) as u64);
            }
            if let Some(crop) = cut.get("crop") {
                cut["crop"] = rectangle(crop)?;
            }
            cut["masks"] = masks(&cut["masks"])?;
            Ok(cut)
        })
        .collect::<Result<_>>()?;
    result["cuts"] = Value::Array(cuts);
    let proofs = rows(&value["proofs"])
        .iter()
        .map(|proof| {
            check(
                integer(&proof["frame"], 0, MAX_SAFE_INT) && is_hash(text(&proof["sha256"])),
                invalid,
            )?;
            Ok(json!({"frame":num(&proof["frame"]) as u64,"sha256":proof["sha256"]}))
        })
        .collect::<Result<_>>()?;
    result["proofs"] = Value::Array(proofs);
    if let Some(reuse) = value.get("reuse") {
        check(
            integer(&reuse["encoded"], 0, MAX_SAFE_INT)
                && integer(&reuse["reused"], 0, MAX_SAFE_INT)
                && integer(&reuse["total"], 1, MAX_SAFE_INT),
            invalid,
        )?;
        result["reuse"] = json!({"encoded":num(&reuse["encoded"]) as u64,
            "reused":num(&reuse["reused"]) as u64,"total":num(&reuse["total"]) as u64});
    }
    for (field, min, max) in [("pictures", 0, 500), ("sources", 1, 50)] {
        if let Some(refs) = value.get(field) {
            check(
                refs.as_array().is_some_and(|refs| {
                    (min..=max).contains(&refs.len()) && refs.iter().all(valid_ref)
                }),
                invalid,
            )?;
            result[field] = Value::Array(
                rows(refs)
                    .iter()
                    .map(|reference| pick(reference, &["path", "fingerprint"]))
                    .collect(),
            );
        } else if field == "pictures" {
            result[field] = json!([]);
        }
    }
    Ok(result)
}

pub(super) struct Settings {
    pub value: Value,
    pub pinned_pictures: IndexMap<String, Value>,
}

pub(super) fn by_segment(layouts: &Value) -> IndexMap<&str, &Value> {
    rows(layouts)
        .iter()
        .map(|entry| (text(&entry["segment"]), entry))
        .collect()
}

fn compare_protection(
    segment: &Value,
    source: &Value,
    old_range: &Value,
    patch: &Value,
    layout: &Value,
    audio: &Value,
    protected: &[(&Value, &Value, &Value)],
) -> Result<()> {
    let src = &segment["src"];
    let id = text(&segment["id"]);
    for &(range, reference, protection) in protected {
        if !same(source, reference) {
            continue;
        }
        let start = num(&src[0]).max(num(&range[0]));
        let end = num(&src[1]).min(num(&range[1]));
        if start >= end
            || (present(old_range) && start >= num(&old_range[0]) && end <= num(&old_range[1]))
        {
            continue;
        }
        for field in LAYOUT_FIELDS {
            let protected_value = &protection[field];
            if !present(protected_value)
                || protected_value == false
                || (field == "masks" && rows(protected_value).is_empty())
                || patch.get(field).is_some()
                || same(&layout[field], protected_value)
            {
                continue;
            }
            if if field == "mute" {
                audio == "mute"
            } else {
                present(&layout["picture"])
            } {
                continue;
            }
            return Err(error(
                400,
                format!(
                    "Segment {id} reuses previously protected footage. Specify {field} explicitly for this segment."
                ),
            ));
        }
    }
    Ok(())
}

pub(super) fn resolve(folder: &Path, request: &Value, timeline: &Value) -> Result<Settings> {
    let previous = request["inheritFrom"]
        .as_str()
        .map(|name| read_manifest(folder, name))
        .transpose()?;
    let prior = previous
        .as_ref()
        .map(|draft| &draft.value["settings"])
        .unwrap_or(&Value::Null);
    let prior_timeline = previous
        .as_ref()
        .map(|draft| &draft.timeline)
        .unwrap_or(&Value::Null);
    check(
        previous.is_none() || prior["timeline"] == timeline["timeline"],
        "Inherit from a render of the same timeline.",
    )?;
    check(
        previous.is_none() || same(&prior_timeline["sources"], &timeline["sources"]),
        "The visual-only source bindings changed.",
    )?;
    check(
        !present(&prior["brief"])
            || !present(&request["brief"])
            || request["brief"] == prior["brief"],
        "Keep the editing brief of the inherited draft.",
    )?;

    let mut patches = by_segment(&request["layouts"]);
    check(
        patches.len() == rows(&request["layouts"]).len(),
        "Use one layout per segment.",
    )?;
    let old_layouts = by_segment(&prior["layouts"]);
    let old_segments: IndexMap<_, _> = rows(&prior_timeline["segments"])
        .iter()
        .map(|segment| (text(&segment["id"]), segment))
        .collect();
    let mut old_pictures = IndexMap::new();
    if let Some(previous) = &previous {
        for (old, picture) in rows(&prior["layouts"])
            .iter()
            .filter(|layout| present(&layout["picture"]))
            .zip(rows(&previous.value["pictures"]))
        {
            old_pictures.insert(text(&old["segment"]), picture);
        }
    }

    let mut audio = request.get("audio").unwrap_or(&prior["audio"]).clone();
    if present(&timeline["sources"]) {
        check(
            !present(&request["audio"]) || request["audio"] == "mute",
            "Visual-only timelines must use muted audio.",
        )?;
        check(
            !present(&request["brief"]),
            "Visual-only timelines have no transcript brief.",
        )?;
        check(
            patches.values().all(|patch| patch["mute"] != false),
            "Visual-only timelines must use muted audio.",
        )?;
        audio = json!("mute");
    }
    check(
        audio != "alternate"
            || request.get("audio").is_some()
            || same(&prior_timeline["audio"], &timeline["audio"]),
        "Alternate audio changed. Specify audio explicitly for this revision.",
    )?;

    let protected = old_layouts
        .iter()
        .filter_map(|(&id, &layout)| {
            let old_segment = old_segments.get(id)?;
            let range = old_segment.get("src")?;
            Some((range, shot_source(prior_timeline, old_segment), layout))
        })
        .collect::<Vec<_>>();
    let mut layouts = Vec::new();
    let mut pinned_pictures = IndexMap::new();
    for segment in rows(&timeline["segments"]) {
        let id = text(&segment["id"]);
        let patch = patches.shift_remove(id).unwrap_or(&Value::Null);
        let old = old_layouts.get(id).copied().unwrap_or(&Value::Null);
        let old_segment = old_segments.get(id).copied().unwrap_or(&Value::Null);
        let src = &segment["src"];
        let prior_src = &old_segment["src"];
        let mut merged = if old.is_null() {
            json!({"segment":id})
        } else {
            old.clone()
        };
        if present(src)
            && present(old_segment)
            && !present(prior_src)
            && patch.get("mute").is_none()
        {
            merged["mute"] = json!(true);
        }
        for key in LAYOUT_FIELDS {
            match patch.get(key) {
                Some(Value::Null) => remove(&mut merged, key),
                Some(value) => merged[key] = value.clone(),
                None => {}
            }
        }
        if present(src) {
            let source = shot_source(timeline, segment);
            let changed_source =
                present(prior_src) && !same(source, shot_source(prior_timeline, old_segment));
            check(
                !changed_source || !present(&old["crop"]) || patch.get("crop").is_some(),
                format!("The source changed. Specify crop explicitly for segment {id}"),
            )?;
            let outside = present(prior_src)
                && (num(&src[0]) < num(&prior_src[0]) || num(&src[1]) > num(&prior_src[1]));
            check(
                rows(&old["masks"]).is_empty()
                    || (!changed_source && !outside)
                    || patch.get("masks").is_some(),
                format!(
                    "The source or masked range changed. Specify masks explicitly for segment {id}"
                ),
            )?;
            let old_range = if changed_source {
                &Value::Null
            } else {
                prior_src
            };
            compare_protection(
                segment, source, old_range, patch, &merged, &audio, &protected,
            )?;
        }
        if present(&merged["picture"]) && patch.get("picture").is_none() {
            let pinned = old_pictures
                .get(id)
                .copied()
                .filter(|pinned| assert_video_input(folder, pinned).is_ok())
                .ok_or_else(|| {
                    error(
                        400,
                        format!(
                            "Inherited picture changed. Specify picture explicitly for segment {id}"
                        ),
                    )
                })?;
            pinned_pictures.insert(id.to_owned(), pinned.clone());
        }
        if LAYOUT_FIELDS
            .into_iter()
            .any(|key| merged.get(key).is_some())
        {
            layouts.push(merged);
        }
    }
    if let Some((id, _)) = patches.first() {
        return Err(error(
            400,
            format!("Layout refers to an unknown segment: {id}"),
        ));
    }

    let value = compact(json!({
        "timeline":request["timeline"], "brief":request.get("brief").unwrap_or(&prior["brief"]),
        "revision":request["revision"], "name":request["name"],
        "width":request.get("width").unwrap_or(&prior["width"]), "height":request.get("height").unwrap_or(&prior["height"]),
        "fps":request.get("fps").unwrap_or(&prior["fps"]), "audio":audio, "layouts":layouts, "proofTimes":request["proofTimes"]
    }));
    Ok(Settings {
        value: settings(&value, false)?,
        pinned_pictures,
    })
}

pub(super) fn canvas(settings: &Value) -> [u64; 3] {
    [
        uint(&settings["width"]),
        uint(&settings["height"]),
        uint(&settings["fps"]),
    ]
}

pub(super) fn cut_end(seconds: &mut f64, segment: &Value, fps: u64) -> u64 {
    *seconds += span(segment);
    (*seconds * fps as f64).round() as u64
}
