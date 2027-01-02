//! Evidence from verified renders and one-shot source previews.
mod comparison;

use crate::arcs::assert_arc_inputs;
use crate::audio::{load_video_signal, query_video_audio};
use crate::brief::check_brief_cuts;
use crate::frame::{capture_frame, source_thumbnail};
use crate::input::page;
use crate::render::verify_video_render;
use crate::revision::video_base;
use crate::{
    Run, assert_video_input, capture_video_input, check, conflict, num, number, pick, present,
    read_brief_for_timeline, rows, text, uint,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use comparison::{compare_output, focus_frames, join_evidence, level_comparison};
use indexmap::IndexSet;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::future::Future;
use std::sync::LazyLock;
use storybench_core::{Result, error};
use storybench_store::Store;

const REVIEW_LIMITS: &str = "Coverage is inferred from cited source intervals. Sampled frames, decoding and levels do not establish spoken meaning, full privacy or creative approval.";
const GLANCE_LIMITS: &str = "Source timestamps requested in seconds. These previews cannot establish full coverage or privacy.";

fn image(png: &[u8]) -> Value {
    json!({"type": "image", "mimeType": "image/png", "data": STANDARD.encode(png)})
}

fn response(report: &Value, mut images: Vec<Value>) -> Value {
    images.insert(0, json!({"type": "text", "text": report.to_string()}));
    json!({"content": images})
}

async fn decode_image(run: &Run, decode: impl Future<Output = Result<Vec<u8>>>) -> Result<Value> {
    tokio::select! {
        biased;
        () = run.cancel.cancelled() => Err(error(499, "This operation was aborted")),
        result = decode => Ok(image(&result?)),
    }
}

fn coverage(entries: &[Value], output_rows: &[Value], manifest: &Value) -> Vec<Value> {
    let muted: HashSet<_> = rows(&manifest["cuts"])
        .iter()
        .filter(|cut| cut["mute"] == true)
        .map(|cut| text(&cut["id"]))
        .collect();
    entries
        .iter()
        .filter(|entry| !text(&entry["text"]).is_empty())
        .map(|entry| {
            let covered_by: Vec<_> = output_rows
                .iter()
                .filter(|row| {
                    let src = &row["src"];
                    manifest["audio"] != "silence"
                        && present(src)
                        && !muted.contains(text(&row["id"]))
                        && rows(&entry["cite"]).iter().any(|citation| {
                            num(&src[0]) <= num(&citation["start"])
                                && num(&src[1]) >= num(&citation["end"])
                        })
                })
                .take(4)
                .map(|row| &row["id"])
                .collect();
            json!({"kind": entry["kind"], "text": entry["text"], "coveredBy": covered_by})
        })
        .collect()
}

fn exclusions_checked(entries: &[Value]) -> usize {
    entries
        .iter()
        .map(|entry| {
            let field = match text(&entry["kind"]) {
                "avoid" | "private" => "cite",
                _ => "supersedes",
            };
            rows(&entry[field]).len()
        })
        .sum()
}

fn select_frames(times: &Value, manifest: &Value, comparison: Option<&Value>) -> Vec<u64> {
    if let Some(times) = times.as_array() {
        let fps = num(&manifest["settings"]["fps"]);
        return times
            .iter()
            .map(|time| (num(time) * fps + 1e-8).floor() as u64)
            .collect::<IndexSet<_>>()
            .into_iter()
            .collect();
    }
    focus_frames(manifest, comparison)
}

fn sample_row<'a>(frame: u64, manifest: &Value, output_rows: &'a [Value]) -> Result<&'a Value> {
    rows(&manifest["cuts"])
        .iter()
        .zip(output_rows)
        .find(|(cut, _)| uint(&cut["frames"][0]) <= frame && frame < uint(&cut["frames"][1]))
        .map(|(_, row)| row)
        .ok_or_else(|| error(400, "Time outside draft."))
}

pub(crate) async fn review(
    store: &Store,
    args: &Value,
    context: &Value,
    run: &Run,
) -> Result<Value> {
    let project = text(&args["projectId"]);
    let name = text(&args["name"]);
    let folder = store.project_folder(project)?;
    let draft_path = format!("Drafts/Video/{name}.mp4");
    let draft = context.get("draft").filter(|draft| present(draft));
    if let Some(draft) = draft {
        check(draft["path"] == draft_path, "Choose the assigned draft.")?;
        assert_video_input(&folder, draft)?;
    }
    let evidence = context.get("evidence");
    if let Some(evidence) = evidence {
        conflict(
            evidence["inputs"]["from"] == name
                && evidence["draft"]["path"] == draft_path
                && present(&evidence["render"])
                && draft
                    .is_none_or(|draft| draft["fingerprint"] == evidence["draft"]["fingerprint"]),
            "The review does not match the assigned draft.",
        )?;
        assert_arc_inputs(&folder, evidence)?;
    }

    let current = video_base(&folder, name)?;
    let manifest = &current["manifest"];
    let output_rows = rows(&current["rows"]);
    let version = &current["version"];
    let brief = &manifest["settings"]["brief"];
    let fps = num(&manifest["settings"]["fps"]);
    let project_data = store.get(project)?;
    let file = rows(&project_data["files"])
        .iter()
        .find(|file| {
            file["kind"] == "draft"
                && file["mode"] == "video"
                && file["path"] == draft_path
                && file["managed"] == true
        })
        .ok_or_else(|| {
            error(
                400,
                "Register this video draft before review. Verify it again if the video changed.",
            )
        })?;
    let input = match draft.or_else(|| evidence.map(|evidence| &evidence["draft"])) {
        Some(input) => input.clone(),
        None => capture_video_input(&folder, &draft_path, "source")?,
    };
    assert_video_input(&folder, &input)?;
    let brief_revision = check_brief_cuts(&folder, brief, version)?;
    let verified = verify_video_render(&folder, name, run).await?;
    conflict(
        verified["sha256"] == manifest["sha256"],
        "Draft changed during verification.",
    )?;
    let (signal, _) = load_video_signal(&folder, &input, &run.cancel).await?;
    let audio = query_video_audio(&signal, None, &json!({"minSilence": 0.6, "limit": 4}))?;
    let comparison = compare_output(&folder, &current);
    let selected = select_frames(&args["times"], manifest, comparison.as_ref());
    let mut images = Vec::new();
    let mut samples = Vec::new();
    for frame in selected {
        run.check()?;
        assert_video_input(&folder, &input)?;
        let row = sample_row(frame, manifest, output_rows)?;
        let note = json!({"time": number(((frame as f64 - 0.5) / fps).max(0.0))});
        images.push(decode_image(run, capture_frame(store, project, file, &note)).await?);
        let mut sample = pick(row, &["id", "output", "src", "sourceIndex"]);
        sample["time"] = number(frame as f64 / fps);
        samples.push(sample);
    }

    let levels = level_comparison(&folder, &current, &signal, &run.cancel).await?;
    let brief_data = if let Some(brief) = brief.as_str() {
        read_brief_for_timeline(&folder, brief, version)?
    } else {
        Value::Null
    };
    let entries = rows(&brief_data["entries"]);
    let claims = coverage(entries, output_rows, manifest);
    let exclusions = exclusions_checked(entries);
    conflict(
        check_brief_cuts(&folder, brief, version)? == brief_revision,
        "Brief changed during review.",
    )?;
    assert_video_input(&folder, &input)?;

    let mut report =
        json!({"name": name, "sha256": verified["sha256"], "media": verified["media"]});
    if let Some(reuse) = manifest.get("reuse") {
        report["reuse"] = reuse.clone();
    }
    report["samples"] = json!(samples);
    if let Some(sources) = version["sources"].as_array() {
        report["sources"] = json!(
            sources
                .iter()
                .map(|source| &source["path"])
                .collect::<Vec<_>>()
        );
    }
    if let Some(comparison) = &comparison {
        report["comparison"] = comparison.clone();
    }
    if comparison
        .as_ref()
        .is_none_or(|comparison| comparison["unavailable"] == true)
    {
        let sequence: Vec<_> = output_rows
            .iter()
            .map(|row| pick(row, &["id", "src", "sourceIndex", "duration", "output"]))
            .collect();
        report["sequence"] = page(&sequence, &json!({"limit": 12}));
    }
    report["joins"] = join_evidence(&signal, output_rows, comparison.as_ref())?;
    if brief.is_string() {
        report["exclusionWindowsChecked"] = json!(exclusions);
        report["exclusionConflicts"] = json!(0);
    }
    let mut audio_report = pick(&audio, &["peakDb"]);
    audio_report["levels"] = levels;
    audio_report["pausesOver600ms"] = pick(&audio, &["total", "items"]);
    report["audio"] = audio_report;
    if brief.is_string() {
        report["brief"] = brief.clone();
        report["briefRevision"] = brief_revision.clone();
        if let Some(rendered_revision) = manifest.get("briefRevision") {
            report["renderedBriefRevision"] = rendered_revision.clone();
        }
        report["briefChangedSinceRender"] = json!(manifest["briefRevision"] != brief_revision);
        report["claims"] = page(&claims, args);
        report["uncitedInCut"] = json!(
            claims
                .iter()
                .filter(|claim| rows(&claim["coveredBy"]).is_empty())
                .count()
        );
    }
    report["limits"] = json!(REVIEW_LIMITS);

    conflict(
        folder == store.project_folder(project)?,
        "The production has moved.",
    )?;
    assert_video_input(&folder, &input)?;
    if let Some(evidence) = evidence {
        assert_arc_inputs(&folder, evidence)?;
    }
    Ok(response(&report, images))
}

static SAMPLED_SESSIONS: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

fn glance_times(saved: &Value) -> Vec<f64> {
    let mut times: Vec<_> = rows(&saved["entries"])
        .iter()
        .filter(|entry| !text(&entry["text"]).is_empty())
        .flat_map(|entry| rows(&entry["cite"]))
        .map(|citation| (num(&citation["start"]) + num(&citation["end"])) / 2.0)
        .collect();
    times.sort_by(f64::total_cmp);
    times.dedup();
    if times.len() > 3 {
        vec![times[0], times[times.len() / 2], times[times.len() - 1]]
    } else {
        times
    }
}

pub(crate) async fn glance(
    store: &Store,
    args: &Value,
    context: &Value,
    run: &Run,
) -> Result<Value> {
    let session = context["session"].as_str();
    if let Some(session) = session {
        check(
            !SAMPLED_SESSIONS.lock().contains(session),
            "Use the existing preview.",
        )?;
    }
    let folder = store.project_folder(text(&args["projectId"]))?;
    let assigned = &context["glance"];
    let source = &assigned["source"];
    let brief = text(&assigned["brief"]);
    let bindings = pick(assigned, &["source", "transcript"]);
    let read = || read_brief_for_timeline(&folder, brief, &bindings);
    let saved = read()?;
    check(saved["stale"] != true, "The brief is stale.")?;
    let samples = glance_times(&saved);

    // Reserve the one shot before decoding, including attempts with no public
    // citations or a subsequent decode, cancellation, or identity failure.
    if let Some(session) = session {
        check(
            SAMPLED_SESSIONS.lock().insert(session.to_owned()),
            "Use the existing preview.",
        )?;
    }
    let mut images = Vec::new();
    for &time in &samples {
        run.check()?;
        let path = assert_video_input(&folder, source)?;
        images.push(decode_image(run, source_thumbnail(&path, time)).await?);
    }
    assert_video_input(&folder, source)?;
    let after = read()?;
    conflict(
        after["stale"] != true && after["briefRevision"] == saved["briefRevision"],
        "Brief changed during preview.",
    )?;
    let samples: Vec<_> = samples.into_iter().map(number).collect();
    Ok(response(
        &json!({"samples": samples, "limits": GLANCE_LIMITS}),
        images,
    ))
}

#[cfg(test)]
mod tests;
