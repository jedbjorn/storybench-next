use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::Path,
    sync::LazyLock,
};

use regex::Regex;
use serde_json::{Value, json};
use storybench_core::{
    Result, checked_path, directory, error, fingerprint_path, locked, now, sha256, uuid,
    write_json, write_text,
};
use storybench_store::Store;

use crate::render::json_hash;
use crate::timeline::{sources as timeline_sources, valid_name as valid_timeline_name, valid_time};
use crate::{
    allowed, assert_video_input, capture_video_input, check, conflict, extend, has_authored_beats,
    input::{metadata_dir, open_video_input, valid_ref, video_format},
    load_video_timeline, pick, read_brief_for_timeline, remove, rows, story_for, text, uint,
    video_metadata,
};

use super::{
    browser_arcs,
    choice::{chosen_indexes, combine_options},
    equal, render_arc, string_len,
};

const MAX_MARKDOWN: u64 = 18_000;
const MAX_INDEX: u64 = 4 * 1024 * 1024;
const MAX_ROUND: u64 = 512 * 1024;
const MAX_VERSION: u64 = 64 * 1024 * 1024;
const MAX_ROUNDS: usize = 2000;
const MAX_INTEGER: u64 = 9_007_199_254_740_991;
const FILES: [&str; 3] = ["A.md", "B.md", "C.md"];
const EVIDENCE: &[&str] = &["inputs", "draft", "render"];

static RENDER_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$").unwrap());

fn identifier(value: &Value) -> bool {
    let v = text(value);
    v.len() == 36
        && uuid::Uuid::try_parse(v).is_ok_and(|id| {
            id.is_nil()
                || id.is_max()
                || (matches!(id.get_version_num(), 1..=8)
                    && id.get_variant() == uuid::Variant::RFC4122)
        })
}

fn integer(value: &Value, min: u64, max: u64) -> bool {
    value.as_u64().is_some_and(|n| (min..=max).contains(&n))
}

fn one_of(value: &Value, choices: &[&str]) -> bool {
    value.as_str().is_some_and(|s| choices.contains(&s))
}

fn optional(value: &Value, key: &str, valid: impl FnOnce(&Value) -> bool) -> bool {
    value.get(key).is_none_or(valid)
}

fn project_key(value: &str) -> bool {
    (1..=128).contains(&string_len(value))
}

fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn stamp(value: &Value) -> bool {
    let v = text(value);
    v.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(v).is_ok()
}

fn line(value: &Value, min: usize, max: usize) -> bool {
    value.as_str().is_some_and(|v| {
        let v = v.trim();
        (min..=max).contains(&string_len(v))
            && !v.chars().any(|c| matches!(c, '\0'..='\x1f' | '\x7f'))
    })
}

fn valid_render(value: &Value) -> bool {
    allowed(
        value,
        &["manifest", "timeline", "revision", "timelineFingerprint"],
    ) && valid_ref(&value["manifest"])
        && valid_timeline_name(text(&value["timeline"]))
        && integer(&value["revision"], 1, MAX_INTEGER)
        && hex(text(&value["timelineFingerprint"]), 64)
}

fn valid_summary(value: &Value) -> bool {
    allowed(
        value,
        &["id", "name", "model", "createdAt", "count", "parent"],
    ) && identifier(&value["id"])
        && line(&value["name"], 1, 120)
        && line(&value["model"], 0, 200)
        && stamp(&value["createdAt"])
        && integer(&value["count"], 1, 3)
        && optional(value, "parent", identifier)
}

fn format(value: &Value) -> bool {
    one_of(value, &["long", "short"])
}

fn story_mode(value: &Value) -> bool {
    one_of(value, &["keep", "replace"])
}

fn valid_indexes(value: &Value) -> bool {
    let items = rows(value);
    (2..=3).contains(&items.len()) && items.iter().all(|row| integer(row, 0, 2))
}

fn ordered_indexes(value: &Value) -> bool {
    rows(value)
        .windows(2)
        .all(|pair| uint(&pair[0]) < uint(&pair[1]))
}

fn valid_history(value: &Value, root: bool) -> bool {
    let mut keys = vec![
        "format",
        "projectId",
        "revision",
        "rounds",
        "chosen",
        "dismissed",
        "storyMode",
        "versions",
    ];
    if root {
        keys.push("short");
    }
    let entries = rows(&value["rounds"]);
    let mut ids = HashSet::new();
    let chosen = &value["chosen"];
    allowed(value, &keys)
        && value["format"] == 1
        && project_key(text(&value["projectId"]))
        && integer(&value["revision"], 0, MAX_INTEGER)
        && value["rounds"].is_array()
        && entries.len() <= MAX_ROUNDS
        && entries
            .iter()
            .all(|row| valid_summary(row) && ids.insert(text(&row["id"])))
        && value["dismissed"].is_boolean()
        && value.get("chosen").is_some()
        && (chosen.is_null()
            || (value["dismissed"] == false
                && allowed(chosen, &["round", "index", "indexes"])
                && identifier(&chosen["round"])
                && integer(&chosen["index"], 0, 2)
                && optional(chosen, "indexes", |items| {
                    valid_indexes(items) && ordered_indexes(items) && items[0] == chosen["index"]
                })
                && entries.iter().any(|row| {
                    row["id"] == chosen["round"]
                        && chosen_indexes(chosen)
                            .iter()
                            .all(|&index| index < uint(&row["count"]) as usize)
                })))
        && optional(value, "storyMode", story_mode)
        && optional(value, "versions", |versions| {
            versions.is_array()
                && rows(versions).iter().all(|version| {
                    allowed(version, &["id", "createdAt", "first", "count"])
                        && hex(text(&version["id"]), 64)
                        && stamp(&version["createdAt"])
                        && version["first"]
                            .as_str()
                            .is_some_and(|s| string_len(s) <= 300)
                        && integer(&version["count"], 1, MAX_INTEGER)
                })
        })
        && optional(value, "short", |history| valid_history(history, false))
}

fn validate_inputs(value: &Value) -> Result<()> {
    if value["kind"] == "slides" {
        return check(
            allowed(value, &["kind", "sources"]) && value["sources"] == json!([]),
            "Invalid deck proposal evidence.",
        );
    }
    let sources = rows(&value["sources"]);
    check(
        allowed(
            value,
            &[
                "sources",
                "samples",
                "transcript",
                "brief",
                "briefRevision",
                "from",
            ],
        ) && value["sources"].is_array()
            && sources.len() <= 50
            && sources.iter().all(valid_ref)
            && optional(value, "transcript", valid_ref)
            && optional(value, "from", |v| RENDER_NAME.is_match(text(v)))
            && optional(value, "brief", |v| valid_timeline_name(text(v)))
            && optional(value, "briefRevision", |v| integer(v, 1, MAX_INTEGER)),
        "Invalid video proposal evidence.",
    )?;
    check(
        optional(value, "samples", |samples| {
            let samples = rows(samples);
            (1..=48).contains(&samples.len())
                && samples.iter().all(|sample| {
                    allowed(sample, &["id", "sourceIndex", "time"])
                        && text(&sample["id"])
                            .strip_prefix("v-")
                            .is_some_and(|id| hex(id, 20))
                        && integer(&sample["sourceIndex"], 0, 49)
                        && valid_time(&sample["time"])
                })
        }),
        "Invalid visual sample.",
    )?;
    check(
        rows(&value["samples"])
            .iter()
            .all(|sample| uint(&sample["sourceIndex"]) < sources.len() as u64),
        "Unknown visual source.",
    )?;
    check(
        !sources.is_empty() || value.get("transcript").is_some(),
        "Choose source footage or a transcript.",
    )?;
    let mut paths = HashSet::new();
    check(
        sources.iter().all(|r| paths.insert(text(&r["path"]))),
        "Choose distinct sources.",
    )?;
    let brief = value.get("brief").is_some();
    let revision = value.get("briefRevision").is_some();
    check(
        brief == revision && (!brief || value.get("transcript").is_some()),
        "Bind the brief and its revision to the transcript.",
    )
}

fn validate_proposal(value: &Value) -> Result<()> {
    check(
        allowed(
            value,
            &[
                "baseRevision",
                "storyFormat",
                "documents",
                "model",
                "name",
                "inputs",
                "draft",
                "render",
                "parent",
            ],
        ) && integer(&value["baseRevision"], 0, MAX_INTEGER)
            && optional(value, "storyFormat", format)
            && optional(value, "parent", identifier)
            && optional(value, "draft", valid_ref)
            && optional(value, "render", valid_render)
            && (1..=3).contains(&rows(&value["documents"]).len())
            && rows(&value["documents"]).iter().all(Value::is_string)
            && line(&value["name"], 1, 120)
            && line(&value["model"], 0, 200),
        "Invalid story proposal request.",
    )?;
    validate_inputs(&value["inputs"])?;
    let from = value["inputs"]["from"].as_str();
    let draft = value.get("draft");
    let render = value.get("render");
    check(
        match from {
            Some(name) => {
                value["draft"]["path"] == draft_path(name)
                    && value["render"]["manifest"]["path"] == manifest_path(name)
            }
            None => draft.is_none() && render.is_none(),
        },
        "Supply the pinned draft and render metadata for a prior draft.",
    )
}

fn validate_decision(value: &Value) -> Result<()> {
    check(
        identifier(&value["round"])
            && integer(&value["revision"], 0, MAX_INTEGER)
            && optional(value, "storyFormat", format)
            && optional(value, "projectRevision", |v| integer(v, 0, MAX_INTEGER)),
        "Invalid story option request.",
    )?;
    if value["action"] == "restore" {
        return check(
            allowed(
                value,
                &[
                    "action",
                    "storyFormat",
                    "revision",
                    "projectRevision",
                    "round",
                    "version",
                ],
            ) && value.get("projectRevision").is_some()
                && hex(text(&value["version"]), 64),
            "Invalid Story version request.",
        );
    }
    check(
        allowed(
            value,
            &[
                "action",
                "storyFormat",
                "revision",
                "round",
                "index",
                "indexes",
                "projectRevision",
                "story",
            ],
        ) && one_of(&value["action"], &["choose", "dismiss"])
            && optional(value, "index", |v| integer(v, 0, 2))
            && optional(value, "indexes", valid_indexes)
            && optional(value, "story", story_mode),
        "Invalid story option request.",
    )?;
    check(
        ordered_indexes(&value["indexes"]),
        "Choose distinct options in order.",
    )?;
    let multiple = value.get("indexes").is_some();
    check(
        value["action"] == "dismiss" || multiple != value.get("index").is_some(),
        "Choose a story option.",
    )?;
    check(
        !multiple || value["story"] != "keep",
        "Choose one option to keep your beats.",
    )
}

fn draft_path(name: &str) -> String {
    format!("Drafts/Video/{name}.mp4")
}

fn manifest_path(name: &str) -> String {
    format!("Work/Video/Renders/{name}/render.json")
}

fn markdown_path(round: &str, index: usize) -> String {
    format!("Arcs/{round}/{}", FILES[index])
}

fn read_file(folder: &Path, relative: &str, limit: u64) -> Result<Option<Vec<u8>>> {
    let path = checked_path(folder, relative)?;
    let stat = match fs::symlink_metadata(&path) {
        Ok(stat) => stat,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    check(
        stat.is_file() && stat.len() <= limit,
        "Invalid proposal file.",
    )?;
    let stamp = fingerprint_path(&path)?;
    check(
        stamp.rsplit('/').next() == Some("1"),
        "Invalid proposal file.",
    )?;
    let reference = json!({"path": relative, "fingerprint": stamp});
    let mut file = open_video_input(folder, &reference)?;
    let size = file.metadata()?.len();
    check(size <= limit, "Invalid proposal file.")?;
    let mut data = vec![0; size as usize];
    file.read_exact(&mut data).map_err(|e| {
        if e.kind() == ErrorKind::UnexpectedEof {
            error(400, "Proposal file changed while reading.")
        } else {
            e.into()
        }
    })?;
    assert_video_input(folder, &reference)?;
    Ok(Some(data))
}

fn empty_index(project_id: &str) -> Value {
    json!({"format": 1, "projectId": project_id, "revision": 0, "rounds": [], "chosen": null, "dismissed": false})
}

fn load_index(dir: Option<&Path>, project_id: &str) -> Result<Value> {
    let Some(dir) = dir else {
        return Ok(empty_index(project_id));
    };
    let Some(bytes) = read_file(dir, "index.json", MAX_INDEX)? else {
        return Ok(empty_index(project_id));
    };
    let value = serde_json::from_slice::<Value>(&bytes)?;
    check(valid_history(&value, true), "Invalid proposal history.")?;
    conflict(
        value["projectId"] == project_id
            && optional(&value, "short", |h| h["projectId"] == project_id),
        "Proposal history belongs to a different production.",
    )?;
    Ok(value)
}

fn short_history(root: &Value) -> Value {
    root.get("short")
        .cloned()
        .unwrap_or_else(|| empty_index(text(&root["projectId"])))
}

fn replace_history(root: &Value, format: Option<&str>, saved: &Value) -> Value {
    if format == Some("short") {
        let mut updated = root.clone();
        updated["short"] = saved.clone();
        updated
    } else {
        saved.clone()
    }
}

fn public_index(history: &Value) -> Value {
    pick(
        history,
        &[
            "revision",
            "rounds",
            "chosen",
            "dismissed",
            "storyMode",
            "versions",
        ],
    )
}

pub fn arc_index(folder: &Path, project_id: &str, format: Option<&str>) -> Result<Value> {
    check(project_key(project_id), "Invalid production ID.")?;
    let dir = video_metadata(folder, "arcs", false)?;
    let root = load_index(dir.as_deref(), project_id)?;
    if format == Some("short") {
        Ok(public_index(&short_history(&root)))
    } else {
        Ok(public_index(&root))
    }
}

fn round_summary<'a>(history: &'a Value, round: Option<&str>) -> Result<Option<&'a Value>> {
    let entries = rows(&history["rounds"]);
    let Some(id) = round else {
        return Ok(entries.first());
    };
    check(identifier(&json!(id)), "Invalid proposal round ID.")?;
    entries
        .iter()
        .find(|row| row["id"] == id)
        .map(Some)
        .ok_or_else(|| error(404, "Proposal round not found."))
}

pub fn capture_arc_draft(folder: &Path, name: &str) -> Result<Value> {
    check(RENDER_NAME.is_match(name), "Invalid draft name.")?;
    Ok(json!({
        "draft": capture_video_input(folder, &draft_path(name), "source")?,
        "manifest": capture_video_input(folder, &manifest_path(name), "json")?
    }))
}

fn stale_inputs(folder: &Path, record: &Value) -> Option<String> {
    let refs = &record["inputs"];
    let render = record.get("render").filter(|v| !v.is_null());
    for (label, reference) in rows(&refs["sources"])
        .iter()
        .map(|r| ("Source footage", Some(r)))
        .chain([
            ("Transcript", refs.get("transcript")),
            ("Draft", record.get("draft")),
            (
                "Draft render manifest",
                render.and_then(|r| r.get("manifest")),
            ),
        ])
    {
        if reference.is_some_and(|r| !r.is_null() && assert_video_input(folder, r).is_err()) {
            return Some(format!(
                "{label} changed or is unavailable. Reopen the current inputs and create a new round."
            ));
        }
    }
    if refs["from"].is_string() && render.is_none() {
        return Some("The prior draft metadata was not pinned. Create a new round.".into());
    }
    if let Some(render) = render {
        let result = load_video_timeline(
            folder,
            text(&render["timeline"]),
            render["revision"].as_u64(),
        );
        let valid = result.is_ok_and(|version| {
            json_hash(&version) == render["timelineFingerprint"]
                && equal(&json!(timeline_sources(&version)), &refs["sources"])
                && equal(&version["transcript"], &refs["transcript"])
        });
        if !valid {
            return Some("The prior draft timeline changed or is unavailable. Reopen the current inputs and create a new round.".into());
        }
    }
    if let Some(name) = refs["brief"].as_str() {
        let brief =
            read_brief_for_timeline(folder, name, &json!({"transcript": refs["transcript"]}));
        let Ok(brief) = brief else {
            return Some("The transcript brief is unavailable. Open the current brief and create a new round.".into());
        };
        if brief["stale"] == true || brief["briefRevision"] != refs["briefRevision"] {
            return Some(
                "The transcript brief has changed. Open the current brief and create a new round."
                    .into(),
            );
        }
    }
    None
}

pub fn assert_arc_inputs(folder: &Path, record: &Value) -> Result<()> {
    match stale_inputs(folder, record) {
        Some(reason) => Err(error(409, reason)),
        None => Ok(()),
    }
}

fn read_record(dir: &Path, project_id: &str, row: &Value) -> Result<Value> {
    let relative = format!("{}.json", text(&row["id"]));
    let bytes = read_file(dir, &relative, MAX_ROUND)?
        .ok_or_else(|| error(400, "Proposal round metadata is missing."))?;
    let record = serde_json::from_slice::<Value>(&bytes)?;
    validate_inputs(&record["inputs"])?;
    let hashes = rows(&record["hashes"]);
    let from = record["inputs"]["from"].as_str();
    check(
        allowed(
            &record,
            &[
                "format",
                "projectId",
                "summary",
                "inputs",
                "draft",
                "render",
                "hashes",
            ],
        ) && record["format"] == 1
            && record["projectId"] == project_id
            && equal(&record["summary"], row)
            && hashes.len() == uint(&row["count"]) as usize
            && hashes.iter().all(|h| hex(text(h), 64))
            && optional(&record, "draft", valid_ref)
            && optional(&record, "render", valid_render)
            && record["draft"]["path"].as_str().map(str::to_owned) == from.map(draft_path)
            && optional(&record, "render", |r| {
                from.is_some_and(|name| r["manifest"]["path"] == manifest_path(name))
            }),
        "Invalid proposal round metadata.",
    )?;
    Ok(record)
}

fn read_round(folder: &Path, dir: &Path, project_id: &str, row: &Value) -> Value {
    let mut output = row.clone();
    remove(&mut output, "count");
    output["documents"] = json!([]);
    output["stale"] = json!(true);
    let Ok(record) = read_record(dir, project_id, row) else {
        output["inputs"] = json!({"sources": []});
        output["reason"] = json!(
            "The saved proposal round metadata is missing or unreadable. Create a new round."
        );
        return output;
    };
    output["inputs"] = record["inputs"].clone();
    let mut documents = Vec::new();
    for (index, digest) in rows(&record["hashes"]).iter().enumerate() {
        let path = markdown_path(text(&row["id"]), index);
        let document = read_file(folder, &path, MAX_MARKDOWN)
            .ok()
            .flatten()
            .filter(|data| sha256(data) == *digest)
            .and_then(|data| {
                render_arc(
                    &String::from_utf8_lossy(&data),
                    record["inputs"]["kind"] != "slides",
                )
                .ok()
            });
        let Some(mut doc) = document else {
            output["reason"] = json!(format!(
                "Proposal document {} changed or is unavailable. Create a new round.",
                FILES[index]
            ));
            return output;
        };
        doc["path"] = json!(path);
        documents.push(doc);
    }
    extend(&mut output, pick(&record, &["draft", "render"]));
    output["documents"] = Value::Array(documents);
    let reason = stale_inputs(folder, &record);
    output["stale"] = json!(reason.is_some());
    if let Some(reason) = reason {
        output["reason"] = json!(reason);
    }
    output
}

fn view(folder: &Path, dir: Option<&Path>, history: &Value, round: Option<&str>) -> Result<Value> {
    let row = round_summary(history, round)?;
    let mut state = public_index(history);
    state["round"] = match (row, dir) {
        (Some(row), Some(dir)) => read_round(folder, dir, text(&history["projectId"]), row),
        _ => Value::Null,
    };
    Ok(state)
}

pub fn read_arc_state(
    folder: &Path,
    project_id: &str,
    round: Option<&str>,
    format: Option<&str>,
) -> Result<Value> {
    check(project_key(project_id), "Invalid production ID.")?;
    let dir = video_metadata(folder, "arcs", false)?;
    let root = load_index(dir.as_deref(), project_id)?;
    if format == Some("short") {
        view(folder, dir.as_deref(), &short_history(&root), round)
    } else {
        view(folder, dir.as_deref(), &root, round)
    }
}

pub fn read_story_options(
    folder: &Path,
    project: &Value,
    round: Option<&str>,
    format: Option<&str>,
) -> Result<Value> {
    let dir = video_metadata(folder, "arcs", false)?;
    let root = load_index(dir.as_deref(), text(&project["id"]))?;
    if project["mode"] != "video" {
        return view(folder, dir.as_deref(), &root, round);
    }
    let shorts = short_history(&root);
    let has_short = !rows(&shorts["rounds"]).is_empty() || !rows(&project["shortBeats"]).is_empty();
    let has_long = !rows(&root["rounds"]).is_empty() || has_authored_beats(project);
    let short = match round {
        Some(id) => rows(&shorts["rounds"]).iter().any(|row| row["id"] == id),
        None => has_short && (!has_long || format == Some("short")),
    };
    let mut state = view(
        folder,
        dir.as_deref(),
        if short { &shorts } else { &root },
        round,
    )?;
    state["storyFormat"] = json!(if short { "short" } else { "long" });
    state["both"] = json!(has_long && has_short);
    Ok(state)
}

fn persist_index(dir: &Path, value: &Value) -> Result<()> {
    let serialized = serde_json::to_string_pretty(value)? + "\n";
    check(
        serialized.len() <= MAX_INDEX as usize,
        "Proposal history is full.",
    )?;
    write_text(&checked_path(dir, "index.json")?, &serialized)
}

pub(super) fn render_documents(value: &Value, series: bool) -> Result<Vec<Value>> {
    let mut titles = HashSet::new();
    rows(value)
        .iter()
        .map(|doc| {
            let doc = doc
                .as_str()
                .ok_or_else(|| error(400, "Provide arc Markdown as text."))?;
            let rendered = render_arc(doc, series)?;
            check(
                titles.insert(text(&rendered["title"]).to_lowercase()),
                "Use a distinct title for each option.",
            )?;
            Ok(rendered)
        })
        .collect()
}

struct PreparedRound {
    record: Value,
    documents: Vec<String>,
    history: Value,
}

fn prepare_round(
    folder: &Path,
    dir: &Path,
    history: &Value,
    next: &Value,
) -> Result<PreparedRound> {
    conflict(
        next["baseRevision"] == history["revision"],
        "Story proposals changed. Reopen the current round.",
    )?;
    check(
        rows(&history["rounds"]).len() < MAX_ROUNDS,
        "Proposal history is full.",
    )?;
    let project_id = text(&history["projectId"]);
    if let Some(id) = next["parent"].as_str() {
        let row = round_summary(history, Some(id))?
            .ok_or_else(|| error(404, "Proposal round not found."))?;
        let parent = read_round(folder, dir, project_id, row);
        conflict(parent["stale"] != true, text(&parent["reason"]))?;
        conflict(
            equal(&pick(next, EVIDENCE), &pick(&parent, EVIDENCE)),
            "Use the exact saved evidence when revising a proposal round.",
        )?;
    }
    for source in rows(&next["inputs"]["sources"]) {
        video_format(text(&source["path"]), "source")?;
    }
    if let Some(transcript) = next.get("inputs").and_then(|v| v.get("transcript")) {
        check(
            Path::new(text(&transcript["path"]))
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("json")),
            "Choose a JSON transcript.",
        )?;
    }
    let references = pick(next, EVIDENCE);
    assert_arc_inputs(folder, &references)?;
    let documents: Vec<_> =
        render_documents(&next["documents"], next["inputs"]["kind"] != "slides")?
            .into_iter()
            .map(|doc| text(&doc["markdown"]).to_owned())
            .collect();
    let mut row = json!({
        "id": uuid(), "name": text(&next["name"]).trim(), "model": text(&next["model"]).trim(),
        "createdAt": now(), "count": documents.len(),
    });
    extend(&mut row, pick(next, &["parent"]));
    let mut record = json!({"format": 1, "projectId": project_id, "summary": row});
    extend(&mut record, references);
    record["hashes"] = json!(documents.iter().map(sha256).collect::<Vec<_>>());
    check(
        serde_json::to_string_pretty(&record)?.len() < MAX_ROUND as usize,
        "Proposal inputs are too large.",
    )?;

    let mut saved = history.clone();
    let mut entries = vec![row];
    entries.extend_from_slice(rows(&history["rounds"]));
    saved["rounds"] = Value::Array(entries);
    saved["revision"] = json!(uint(&history["revision"]) + 1);
    saved["chosen"] = Value::Null;
    saved["dismissed"] = json!(false);
    remove(&mut saved, "storyMode");
    Ok(PreparedRound {
        record,
        documents,
        history: saved,
    })
}

#[derive(Default)]
struct UnpublishedRounds(Vec<(std::path::PathBuf, bool)>);

impl Drop for UnpublishedRounds {
    fn drop(&mut self) {
        for (path, directory) in self.0.drain(..).rev() {
            if directory {
                let _ = fs::remove_dir_all(path);
            } else {
                let _ = fs::remove_file(path);
            }
        }
    }
}

impl PreparedRound {
    fn publish(
        &self,
        folder: &Path,
        dir: &Path,
        unpublished: &mut UnpublishedRounds,
    ) -> Result<()> {
        let root = directory(folder, "Arcs")?;
        let staging = tempfile::Builder::new().prefix(".arc-").tempdir_in(root)?;
        for (index, markdown) in self.documents.iter().enumerate() {
            check(
                markdown.len() <= MAX_MARKDOWN as usize,
                "Proposal document is too long.",
            )?;
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(staging.path().join(FILES[index]))?;
            file.write_all(markdown.as_bytes())?;
            file.sync_all()?;
        }
        assert_arc_inputs(folder, &self.record)?;
        let id = text(&self.record["summary"]["id"]);
        let destination = checked_path(folder, &format!("Arcs/{id}"))?;
        let metadata = checked_path(dir, &format!("{id}.json"))?;
        for path in [&destination, &metadata] {
            match fs::symlink_metadata(path) {
                Ok(_) => return Err(error(409, "Proposal round already exists.")),
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        fs::rename(staging.path(), &destination)?;
        unpublished.0.push((destination, true));
        unpublished.0.push((metadata.clone(), false));
        write_json(&metadata, &self.record)
    }
}

pub fn save_arc_round(
    folder: &Path,
    project_id: &str,
    next: &Value,
    companion: Option<&Value>,
) -> Result<Value> {
    check(project_key(project_id), "Invalid production ID.")?;
    validate_proposal(next)?;
    let format = next["storyFormat"].as_str();
    let shorts = companion
        .map(|companion| {
            let mut shorts = next.clone();
            shorts["storyFormat"] = json!("short");
            shorts["baseRevision"] = companion["baseRevision"].clone();
            shorts["documents"] = companion["documents"].clone();
            validate_proposal(&shorts)?;
            Ok::<_, anyhow::Error>(shorts)
        })
        .transpose()?;
    check(
        shorts.is_none() || (next.get("parent").is_none() && format != Some("short")),
        "Pair only fresh long and short rounds.",
    )?;
    check(
        next["inputs"]["kind"] != "slides" || (shorts.is_none() && format.is_none()),
        "Choose video for a story format.",
    )?;
    let dir = metadata_dir(folder, "arcs")?;
    locked(&dir.join("lock.db"), || {
        let root = load_index(Some(&dir), project_id)?;
        let short = short_history(&root);
        let history = if format == Some("short") {
            &short
        } else {
            &root
        };
        let prepared = prepare_round(folder, &dir, history, next)?;
        let paired = shorts
            .as_ref()
            .map(|next| prepare_round(folder, &dir, &short, next))
            .transpose()?;
        let mut updated = replace_history(&root, format, &prepared.history);
        if let Some(paired) = &paired {
            updated["short"] = paired.history.clone();
        }
        let mut unpublished = UnpublishedRounds::default();
        prepared.publish(folder, &dir, &mut unpublished)?;
        if let Some(paired) = &paired {
            paired.publish(folder, &dir, &mut unpublished)?;
        }
        let result = persist_index(&dir, &updated);
        // The atomic index rename may succeed before the directory sync fails.
        // Keep the new rounds whenever the index refers to them.
        let still_previous = result.is_err()
            && load_index(Some(&dir), project_id).is_ok_and(|index| equal(&index, &root));
        if !still_previous {
            unpublished.0.clear();
        }
        result?;

        let mut saved = view(folder, Some(&dir), &prepared.history, None)?;
        if let Some(paired) = paired {
            saved["companion"] = view(folder, Some(&dir), &paired.history, None)?;
        }
        Ok(saved)
    })
}

fn version_path(id: &str) -> String {
    format!("story-{id}.json")
}

fn save_version(dir: &Path, versions: &Value, beats: &Value) -> Result<Value> {
    let data = serde_json::to_string_pretty(beats)? + "\n";
    check(
        data.len() <= MAX_VERSION as usize,
        "Story is too large to back up. Current beats kept.",
    )?;
    let id = sha256(&data);
    write_text(&checked_path(dir, &version_path(&id))?, &data)?;
    let mut saved = vec![json!({
        "id": id, "createdAt": now(), "first": beats[0]["title"], "count": rows(beats).len(),
    })];
    saved.extend(rows(versions).iter().filter(|v| v["id"] != id).cloned());
    Ok(Value::Array(saved))
}

fn read_version(dir: &Path, history: &Value, id: &str, project: &Value) -> Result<(Value, String)> {
    if !rows(&history["versions"])
        .iter()
        .any(|version| version["id"] == id)
    {
        return Err(error(404, "Story version not found."));
    }
    let data = read_file(dir, &version_path(id), MAX_VERSION)?
        .filter(|data| sha256(data) == id)
        .ok_or_else(|| error(409, "This saved Story changed or is unavailable."))?;
    let files: HashSet<_> = rows(&project["files"])
        .iter()
        .filter_map(|file| file["id"].as_str())
        .collect();
    let mut beats: Vec<Value> = serde_json::from_slice(&data)?;
    for beat in &mut beats {
        let assets = rows(&beat["assets"])
            .iter()
            .filter(|asset| asset.as_str().is_some_and(|id| files.contains(id)))
            .collect::<Vec<_>>();
        let mut restored = json!({"speakerNotes": "", "visualIdea": ""});
        extend(&mut restored, beat.clone());
        restored["assets"] = json!(assets);
        *beat = restored;
    }
    let title = beats
        .first()
        .map(|b| text(&b["title"]).to_owned())
        .ok_or_else(|| error(409, "This saved Story changed or is unavailable."))?;
    Ok((Value::Array(beats), title))
}

pub(super) fn decide(
    folder: &Path,
    project_id: &str,
    choice: &Value,
    project: &Value,
    apply_story: &mut dyn FnMut(&Value, &str) -> Result<()>,
    can_rollback: &dyn Fn() -> bool,
) -> Result<Value> {
    check(project_key(project_id), "Invalid production ID.")?;
    validate_decision(choice)?;
    let dir = video_metadata(folder, "arcs", false)?
        .ok_or_else(|| error(404, "Proposal round not found."))?;
    locked(&dir.join("lock.db"), || {
        let root = load_index(Some(&dir), project_id)?;
        let format = choice["storyFormat"].as_str();
        let short = short_history(&root);
        let history = if format == Some("short") {
            &short
        } else {
            &root
        };
        let short_project;
        let project = if format == Some("short") && !project.is_null() {
            check(project["mode"] == "video", "Choose video for shorts.")?;
            short_project = story_for(project, format, None);
            &short_project
        } else {
            project
        };
        conflict(
            choice["revision"] == history["revision"],
            "Story proposals changed. Reopen the current round.",
        )?;
        let row = round_summary(history, choice["round"].as_str())?
            .ok_or_else(|| error(404, "Proposal round not found."))?;
        let round = read_round(folder, &dir, project_id, row);
        let action = text(&choice["action"]);
        let choosing = action == "choose";
        let authored = !project.is_null() && has_authored_beats(project);
        if action == "restore" || (choosing && !project.is_null()) {
            conflict(
                project["id"] == project_id
                    && (choice["projectRevision"] == project["revision"]
                        || (!authored && choice.get("projectRevision").is_none())),
                "This production changed. Review the current Story beats and try again.",
            )?;
        }
        let mut next = None;
        let mut mode = None;
        let mut chosen = Value::Null;
        if action == "restore" {
            next = Some(read_version(
                &dir,
                history,
                text(&choice["version"]),
                project,
            )?);
        } else if choosing {
            let picks = chosen_indexes(choice);
            if picks.iter().any(|&i| i >= uint(&row["count"]) as usize) {
                return Err(error(404, "Story proposal not found."));
            }
            conflict(round["stale"] != true, text(&round["reason"]))?;
            chosen = json!({"round": choice["round"], "index": picks[0]});
            extend(&mut chosen, pick(choice, &["indexes"]));
            if !project.is_null() {
                conflict(
                    !authored || choice.get("story").is_some(),
                    "Preview the new Story and choose whether to keep or replace your current beats.",
                )?;
                let story = choice["story"].as_str().unwrap_or("replace");
                mode = Some(story);
                if story == "replace" {
                    let documents = picks
                        .iter()
                        .map(|&i| &round["documents"][i])
                        .collect::<Vec<_>>();
                    next = Some(combine_options(&documents, project["mode"] == "video"));
                }
            }
        }
        let mut saved = history.clone();
        saved["revision"] = json!(uint(&history["revision"]) + 1);
        saved["chosen"] = chosen;
        saved["dismissed"] = json!(!choosing);
        if let Some(mode) = mode {
            saved["storyMode"] = json!(mode);
        } else {
            remove(&mut saved, "storyMode");
        }
        if next.is_some() && !rows(&project["beats"]).is_empty() {
            saved["versions"] = save_version(&dir, &history["versions"], &project["beats"])?;
        }
        persist_index(&dir, &replace_history(&root, format, &saved))?;
        if let Some((beats, title)) = next
            && let Err(failure) = apply_story(&beats, &title)
        {
            if can_rollback() {
                persist_index(&dir, &root)?;
            }
            return Err(failure);
        }
        let mut result = public_index(&saved);
        result["round"] = round;
        extend(&mut result, pick(choice, &["storyFormat"]));
        Ok(result)
    })
}

pub fn decide_arc(store: &Store, id: &str, data: &Value) -> Result<Value> {
    store.decide_arc(
        id,
        data,
        |folder, project, apply, rollback| decide(folder, id, data, project, apply, rollback),
        browser_arcs,
    )
}
