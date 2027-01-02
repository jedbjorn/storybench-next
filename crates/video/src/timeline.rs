use super::*;
use crate::input::{page, single, valid_ref};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use storybench_core::{directory, file_name, locked, now, read_json, uuid, write_text};

pub const MAX_REVISION: u64 = 16 * 1024 * 1024;
const BINDINGS: [&str; 4] = ["source", "sources", "audio", "transcript"];
const FIELDS: [&str; 8] = [
    "id",
    "src",
    "duration",
    "sourceIndex",
    "section",
    "visual",
    "headline",
    "detail",
];
const KEYS: [&str; 9] = [
    "format",
    "timeline",
    "revision",
    "createdAt",
    "source",
    "sources",
    "audio",
    "transcript",
    "segments",
];

pub fn valid_name(name: &str) -> bool {
    (1..=63).contains(&name.len())
        && name.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || (i > 0 && matches!(b, b'-' | b'_'))
        })
}

fn check_name(name: &str) -> Result<()> {
    check(valid_name(name), "Invalid video timeline name")?;
    file_name(name)?;
    Ok(())
}

pub fn valid_time(value: &Value) -> bool {
    value.as_f64().is_some_and(|t| (0.0..=86400.0).contains(&t))
}

pub fn check_timing(row: &Value) -> Result<()> {
    let src = row.get("src");
    let duration = row.get("duration");
    check(
        src.is_some() != duration.is_some(),
        "Provide either a source range or an insert duration.",
    )?;
    if let Some(src) = src {
        check(
            rows(src).len() == 2 && rows(src).iter().all(valid_time),
            "Use a video range of two times in seconds.",
        )?;
        check(num(&src[1]) > num(&src[0]), "End must be after start")?;
    }
    if let Some(d) = duration {
        check(
            valid_time(d) && num(d) > 0.,
            "Use a positive insert duration.",
        )?;
    }
    Ok(())
}

pub fn span(row: &Value) -> f64 {
    row["duration"]
        .as_f64()
        .unwrap_or_else(|| num(&row["src"][1]) - num(&row["src"][0]))
}

pub fn sources(version: &Value) -> &[Value] {
    version["sources"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(&version["source"]))
}

pub fn source_paths(version: &Value) -> Value {
    if !present(&version["sources"]) {
        return Value::Null;
    }
    json!(
        sources(version)
            .iter()
            .map(|s| &s["path"])
            .collect::<Vec<_>>()
    )
}

pub fn shot_source<'a>(version: &'a Value, row: &Value) -> &'a Value {
    if version["sources"].is_array() {
        &version["sources"][uint(&row["sourceIndex"]) as usize]
    } else {
        &version["source"]
    }
}

// Keep the original field order. Existing render manifests hash the compact
// serialization of a normalized timeline record.
fn record(mut version: Value) -> Result<Value> {
    normalize_numbers(&mut version);
    let invalid = "Invalid video timeline revision";
    check(
        allowed(&version, &KEYS)
            && version["format"] == 1
            && valid_name(text(&version["timeline"]))
            && uint(&version["revision"]) > 0
            && chrono::DateTime::parse_from_rfc3339(text(&version["createdAt"])).is_ok()
            && text(&version["createdAt"]).ends_with('Z')
            && valid_ref(&version["source"])
            && ["audio", "transcript"]
                .iter()
                .all(|&k| version.get(k).is_none_or(valid_ref)),
        invalid,
    )?;
    let multi = version.get("sources").is_some();
    let count = rows(&version["sources"]).len();
    if multi {
        check(
            (1..=50).contains(&count) && sources(&version).iter().all(valid_ref),
            invalid,
        )?;
        check(
            !present(&version["audio"])
                && !present(&version["transcript"])
                && version["source"] == version["sources"][0],
            "Visual-only timelines bind the first source and have no audio or transcript.",
        )?;
    }
    for key in ["source", "audio", "transcript"] {
        if present(&version[key]) {
            version[key] = pick(&version[key], &["path", "fingerprint"]);
        }
    }
    if let Some(bound) = version.get_mut("sources").and_then(Value::as_array_mut) {
        for input in bound {
            *input = pick(input, &["path", "fingerprint"]);
        }
    }
    let segments = version["segments"]
        .as_array_mut()
        .ok_or_else(|| error(400, invalid))?;
    check(
        (1..=2000).contains(&segments.len()),
        "Use 1 to 2000 segments.",
    )?;
    let mut ids = HashSet::new();
    for row in segments {
        check(allowed(row, &FIELDS), "Invalid segment field.")?;
        check_timing(row)?;
        let id = text(&row["id"]);
        check(
            (1..=100).contains(&id.len())
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "Invalid segment ID",
        )?;
        check(ids.insert(id.to_owned()), "Duplicate segment ID")?;
        check(
            if multi && present(&row["src"]) {
                row["sourceIndex"]
                    .as_u64()
                    .is_some_and(|i| i < count as u64)
            } else {
                row.get("sourceIndex").is_none()
            },
            "Use a valid source index on each visual-only video segment.",
        )?;
        for (k, max) in [
            ("section", 200),
            ("visual", 400),
            ("headline", 500),
            ("detail", 1500),
        ] {
            if let Some(v) = row.get(k) {
                check(
                    v.as_str().is_some_and(|s| s.encode_utf16().count() <= max),
                    format!("Invalid segment {k}."),
                )?;
            }
        }
        *row = pick(row, &FIELDS);
    }
    Ok(pick(&version, &KEYS))
}

fn timeline_dir(folder: &Path, name: &str, create: bool) -> Result<PathBuf> {
    check_name(name)?;
    let missing = || error(404, "Video timeline not found");
    let base = video_metadata(folder, "timelines", create)?.ok_or_else(missing)?;
    if create {
        return directory(&base, name);
    }
    let path = base.join(name);
    let meta = path.symlink_metadata().map_err(|_| missing())?;
    check(meta.is_dir(), "Invalid video timeline directory")?;
    Ok(path)
}

fn head(dir: &Path) -> Result<u64> {
    let mut revision = 0;
    for entry in fs::read_dir(dir)? {
        let name = entry?.file_name();
        if let Some(v) = name
            .to_str()
            .and_then(|s| s.strip_suffix(".json"))
            .filter(|s| {
                s.len() <= 15 && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit())
            })
            .and_then(|s| s.parse::<u64>().ok())
        {
            revision = revision.max(v);
        }
    }
    Ok(revision)
}

fn read_revision(dir: &Path, name: &str, revision: u64) -> Result<Value> {
    let path = dir.join(format!("{revision}.json"));
    let meta = path
        .symlink_metadata()
        .map_err(|_| error(404, "Video timeline revision not found"))?;
    check(
        meta.is_file() && single(&path, &meta)? && meta.len() <= MAX_REVISION,
        "Invalid video timeline revision",
    )?;
    let saved = record(read_json(&path)?)?;
    check(
        saved["timeline"] == name && saved["revision"] == revision,
        "Invalid video timeline revision",
    )?;
    Ok(saved)
}

pub fn load_video_timeline(folder: &Path, name: &str, revision: Option<u64>) -> Result<Value> {
    check(revision != Some(0), "Invalid video timeline revision")?;
    let dir = timeline_dir(folder, name, false)?;
    let revision = match revision {
        Some(n) => n,
        None => head(&dir)?,
    };
    if revision == 0 {
        return Err(error(404, "Video timeline not found"));
    }
    read_revision(&dir, name, revision)
}

fn save_revision(dir: &Path, next: Value) -> Result<Value> {
    let target = dir.join(format!("{}.json", next["revision"]));
    conflict(
        target.symlink_metadata().is_err(),
        "Video timeline revision already exists",
    )?;
    let saved = record(next)?;
    let data = serde_json::to_string_pretty(&saved)? + "\n";
    check(
        data.len() as u64 <= MAX_REVISION,
        "Video timeline revision exceeds the storage limit.",
    )?;
    write_text(&target, &data)?;
    Ok(saved)
}

fn bindings(folder: &Path, options: &Value, previous: &Value) -> Result<Value> {
    if present(&options["sources"]) || present(&previous["sources"]) {
        check(
            ["source", "audio", "transcript"]
                .iter()
                .all(|&k| options.get(k).is_none()),
            "Visual-only timelines have immutable source bindings and no audio or transcript.",
        )?;
        let values = if present(&previous["sources"]) {
            previous["sources"].clone()
        } else {
            check(
                (1..=50).contains(&rows(&options["sources"]).len()),
                "Use 1 to 50 sources.",
            )?;
            Value::Array(
                rows(&options["sources"])
                    .iter()
                    .map(|path| capture_video_input(folder, text(path), "source"))
                    .collect::<Result<Vec<_>>>()?,
            )
        };
        for source in rows(&values) {
            assert_video_input(folder, source)?;
        }
        return Ok(json!({"source":values[0],"sources":values}));
    }
    let mut result = json!({});
    for key in ["source", "audio", "transcript"] {
        let input = match options.get(key) {
            Some(Value::Null) => continue,
            Some(path) => capture_video_input(
                folder,
                text(path),
                if key == "transcript" { "json" } else { key },
            )?,
            None => previous[key].clone(),
        };
        if present(&input) {
            assert_video_input(folder, &input)?;
            result[key] = input;
        }
    }
    Ok(result)
}

pub fn create_video_timeline(folder: &Path, name: &str, options: &Value) -> Result<Value> {
    check(
        allowed(
            options,
            &[
                "source",
                "sources",
                "audio",
                "transcript",
                "plan",
                "segments",
            ],
        ),
        "Invalid video timeline options.",
    )?;
    check(
        present(&options["source"]) != present(&options["sources"]),
        "Provide one source or a visual-only sources list.",
    )?;
    check(
        present(&options["segments"]) != present(&options["plan"]),
        "Provide inline segments or a project-relative plan JSON path.",
    )?;
    let dir = timeline_dir(folder, name, true)?;
    locked(&dir.join("lock.db"), || {
        conflict(head(&dir)? == 0, "Video timeline already exists")?;
        let mut next = json!({"format":1,"timeline":name,"revision":1,"createdAt":now()});
        extend(&mut next, bindings(folder, options, &Value::Null)?);
        let mut plan = if let Some(path) = options["plan"].as_str() {
            read_video_json(
                folder,
                &capture_video_input(folder, path, "json")?,
                MAX_REVISION,
            )?
        } else {
            options["segments"].clone()
        };
        for row in plan
            .as_array_mut()
            .ok_or_else(|| error(400, "Expected a plan JSON array."))?
        {
            check(row.is_object(), "Invalid video segment.")?;
            if row.get("id").is_none() {
                row["id"] = json!(uuid());
            }
        }
        next["segments"] = plan;
        save_revision(&dir, next)
    })
}

fn index_of(segments: &[Value], id: &Value) -> Result<usize> {
    segments
        .iter()
        .position(|row| row["id"] == *id)
        .ok_or_else(|| error(404, format!("Segment ID not found: {}", text(id))))
}

fn insert(segments: &mut Vec<Value>, row: Value, after: Option<&Value>) -> Result<()> {
    let index = match after {
        None => segments.len(),
        Some(Value::Null) => 0,
        Some(id) => index_of(segments, id)? + 1,
    };
    segments.insert(index, row);
    Ok(())
}

pub fn apply_edits(folder: &Path, previous: &Value, input: &Value) -> Result<Value> {
    check(
        allowed(
            input,
            &["baseRevision", "edits", "source", "audio", "transcript"],
        ),
        "Invalid video timeline edit.",
    )?;
    conflict(
        input["baseRevision"] == previous["revision"],
        "Unexpected timeline revision.",
    )?;
    let mut next = bindings(folder, input, previous)?;
    let mut segments = rows(&previous["segments"]).to_vec();
    let edits = rows(&input["edits"]);
    check(edits.len() <= 300, "Use at most 300 edits.")?;
    for edit in edits {
        let op = text(&edit["op"]);
        if op == "insert" {
            let mut row = edit["segment"].clone();
            check(allowed(&row, &FIELDS[1..]), "Invalid segment field.")?;
            row["id"] = json!(uuid());
            insert(&mut segments, row, edit.get("after"))?;
            continue;
        }
        let i = index_of(&segments, &edit["id"])?;
        match op {
            "update" => {
                let row = &mut segments[i];
                let patch = &edit["patch"];
                check(allowed(patch, &FIELDS[1..]), "Invalid segment field.")?;
                check(
                    !present(&patch["src"]) || !present(&patch["duration"]),
                    "Choose one timing type.",
                )?;
                if present(&patch["src"]) {
                    remove(row, "duration");
                }
                if present(&patch["duration"]) {
                    remove(row, "src");
                    remove(row, "sourceIndex");
                }
                for (field, v) in patch.as_object().unwrap() {
                    if v.is_null() {
                        check(
                            !matches!(field.as_str(), "src" | "duration" | "sourceIndex"),
                            "Invalid timing field.",
                        )?;
                        remove(row, field);
                    } else {
                        row[field] = v.clone();
                    }
                }
            }
            "move" if edit["after"] == edit["id"] => continue,
            "move" => {
                let row = segments.remove(i);
                insert(&mut segments, row, edit.get("after"))?;
            }
            "remove" => {
                segments.remove(i);
            }
            _ => return Err(error(400, "Invalid video timeline edit.")),
        }
    }
    extend(
        &mut next,
        json!({"format":1,"timeline":previous["timeline"],"revision":uint(&previous["revision"])+1,
        "createdAt":now(),"segments":segments}),
    );
    let next = record(next)?;
    if BINDINGS.iter().all(|&key| next[key] == previous[key])
        && next["segments"] == previous["segments"]
    {
        return Ok(previous.clone());
    }
    Ok(next)
}

pub fn edit_video_timeline(folder: &Path, name: &str, input: &Value) -> Result<Value> {
    let dir = timeline_dir(folder, name, false)?;
    locked(&dir.join("lock.db"), || {
        let current = head(&dir)?;
        if current == 0 {
            return Err(error(404, "Video timeline not found"));
        }
        conflict(
            input["baseRevision"] == current,
            format!("Video timeline changed. Read revision {current} before editing."),
        )?;
        let previous = read_revision(&dir, name, current)?;
        let next = apply_edits(folder, &previous, input)?;
        if next["revision"] == current {
            return Ok(previous);
        }
        save_revision(&dir, next)
    })
}

fn by_id(version: &Value) -> IndexMap<&str, &Value> {
    rows(&version["segments"])
        .iter()
        .map(|row| (text(&row["id"]), row))
        .collect()
}

fn cut_key(version: &Value, row: &Value) -> String {
    json!([shot_source(version, row), row["src"]]).to_string()
}

pub fn video_timeline_diff(before: &Value, after: &Value) -> Value {
    let old = by_id(before);
    let new = by_id(after);
    let mut changes = IndexMap::<&str, Value>::new();
    let inputs = BINDINGS
        .into_iter()
        .filter(|&key| before[key] != after[key])
        .collect::<Vec<_>>();
    let previous_cuts = old
        .values()
        .filter(|row| present(&row["src"]))
        .map(|row| cut_key(before, row))
        .collect::<HashSet<_>>();
    let (mut added, mut removed, mut updated, mut moved, mut reused) = (0, 0, 0, 0, 0);
    for (&id, &row) in &new {
        if present(&row["src"]) && previous_cuts.contains(&cut_key(after, row)) {
            reused += 1;
        }
        let Some(prior) = old.get(id) else {
            added += 1;
            let mut item = pick(row, &["id", "src", "sourceIndex", "duration"]);
            item["added"] = json!(true);
            changes.insert(id, item);
            continue;
        };
        let fields = FIELDS[1..]
            .iter()
            .copied()
            .filter(|&k| prior[k] != row[k])
            .collect::<Vec<_>>();
        if fields.is_empty() {
            continue;
        }
        updated += 1;
        let mut item = json!({"id":id,"fields":fields});
        if fields.iter().any(|&k| k == "src" || k == "duration") {
            item["from"] = prior.get("src").unwrap_or(&prior["duration"]).clone();
            item["to"] = row.get("src").unwrap_or(&row["duration"]).clone();
        }
        if fields.contains(&"sourceIndex") {
            item["sourceIndex"] = row["sourceIndex"].clone();
            item["fromSourceIndex"] = prior["sourceIndex"].clone();
        }
        changes.insert(id, compact(item));
    }
    for (&id, &row) in &old {
        if new.contains_key(id) {
            continue;
        }
        removed += 1;
        let mut item = pick(row, &["id", "src", "sourceIndex", "duration"]);
        item["removed"] = json!(true);
        changes.insert(id, item);
    }
    let positions = new
        .keys()
        .copied()
        .filter(|id| old.contains_key(id))
        .enumerate()
        .map(|(i, id)| (id, i))
        .collect::<HashMap<_, _>>();
    for (from, id) in old
        .keys()
        .copied()
        .filter(|id| new.contains_key(id))
        .enumerate()
    {
        let to = positions[id];
        if from != to {
            moved += 1;
            changes.entry(id).or_insert_with(|| json!({"id":id}))["moved"] =
                json!({"from":from,"to":to});
        }
    }
    json!({"fromRevision":before["revision"],"revision":after["revision"],
        "counts":{"added":added,"removed":removed,"updated":updated,"moved":moved,"reusedSourceRanges":reused},
        "inputs":inputs,"changes":changes.into_values().collect::<Vec<_>>()})
}

pub fn summary(version: &Value) -> Value {
    let segments = rows(&version["segments"]);
    compact(
        json!({"timeline":version["timeline"],"revision":version["revision"],"createdAt":version["createdAt"],
        "source":version["source"]["path"],"sources":source_paths(version),"audio":version["audio"]["path"],
        "transcript":version["transcript"]["path"],"duration":round_time(segments.iter().map(span).sum()),
        "pictureInserts":segments.iter().filter(|s|!present(&s["src"])).count(),"segmentCount":segments.len()}),
    )
}

pub fn read_optional(folder: &Path, args: &Value) -> Result<Value> {
    let Some(name) = args["timeline"].as_str() else {
        check(
            args.get("revision").is_none(),
            "Choose a timeline for the revision.",
        )?;
        return Ok(Value::Null);
    };
    load_video_timeline(folder, name, args["revision"].as_u64())
}

pub fn tool(folder: &Path, args: &Value) -> Result<Value> {
    let name = text(&args["timeline"]);
    let mut compare = args["compareRevision"].as_u64();
    let version = if let Some(change) = args.get("change") {
        check(
            !present(&args["revision"]) && compare.is_none(),
            "Use baseRevision inside change for timeline edits.",
        )?;
        let mut data = change.clone();
        remove(&mut data, "op");
        match text(&change["op"]) {
            "create" => create_video_timeline(folder, name, &data)?,
            "edit" => {
                compare = data["baseRevision"].as_u64();
                edit_video_timeline(folder, name, &data)?
            }
            _ => return Err(error(400, "Invalid video timeline change.")),
        }
    } else {
        load_video_timeline(folder, name, args["revision"].as_u64())?
    };
    let mut result = summary(&version);
    let items = if let Some(revision) = compare {
        let before = if version["revision"] == revision {
            version.clone()
        } else {
            load_video_timeline(folder, name, Some(revision))?
        };
        let mut diff = video_timeline_diff(&before, &version);
        let items = diff["changes"].take();
        remove(&mut diff, "changes");
        extend(&mut result, diff);
        items
    } else {
        version["segments"].clone()
    };
    let selected = rows(&items)
        .iter()
        .filter(|row| {
            !present(&args["segmentIds"]) || rows(&args["segmentIds"]).contains(&row["id"])
        })
        .collect::<Vec<_>>();
    extend(&mut result, page(&selected, args));
    Ok(result)
}
