use crate::audio::{Signal, load_video_signal, measure_cut, measure_level, query_video_audio};
use crate::revision::video_base;
use crate::{num, number, pick, present, round, rows, text, uint, video_timeline_diff};
use indexmap::IndexSet;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use storybench_core::Result;
use tokio_util::sync::CancellationToken;

// Use the bound picture reference so a replacement at the same path counts
// as a treatment change.
fn treatments(manifest: &Value) -> HashMap<&str, Value> {
    let mut pictures = rows(&manifest["pictures"]).iter();
    rows(&manifest["settings"]["layouts"])
        .iter()
        .map(|layout| {
            let mut effective = layout.clone();
            if present(&layout["picture"])
                && let Some(picture) = pictures.next()
            {
                effective["picture"] = picture.clone();
            }
            (text(&layout["segment"]), effective)
        })
        .collect()
}

fn frame_count(manifest: &Value, row: &Value) -> u64 {
    let frames = &manifest["cuts"][uint(&row["index"]) as usize]["frames"];
    uint(&frames[1]) - uint(&frames[0])
}

pub(super) fn compare_output(folder: &Path, current: &Value) -> Option<Value> {
    let parent = current["manifest"]["inheritFrom"].as_str()?;
    Some(match video_base(folder, parent) {
        Ok(before) => compare_versions(parent, &before, current),
        // A retired parent's metadata may have been cleaned up.
        Err(_) => json!({"from": parent, "unavailable": true}),
    })
}

pub(super) fn compare_versions(parent: &str, before: &Value, current: &Value) -> Value {
    let old = &before["manifest"];
    let manifest = &current["manifest"];
    let current_rows = rows(&current["rows"]);
    let diff = video_timeline_diff(&before["version"], &current["version"]);
    let prior_by_id: HashMap<_, _> = rows(&before["rows"])
        .iter()
        .map(|row| (text(&row["id"]), row))
        .collect();
    let old_looks = treatments(old);
    let new_looks = treatments(manifest);
    let settings_changed: Vec<_> = ["fps", "width", "height", "audio"]
        .into_iter()
        .filter(|&key| old["settings"][key] != manifest["settings"][key])
        .collect();
    let changed_ids: HashSet<_> = rows(&diff["changes"])
        .iter()
        .map(|change| text(&change["id"]))
        .collect();

    let mut changed = 0;
    let mut examples = Vec::new();
    for row in current_rows {
        let id = text(&row["id"]);
        let previous = prior_by_id.get(id).copied();
        let treatment_changed = old_looks.get(id) != new_looks.get(id);
        let count_changed = previous
            .is_some_and(|previous| frame_count(old, previous) != frame_count(manifest, row));
        if !changed_ids.contains(id)
            && !treatment_changed
            && !count_changed
            && settings_changed.is_empty()
            && rows(&diff["inputs"]).is_empty()
        {
            continue;
        }
        changed += 1;
        if examples.len() == 6 {
            continue;
        }
        let mut example = json!({"id": id});
        if let Some(previous) = previous {
            example["was"] = previous.get("src").unwrap_or(&previous["duration"]).clone();
        }
        example["now"] = row.get("src").unwrap_or(&row["duration"]).clone();
        if let Some(source) = row.get("sourceIndex") {
            example["sourceIndex"] = source.clone();
            if let Some(source) = previous.and_then(|previous| previous.get("sourceIndex")) {
                example["previousSourceIndex"] = source.clone();
            }
        }
        example["output"] = row["output"].clone();
        if treatment_changed {
            example["treatmentChanged"] = json!(true);
        }
        examples.push(example);
    }
    json!({
        "from": parent,
        "priorDuration": number(num(&old["frames"]) / num(&old["settings"]["fps"])),
        "inputsChanged": diff["inputs"],
        "settingsChanged": settings_changed,
        "orderChanged": uint(&diff["counts"]["moved"]) != 0,
        "removed": diff["counts"]["removed"],
        "unchanged": current_rows.len() - changed,
        "changed": changed,
        "examples": examples
    })
}

pub(super) fn focus_frames(manifest: &Value, comparison: Option<&Value>) -> Vec<u64> {
    if let Some(comparison) = comparison
        && let [change] = rows(&comparison["examples"])
        && uint(&comparison["removed"]) == 0
        && comparison["orderChanged"] != true
    {
        let fps = num(&manifest["settings"]["fps"]);
        let start = round(num(&change["output"][0]) * fps) as u64;
        let end = round(num(&change["output"][1]) * fps) as u64;
        let neighbor = if start > 0 { start - 1 } else { end - 1 };
        let next = end.min(uint(&manifest["frames"]) - 1);
        let mut frames = vec![start, neighbor, next];
        frames.sort_unstable();
        frames.dedup();
        return frames;
    }
    let proofs = rows(&manifest["proofs"]);
    if let (Some(first), Some(last)) = (proofs.first(), proofs.last()) {
        return [first, &proofs[proofs.len() / 2], last]
            .into_iter()
            .map(|proof| uint(&proof["frame"]))
            .collect::<IndexSet<_>>()
            .into_iter()
            .collect();
    }
    vec![uint(&manifest["frames"]) / 2]
}

pub(super) fn join_evidence(
    signal: &Signal,
    output_rows: &[Value],
    comparison: Option<&Value>,
) -> Result<Value> {
    let examples = comparison.map_or(&[][..], |comparison| rows(&comparison["examples"]));
    let times: IndexSet<_> = examples
        .iter()
        .chain(output_rows)
        .flat_map(|row| rows(&row["output"]))
        // All endpoints are finite. Treat both spellings of zero as one time.
        .map(|endpoint| (num(endpoint) + 0.0).to_bits())
        .collect();
    let mut samples = Vec::new();
    for time in times.iter().take(12).copied().map(f64::from_bits) {
        let level = measure_cut(signal, time);
        let mut sample = json!({"time": number(time)});
        if let Some(peak) = level.get("peakDb") {
            sample["peakDb"] = peak.clone();
        }
        let start = (time - 1.0).max(0.0);
        let end = (time + 1.0).min(signal.duration);
        if end > start {
            let query = query_video_audio(
                signal,
                None,
                &json!({"start": start, "end": end, "minSilence": 0.06, "limit": 40}),
            )?;
            if let Some(gap) = rows(&query["items"])
                .iter()
                .find(|run| num(&run["start"]) <= time + 0.001 && num(&run["end"]) >= time - 0.001)
            {
                sample["quiet"] = json!([gap["start"], gap["end"]]);
            }
        }
        samples.push(sample);
    }
    Ok(json!({"samples": samples, "count": times.len()}))
}

pub(super) async fn level_comparison(
    folder: &Path,
    current: &Value,
    output: &Signal,
    cancel: &CancellationToken,
) -> Result<Value> {
    let manifest = &current["manifest"];
    let audio = &manifest["audio"];
    if audio == "silence" {
        return Ok(json!({"track": "silence", "checked": 0}));
    }
    let track = if audio == "alternate" {
        "audio"
    } else {
        "source"
    };
    let (signal, _) = load_video_signal(folder, &current["version"][track], cancel).await?;
    let mut checked = 0;
    let mut max_abs_delta: f64 = 0.0;
    let mut flagged = 0;
    let mut examples = Vec::new();
    for (index, row) in rows(&current["rows"]).iter().enumerate() {
        let src = &row["src"];
        if !present(src) || manifest["cuts"][index]["mute"] == true {
            continue;
        }
        let span = &row["output"];
        let input_level = measure_level(&signal, num(&src[0]), num(&src[1]));
        let output_level = measure_level(output, num(&span[0]), num(&span[1]));
        let delta = input_level["rmsDb"]
            .as_f64()
            .zip(output_level["rmsDb"].as_f64())
            .map(|(input, output)| round((output - input) * 10.0) / 10.0);
        checked += 1;
        max_abs_delta = max_abs_delta.max(delta.unwrap_or(0.0).abs());
        if delta.is_none_or(|delta| delta.abs() > 1.0) {
            flagged += 1;
            if examples.len() < 6 {
                let mut example = pick(row, &["id"]);
                example["deltaDb"] = delta.map_or(Value::Null, number);
                examples.push(example);
            }
        }
    }
    Ok(json!({
        "track": audio,
        "checked": checked,
        "maxAbsRmsDeltaDb": number(max_abs_delta),
        "overOneDbOrMissing": flagged,
        "examples": examples
    }))
}
