use super::*;
use crate::{
    input::{page, single, valid_ref},
    timeline::{valid_name, valid_time},
    transcript::{self, Transcript, WORD},
};
use regex::Regex;
use std::path::PathBuf;
use storybench_core::{file_name, locked, read_json, status, write_json};
use unicode_normalization::UnicodeNormalization;

const NOT_FOUND: &str = "Video brief not found.";
const NEAR: f64 = 0.001;

fn path(folder: &Path, brief: &str, create: bool) -> Result<PathBuf> {
    check(valid_name(brief), "Invalid video brief name.")?;
    file_name(brief)?;
    let dir = video_metadata(folder, "briefs", create)?.ok_or_else(|| error(404, NOT_FOUND))?;
    Ok(dir.join(format!("{brief}.json")))
}

fn valid_citations(citations: &Value, quoted: bool) -> bool {
    (1..=3).contains(&rows(citations).len())
        && rows(citations).iter().all(|citation| {
            let start = &citation["start"];
            let end = &citation["end"];
            if !valid_time(start) || !valid_time(end) || num(start) >= num(end) {
                return false;
            }
            if !quoted {
                return allowed(citation, &["start", "end"]);
            }
            let quote = text(&citation["quote"]).trim();
            allowed(citation, &["start", "end", "quote"])
                && num(end) - num(start) <= 60.
                && quote.encode_utf16().count() <= 200
                && quote.chars().any(|c| c.is_alphanumeric())
        })
}

fn valid_entries(entries: &Value, stored: bool) -> bool {
    (1..=100).contains(&rows(entries).len())
        && rows(entries).iter().all(|row| {
            let kind = text(&row["kind"]);
            if matches!(kind, "private" | "avoid") {
                let reasons: &[&str] = if kind == "private" {
                    &["personal", "confidential", "creator-request"]
                } else {
                    &[
                        "false-start",
                        "repeated",
                        "off-topic",
                        "unverified",
                        "creator-request",
                    ]
                };
                return allowed(row, &["kind", "cite", "reason"])
                    && valid_citations(&row["cite"], !stored)
                    && row.get("reason").is_none_or(|v| reasons.contains(&text(v)));
            }
            let length = text(&row["text"]).trim().encode_utf16().count();
            (1..=280).contains(&length)
                && valid_citations(&row["cite"], true)
                && match kind {
                    "claim" => allowed(row, &["kind", "text", "cite"]),
                    "correction" => {
                        allowed(row, &["kind", "text", "cite", "supersedes"])
                            && valid_citations(&row["supersedes"], !stored)
                    }
                    _ => false,
                }
        })
}

fn load(file: &Path, brief: &str) -> Result<Option<Value>> {
    let meta = match file.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    check(
        meta.is_file() && single(file, &meta)? && meta.len() <= 1024 * 1024,
        "Invalid video brief file.",
    )?;
    let saved = read_json(file)?;
    check(
        allowed(
            &saved,
            &["format", "brief", "briefRevision", "transcript", "entries"],
        ) && saved["format"] == 1
            && uint(&saved["briefRevision"]) > 0
            && valid_ref(&saved["transcript"])
            && valid_entries(&saved["entries"], true),
        "Invalid video brief file.",
    )?;
    check(saved["brief"] == brief, "Invalid video brief name.")?;
    Ok(Some(saved))
}

fn normalize(value: &str) -> String {
    value
        .nfc()
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn fold(value: &str) -> String {
    normalize(value).to_lowercase()
}
fn tokens(value: &str) -> String {
    let norm = fold(value);
    format!(
        " {} ",
        WORD.find_iter(&norm)
            .map(|w| w.as_str())
            .collect::<Vec<_>>()
            .join(" ")
    )
}

fn times(row: &Value) -> Value {
    pick(row, &["start", "end"])
}

fn verify(transcript: &Transcript, citation: &Value, label: &str) -> Result<Value> {
    let start = num(&citation["start"]);
    let end = num(&citation["end"]);
    let quote = text(&citation["quote"]);
    check(
        end <= transcript.duration + NEAR,
        format!("{label} exceeds the transcript duration."),
    )?;
    let words = transcript.words.range(start, end).collect::<Vec<_>>();
    let inside = |row: &Value| num(&row["start"]) >= start - NEAR && num(&row["end"]) <= end + NEAR;
    let mut matches = Vec::new();
    if words.iter().any(|row| inside(row)) {
        let wanted = fold(quote);
        for (i, row) in words.iter().enumerate() {
            let mut phrase = String::new();
            let from = num(&row["start"]);
            let mut last_end = from;
            for word in &words[i..] {
                if !inside(word) {
                    break;
                }
                if !phrase.is_empty() {
                    phrase.push(' ');
                }
                phrase.push_str(&normalize(text(&word["word"])));
                last_end = last_end.max(num(&word["end"]));
                let key = fold(&phrase);
                if key == wanted && last_end > from {
                    matches
                        .push(json!({"start":row["start"],"end":number(last_end),"quote":phrase}));
                    break;
                }
                if !wanted.starts_with(&(key + " ")) {
                    break;
                }
            }
            if matches.len() > 1 {
                break;
            }
        }
    } else {
        // Segment-only transcripts can ground an exact quotation at the
        // enclosing segment's times, with Unicode-aware word boundaries.
        let pattern = Regex::new(&format!("(?i){}", regex::escape(&normalize(quote))))?;
        for row in transcript.segments.range(start, end) {
            if !inside(row) || num(&row["end"]) <= num(&row["start"]) {
                continue;
            }
            let literal = normalize(text(&row["text"]));
            let word_char = |c: char| WORD.is_match(c.encode_utf8(&mut [0; 4]));
            let mut offset = 0;
            while let Some(found) = pattern.find_at(&literal, offset) {
                if literal[..found.start()]
                    .chars()
                    .next_back()
                    .is_some_and(word_char)
                    || literal[found.end()..].chars().next().is_some_and(word_char)
                {
                    // Boundaries are part of the match. A partial word can
                    // overlap the next complete quotation, as in "Chicago, go, go".
                    offset = literal.ceil_char_boundary(found.start() + 1);
                    continue;
                }
                matches.push(json!({"start":row["start"],"end":row["end"],"quote":found.as_str()}));
                if matches.len() > 1 {
                    break;
                }
                offset = found.end();
            }
            if matches.len() > 1 {
                break;
            }
        }
    }
    check(
        !matches.is_empty(),
        format!("{label} quote does not match the words in its time range."),
    )?;
    check(
        matches.len() == 1,
        format!("{label} quote repeats in its time range. Narrow the citation."),
    )?;
    Ok(matches.remove(0))
}

fn ground(transcript: &Transcript, proposed: &Value) -> Result<Value> {
    let mut protected = Vec::new();
    let mut protect = |citations: &Value, label: &str, sensitive: bool| -> Result<Value> {
        let mut windows = Vec::new();
        for row in rows(citations) {
            let evidence = verify(transcript, row, label)?;
            let restricted = sensitive.then(|| tokens(text(&evidence["quote"])));
            protected.push((num(&row["start"]), num(&row["end"]), restricted));
            windows.push(times(row));
        }
        Ok(Value::Array(windows))
    };
    let mut entries = Vec::new();
    for (i, row) in rows(proposed).iter().enumerate() {
        let label = format!("Brief entry {}", i + 1);
        let kind = text(&row["kind"]);
        if matches!(kind, "private" | "avoid") {
            entries.push(compact(json!({"kind":kind,"cite":protect(&row["cite"],&label,kind=="private")?,"reason":row["reason"]})));
            continue;
        }
        let cite = rows(&row["cite"])
            .iter()
            .map(|item| verify(transcript, item, &label))
            .collect::<Result<Vec<_>>>()?;
        let mut entry = json!({"kind":kind,"text":text(&row["text"]).trim(),"cite":cite});
        if kind == "correction" {
            entry["supersedes"] =
                protect(&row["supersedes"], &(label + " superseded evidence"), true)?;
        }
        entries.push(entry);
    }
    for (i, row) in entries.iter().enumerate() {
        if !present(&row["text"]) {
            continue;
        }
        let public = std::iter::once(tokens(text(&row["text"])))
            .chain(rows(&row["cite"]).iter().map(|c| tokens(text(&c["quote"]))))
            .collect::<Vec<_>>();
        for (start, end, restricted) in &protected {
            check(
                !rows(&row["cite"])
                    .iter()
                    .any(|cite| num(&cite["start"]) < *end && *start < num(&cite["end"])),
                format!("Brief entry {} cites a range marked for omission.", i + 1),
            )?;
            check(
                !restricted
                    .as_ref()
                    .is_some_and(|s| public.iter().any(|line| line.contains(s))),
                format!("Brief entry {} repeats restricted evidence.", i + 1),
            )?;
        }
    }
    Ok(Value::Array(entries))
}

fn read_status(folder: &Path, saved: &Value, version: &Value, requested: Option<&str>) -> Value {
    let input = &saved["transcript"];
    let reason = match assert_video_input(folder, input) {
        Err(e) if status(&e) == 409 => Some("transcriptChanged"),
        Err(_) => Some("transcriptUnavailable"),
        Ok(_) if requested.is_some_and(|path| input["path"] != path) => Some("transcriptMismatch"),
        Ok(_) if present(version) && version["transcript"] != *input => {
            Some("timelineTranscriptMismatch")
        }
        _ => None,
    };
    compact(
        json!({"brief":saved["brief"],"briefRevision":saved["briefRevision"],"transcript":input["path"],
        "timeline":version["timeline"],"revision":version["revision"],"stale":reason.is_some(),"reason":reason}),
    )
}

pub fn read_brief_for_timeline(folder: &Path, brief: &str, version: &Value) -> Result<Value> {
    let saved = load(&path(folder, brief, false)?, brief)?.ok_or_else(|| error(404, NOT_FOUND))?;
    let mut status = read_status(folder, &saved, version, None);
    status["entries"] = if status["stale"] == true {
        json!([])
    } else {
        saved["entries"].clone()
    };
    Ok(status)
}

fn save(folder: &Path, brief: &str, input: &Value, change: &Value) -> Result<Value> {
    let file = path(folder, brief, true)?;
    locked(&file.with_file_name("lock.db"), || {
        let previous = load(&file, brief)?.unwrap_or(Value::Null);
        let revision = uint(&previous["briefRevision"]);
        conflict(
            previous["briefRevision"] == change["baseRevision"],
            if revision == 0 {
                "Video brief does not exist.".to_owned()
            } else {
                format!("Read brief revision {revision} before replacing it.")
            },
        )?;
        let transcript = transcript::load(folder, input)?;
        check(
            valid_entries(&change["entries"], false),
            "Invalid video brief entries.",
        )?;
        let next = json!({"format":1,"brief":brief,"briefRevision":revision+1,"transcript":input,
            "entries":ground(&transcript,&change["entries"])?});
        check(
            valid_entries(&next["entries"], true),
            "Invalid video brief entries.",
        )?;
        assert_video_input(folder, input)?;
        write_json(&file, &next)?;
        Ok(next)
    })
}

pub fn tool(folder: &Path, args: &Value) -> Result<Value> {
    let brief = text(&args["brief"]);
    check(
        !present(&args["timeline"]) || !present(&args["transcript"]),
        "Choose a timeline or a transcript path.",
    )?;
    check(
        !present(&args["revision"]) || present(&args["timeline"]),
        "Choose a timeline for its revision.",
    )?;
    let version = timeline::read_optional(folder, args)?;
    if let Some(change) = args.get("change") {
        let input = if let Some(path) = args["transcript"].as_str() {
            capture_video_input(folder, path, "json")?
        } else {
            version["transcript"].clone()
        };
        check(
            present(&input),
            "Choose a timeline with a transcript or a transcript JSON path.",
        )?;
        let saved = save(folder, brief, &input, change)?;
        let mut report = read_status(folder, &saved, &version, None);
        report["entries"] = json!(rows(&saved["entries"]).len());
        return Ok(report);
    }
    let saved = load(&path(folder, brief, false)?, brief)?.ok_or_else(|| error(404, NOT_FOUND))?;
    let mut report = read_status(folder, &saved, &version, args["transcript"].as_str());
    if report["stale"] == true {
        extend(&mut report, json!({"items":[],"total":0}));
        return Ok(report);
    }
    let needle = fold(text(&args["search"]));
    let mut selected = Vec::new();
    for item in rows(&saved["entries"]) {
        if present(&args["kind"]) && item["kind"] != args["kind"] {
            continue;
        }
        if !needle.is_empty()
            && !["kind", "text", "reason"]
                .iter()
                .map(|&k| &item[k])
                .chain(rows(&item["cite"]).iter().map(|cite| &cite["quote"]))
                .any(|v| fold(text(v)).contains(&needle))
        {
            continue;
        }
        let mut row = item.clone();
        if args["includeQuotes"] != true {
            row["cite"] = Value::Array(rows(&item["cite"]).iter().map(times).collect());
        }
        selected.push(row);
    }
    extend(
        &mut report,
        page(
            &selected,
            &json!({"offset":args["offset"],"limit":args["limit"].as_u64().unwrap_or(8)}),
        ),
    );
    Ok(report)
}

pub fn check_brief_cuts(folder: &Path, brief: &Value, version: &Value) -> Result<Value> {
    let Some(name) = brief.as_str() else {
        return Ok(Value::Null);
    };
    let data = read_brief_for_timeline(folder, name, version)?;
    conflict(
        data["stale"] != true,
        "The brief is stale. Refresh it before rendering.",
    )?;
    for entry in rows(&data["entries"]) {
        let kind = text(&entry["kind"]);
        let exclusions = if matches!(kind, "private" | "avoid") {
            &entry["cite"]
        } else {
            &entry["supersedes"]
        };
        for window in rows(exclusions) {
            let start = num(&window["start"]);
            let end = num(&window["end"]);
            if let Some(row) = rows(&version["segments"]).iter().find(|row| {
                present(&row["src"]) && num(&row["src"][0]) < end && num(&row["src"][1]) > start
            }) {
                return Err(error(
                    400,
                    format!(
                        "Segment {} overlaps a {kind} exclusion at {start}–{end}. Inspect the brief and choose another range.",
                        text(&row["id"])
                    ),
                ));
            }
        }
    }
    Ok(data["briefRevision"].clone())
}
