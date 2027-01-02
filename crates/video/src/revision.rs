use super::*;
use crate::{
    audio::{load_video_signal, query_video_audio},
    brief::check_brief_cuts,
    input::page,
    render::{require_fresh_render, validate_render_settings, verify_render_movie},
    timeline::{apply_edits, source_paths, span},
};
use indexmap::IndexSet;
use std::collections::{HashMap, HashSet};
use storybench_core::checked_path;
use storybench_store::{check_successor, draft_format, release_info};

pub fn output_map(version: &Value, fps: f64) -> Vec<Value> {
    let mut seconds = 0.;
    let mut frame = 0.;
    rows(&version["segments"])
        .iter()
        .enumerate()
        .map(|(index, row)| {
            let start = frame;
            seconds += span(row);
            frame = round(seconds * fps);
            let mut item = row.clone();
            item["index"] = json!(index);
            item["output"] = json!([number(start / fps), number(frame / fps)]);
            item
        })
        .collect()
}

pub fn focus_rows<'a>(items: &'a [Value], args: &Value) -> Result<Vec<&'a Value>> {
    let start = args["start"].as_f64();
    let end = args["end"].as_f64();
    check(
        end.is_none_or(|b| start.is_some_and(|a| b > a)),
        "Use an output start before end.",
    )?;
    check(
        !present(&args["segmentIds"]) || start.is_none(),
        "Choose output time or segment IDs.",
    )?;
    if present(&args["segmentIds"]) {
        let ids = rows(&args["segmentIds"])
            .iter()
            .map(text)
            .collect::<HashSet<_>>();
        let selected = items
            .iter()
            .filter(|row| ids.contains(text(&row["id"])))
            .collect::<Vec<_>>();
        check(
            selected.len() == ids.len(),
            "Unknown segment in this render.",
        )?;
        return Ok(selected);
    }
    let Some(start) = start else {
        return Ok(items.iter().collect());
    };
    let selected = items
        .iter()
        .filter(|row| {
            let a = num(&row["output"][0]);
            let b = num(&row["output"][1]);
            b > start && end.map_or(a <= start, |stop| a < stop)
        })
        .collect::<Vec<_>>();
    check(!selected.is_empty(), "Time outside the rendered draft.")?;
    Ok(selected)
}

pub fn video_base(folder: &Path, from: &str) -> Result<Value> {
    let manifest = read_video_render_manifest(folder, from)?;
    let settings = &manifest["settings"];
    let version = load_video_timeline(
        folder,
        text(&settings["timeline"]),
        settings["revision"].as_u64(),
    )?;
    let fps = num(&settings["fps"]);
    let sequence = output_map(&version, fps);
    check(
        sequence
            .last()
            .is_some_and(|row| round(num(&row["output"][1]) * fps) == num(&manifest["frames"])),
        "Render timing does not match the saved timeline.",
    )?;
    Ok(json!({"version":version,"rows":sequence,"manifest":manifest}))
}

fn render_draft<'a>(project: &'a Value, name: &str) -> Option<&'a Value> {
    let path = format!("Drafts/Video/{name}.mp4");
    rows(&project["files"])
        .iter()
        .find(|f| f["mode"] == "video" && f["kind"] == "draft" && f["path"] == path)
}

pub fn revision_draft<'a>(project: &'a Value, name: &str) -> Option<&'a Value> {
    let file = render_draft(project, name)?;
    if file["managed"] != true || file["missing"] == true {
        return None;
    }
    (file["retired"] != true
        || rows(&project["files"]).iter().any(|f| {
            f["sourceId"] == file["id"]
                && release_info(f).is_some_and(|release| release["releaseState"] == "staged")
        }))
    .then_some(file)
}

pub async fn capture_replacement(
    folder: &Path,
    file: &Value,
    manifest: &Value,
    format: Option<&str>,
    cancel: &CancellationToken,
) -> Result<Value> {
    let from = text(&manifest["settings"]["name"]);
    let movie = verify_render_movie(folder, from, text(&manifest["sha256"]), cancel).await?;
    Ok(compact(
        json!({"id":file["id"],"format":format,"from":from,"movie":movie}),
    ))
}

pub fn link_revision(
    store: &Store,
    folder: &Path,
    project: &Value,
    previous: &Value,
    next: &Value,
    output: &Value,
    cancel: &CancellationToken,
) -> Result<Value> {
    let source = revision_draft(project, text(&previous["from"]));
    conflict(
        source.is_some_and(|s| {
            s["id"] == previous["id"] && draft_format(project, s) == previous["format"].as_str()
        }),
        "The prior draft changed or is no longer current.",
    )?;
    let format = previous.get("format").unwrap_or(&previous["storyFormat"]);
    conflict(
        next["managed"] == true
            && next["path"] == output["path"]
            && next["retired"] != true
            && next["missing"] != true
            && (!present(&next["format"]) || next["format"] == *format),
        "The new draft changed or has a different format.",
    )?;
    assert_video_input(folder, &previous["movie"])?;
    assert_video_input(folder, output)?;
    let mut patch = json!({"previousId":previous["id"]});
    if !present(&previous["format"])
        && present(&previous["storyFormat"])
        && !present(&next["format"])
    {
        patch["format"] = previous["storyFormat"].clone();
    }
    check_cancel(cancel)?;
    store.deliverable(
        text(&project["id"]),
        text(&next["id"]),
        &patch,
        "agent",
        project["revision"].as_u64(),
    )
}

fn inspect(base: &Value, args: &Value, project: &Value) -> Result<Value> {
    let sequence = rows(&base["rows"]);
    let version = &base["version"];
    let settings = &base["manifest"]["settings"];
    let selected = focus_rows(sequence, args)?;
    let layouts = rows(&settings["layouts"])
        .iter()
        .map(|layout| {
            let mut entry = layout.clone();
            remove(&mut entry, "segment");
            (text(&layout["segment"]), entry)
        })
        .collect::<HashMap<_, _>>();
    let draft = render_draft(project, text(&settings["name"]));
    let notes = rows(&project["notes"])
        .iter()
        .filter(|note| {
            draft.is_some_and(|d| d["retired"] != true && note["fileId"] == d["id"])
                && note["resolved"] != true
                && note["addressed"] != true
        })
        .collect::<Vec<_>>();
    let items = selected
        .into_iter()
        .map(|row| {
            let i = uint(&row["index"]) as usize;
            let start = num(&row["output"][0]);
            let end = num(&row["output"][1]);
            let feedback = notes
                .iter()
                .filter(|note| {
                    !present(&note["fromFileId"])
                        && note["time"].as_f64().is_some_and(|time| {
                            time < end
                                && if num(&note["end"]) > time {
                                    num(&note["end"]) > start
                                } else {
                                    time >= start
                                }
                        })
                })
                .map(|note| &note["id"])
                .collect::<Vec<_>>();
            let mut item = row.clone();
            if let Some(layout) = layouts.get(text(&row["id"])) {
                item["layout"] = layout.clone();
            }
            if i > 0 {
                item["previous"] = sequence[i - 1]["id"].clone();
            }
            if let Some(after) = sequence.get(i + 1) {
                item["next"] = after["id"].clone();
            }
            if !feedback.is_empty() {
                item["feedback"] = json!(feedback);
            }
            item
        })
        .collect::<Vec<_>>();
    let mut result = compact(
        json!({"from":settings["name"],"timeline":version["timeline"],"revision":version["revision"],
        "brief":settings["brief"],"transcript":version["transcript"]["path"],"source":version["source"]["path"],
        "sources":source_paths(version),"canvas":[settings["width"],settings["height"],settings["fps"]],
        "fileId":draft.map(|d|&d["id"]),"openNotes":notes.len(),"segments":sequence.len()}),
    );
    extend(&mut result, page(&items, args));
    Ok(result)
}

fn changes(folder: &Path, patches: &Value) -> Result<(Vec<Value>, Vec<Value>)> {
    let mut edits = Vec::new();
    let mut layouts = Vec::new();
    let mut ids = HashSet::new();
    for entry in rows(patches) {
        let id = text(&entry["id"]);
        check(ids.insert(id), "Combine changes to the same segment.")?;
        let fields = entry.as_object().map_or(0, |obj| obj.len());
        check(fields > 1, format!("Supply a change for {id}"))?;
        if entry["remove"] == true {
            check(fields == 2, "A removal cannot include edits.")?;
            edits.push(json!({"op":"remove","id":id}));
            continue;
        }
        check(
            !present(&entry["src"]) || !present(&entry["duration"]),
            "Choose a source range or insert duration.",
        )?;
        if present(&entry["src"]) || present(&entry["duration"]) {
            edits.push(json!({"op":"update","id":id,"patch":pick(entry,&["src","duration"])}));
        }
        if let Some(after) = entry.get("after") {
            edits.push(json!({"op":"move","id":id,"after":after}));
        }
        if let Some(picture) = entry["picture"].as_str() {
            capture_video_input(folder, picture, "picture")?;
        }
        if present(&entry["picture"]) || present(&entry["mute"]) {
            layouts.push(compact(
                json!({"segment":id,"picture":entry["picture"],"mute":entry["mute"]}),
            ));
        }
    }
    Ok((edits, layouts))
}

fn neighbours(rows: &[Value], index: usize) -> (Option<&str>, Option<&str>) {
    let before = index.checked_sub(1).and_then(|i| rows.get(i));
    (
        before.map(|s| text(&s["id"])),
        rows.get(index + 1).map(|s| text(&s["id"])),
    )
}

// Changing a join affects both sides. A later scene that only moves in
// absolute time keeps its local treatment and does not need new proof.
pub fn affected_segments(before: &Value, after: &Value, layouts: &[Value]) -> Vec<String> {
    let old = rows(&before["segments"]);
    let new = rows(&after["segments"]);
    let old_by_id = old
        .iter()
        .enumerate()
        .map(|(i, s)| (text(&s["id"]), (s, neighbours(old, i))))
        .collect::<HashMap<_, _>>();
    let mut changed = layouts
        .iter()
        .map(|l| text(&l["segment"]))
        .collect::<IndexSet<_>>();
    let mut joins = IndexSet::new();
    for (i, row) in new.iter().enumerate() {
        let id = text(&row["id"]);
        let previous = old_by_id.get(id);
        if previous.is_none_or(|(s, _)| *s != row) {
            changed.insert(id);
        }
        if previous.map_or((None, None), |(_, n)| *n) != neighbours(new, i) {
            joins.insert(id);
        }
    }
    for (i, row) in new.iter().enumerate() {
        if changed.contains(text(&row["id"])) {
            let (before, after) = neighbours(new, i);
            joins.extend(before);
            joins.extend(after);
        }
    }
    changed.extend(joins);
    changed.into_iter().map(str::to_owned).collect()
}

fn blocked(validation: &Value) -> bool {
    uint(&validation["total"]) > 0
        || (validation["audioRequired"] == true && !present(&validation["audioAnalysis"]))
}

async fn register_cut(
    store: &Store,
    id: &str,
    folder: &Path,
    result: &Value,
    version: &Value,
    validation: &Value,
    run: &Run,
) -> Result<Value> {
    let path = text(&result["path"]);
    let draft = capture_video_input(folder, path, "source")?;
    let (signal, _) = load_video_signal(folder, &draft, &run.cancel).await?;
    let audio = query_video_audio(&signal, None, &json!({"minSilence":0.6,"limit":5}))?;
    run.check()?;
    conflict(
        folder == store.project_folder(id)?,
        "Production moved before registration.",
    )?;
    let local = checked_path(folder, path)?;
    let file = store.add_local_file(
        id,
        &json!({"name":path.rsplit('/').next(),"kind":"draft","mode":"video"}),
        &local,
        "agent",
    )?;
    Ok(
        json!({"rendered":true,"registered":true,"fileId":file["id"],"path":path,"timeline":version["timeline"],
        "reuse":result["reuse"],"revision":version["revision"],"boundaries":validation["boundaries"],
        "transcriptWords":validation["transcriptWords"],"media":result["media"],"decoded":true,"peakDb":audio["peakDb"],
        "pausesOver600ms":pick(&audio,&["total","items"]),"manifest":result["manifest"],"proofs":result["proofs"],
        "review":"Check the draft for pacing, privacy and framing. Playback checks cover decoding, timing and levels."}),
    )
}

pub(crate) async fn rough_cut(
    store: &Store,
    folder: &Path,
    args: &Value,
    run: &Run,
) -> Result<Value> {
    let name = text(&args["name"]);
    let visual = present(&args["sources"]);
    check(
        if visual {
            present(&args["shots"])
                && ["source", "ranges", "transcript", "brief"]
                    .iter()
                    .all(|&k| !present(&args[k]))
        } else {
            present(&args["source"]) && present(&args["ranges"]) && !present(&args["shots"])
        },
        "Use source and ranges, or visual-only sources and shots without a transcript or brief.",
    )?;
    let brief = &args["brief"];
    if present(brief) {
        check(
            present(&args["transcript"]),
            "Supply the transcript for the selected brief.",
        )?;
    }
    let fps = uint(&args["fps"]);
    check(
        (1..=60).contains(&fps) && 48000 % fps == 0,
        "Use a frame rate from 1 to 60 that divides 48000.",
    )?;
    let segments = rows(&args[if visual { "shots" } else { "ranges" }])
        .iter()
        .enumerate()
        .map(|(i, shot)| {
            let mut segment = if visual {
                pick(shot, &["sourceIndex", "src"])
            } else {
                json!({"src":shot})
            };
            segment["id"] = json!(format!("s{}", i + 1));
            segment
        })
        .collect::<Vec<_>>();
    check(
        (1..=500).contains(&segments.len()),
        "Use 1 to 500 render segments.",
    )?;
    if present(brief) {
        let input = capture_video_input(folder, text(&args["transcript"]), "json")?;
        check_brief_cuts(
            folder,
            brief,
            &json!({"transcript":input,"segments":segments}),
        )?;
    }
    let mut input = pick(args, &["source", "sources", "transcript"]);
    input["segments"] = Value::Array(segments);
    let version = create_video_timeline(folder, name, &input)?;
    check_brief_cuts(folder, brief, &version)?;
    let validation =
        validate_video_timeline(folder, &version, &json!({"limit":8}), &run.cancel).await?;
    if blocked(&validation) {
        return Ok(json!({"rendered":false,"validation":validation,
            "instruction":"Saved the timeline. Inspect flagged cuts and audio, edit by ID with video_timeline and use render_video after review."}));
    }
    let mut request = pick(args, &["name", "width", "height", "fps", "brief"]);
    request["timeline"] = json!(name);
    request["revision"] = version["revision"].clone();
    let result = render::render_video(folder, &request, run).await?;
    register_cut(
        store,
        text(&args["projectId"]),
        folder,
        &result,
        &version,
        &validation,
        run,
    )
    .await
}

pub(crate) async fn revise(
    store: &Store,
    folder: &Path,
    args: &Value,
    run: &Run,
    stage: &str,
) -> Result<Value> {
    let id = text(&args["projectId"]);
    let from = text(&args["from"]);
    let base = video_base(folder, from)?;
    let before = &base["version"];
    let settings = &base["manifest"]["settings"];
    let Some(name) = args["name"].as_str() else {
        check(
            rows(&args["patches"]).is_empty() && !present(&args["revision"]),
            "Choose a fresh name to render changes.",
        )?;
        return inspect(&base, args, &store.get(id)?);
    };
    check(
        ["segmentIds", "start", "end"]
            .iter()
            .all(|&k| !present(&args[k])),
        "Select segments by patch ID when writing.",
    )?;
    require_fresh_render(folder, name)?;
    let timeline = text(&before["timeline"]);
    let current = load_video_timeline(folder, timeline, None)?;
    conflict(
        current["revision"] == *args.get("revision").unwrap_or(&before["revision"])
            && uint(&current["revision"]) >= uint(&before["revision"]),
        "Timeline changed. Inspect the current revision, then pass its revision explicitly to resume.",
    )?;
    let (edits, layouts) = changes(folder, &args["patches"])?;
    let input = json!({"baseRevision":current["revision"],"edits":edits});
    let next = apply_edits(folder, &current, &input)?;
    check(
        ["source", "sources", "audio", "transcript"]
            .iter()
            .all(|&k| next[k] == before[k]),
        "Inputs changed. Review the new bindings and use render_video explicitly.",
    )?;
    let affected = affected_segments(before, &next, &layouts);
    check(!affected.is_empty(), "No changes to render.")?;
    let output = output_map(&next, num(&settings["fps"]));
    let mids = output
        .iter()
        .map(|row| {
            (
                text(&row["id"]),
                (num(&row["output"][0]) + num(&row["output"][1])) / 2.,
            )
        })
        .collect::<HashMap<_, _>>();
    check(
        affected.iter().all(|id| mids.contains_key(id.as_str())),
        "Unknown layout segment.",
    )?;
    let brief = args.get("brief").unwrap_or(&settings["brief"]);
    check(
        !present(&settings["brief"]) || *brief == settings["brief"],
        "Use the brief bound to this draft.",
    )?;
    let brief_revision = check_brief_cuts(folder, brief, &next)?;
    let validation =
        validate_video_timeline(folder, &next, &json!({"limit":8}), &run.cancel).await?;
    if blocked(&validation) {
        return Ok(json!({"rendered":false,"validation":validation,
            "instruction":"The proposal was not applied. Inspect flagged joins and revise. Use video_timeline and render_video for deliberate exceptions."}));
    }
    let mut previous = None;
    if stage != "bulk" {
        let project = store.get(id)?;
        if let Some(file) = revision_draft(&project, from) {
            check_successor(&project, file, None)?;
            previous = capture_replacement(
                folder,
                file,
                &base["manifest"],
                draft_format(&project, file),
                &run.cancel,
            )
            .await
            .ok();
        }
    }
    run.check()?;
    conflict(
        check_brief_cuts(folder, brief, &next)? == brief_revision,
        "Brief changed. Read the new guidance.",
    )?;
    let proof_times = affected
        .iter()
        .take(12)
        .map(|id| number(mids[id.as_str()]))
        .collect::<Vec<_>>();
    let request = compact(
        json!({"timeline":timeline,"revision":next["revision"],"name":name,"inheritFrom":from,
        "brief":brief,"layouts":layouts,"proofTimes":proof_times}),
    );
    validate_render_settings(folder, &next, &request)?;
    let version = edit_video_timeline(folder, timeline, &input)?;
    let result=render::render_video(folder,&request,run).await.map_err(|e|error(400,format!(
        "Timeline revision {} saved. Retry with that revision. Reapply picture and mute overrides only. {e}",version["revision"])))?;
    let mut response = register_cut(store, id, folder, &result, &version, &validation, run).await?;
    // Delegated revisions only become replacements after assignment checks.
    if stage != "bulk" {
        let linked = async {
            let previous = previous.ok_or_else(|| {
                error(
                    400,
                    "The prior draft is unavailable, changed or no longer active or staged.",
                )
            })?;
            let output =
                verify_render_movie(folder, name, text(&result["sha256"]), &run.cancel).await?;
            let project = store.get(id)?;
            let file = rows(&project["files"])
                .iter()
                .find(|f| f["id"] == response["fileId"])
                .unwrap_or(&Value::Null);
            link_revision(
                store,
                folder,
                &project,
                &previous,
                file,
                &output,
                &run.cancel,
            )
        }
        .await;
        if let Err(e) = linked {
            response["warning"] = json!(format!(
                "Draft registered but not linked as a replacement. {e}"
            ));
        }
    }
    extend(
        &mut response,
        compact(
            json!({"from":from,"brief":brief,"briefRevision":brief_revision,
        "diff":video_timeline_diff(before,&version)["counts"],"reviewIds":&affected[..24.min(affected.len())],"reviewCount":affected.len()}),
        ),
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn focus_and_affected_joins_use_rendered_frame_boundaries() -> Result<()> {
        let a = json!({"id":"a", "src":[6,6.52]});
        let b = json!({"id":"b", "duration":0.51});
        let c = json!({"id":"c", "src":[6,6.52]});
        let before = json!({"segments":[a,b,c]});
        let rows = output_map(&before, 25.);
        assert_eq!(rows[1]["output"], json!([0.52, 1.04]));
        let span = focus_rows(&rows, &json!({"start":0.52, "end":1.04}))?;
        assert_eq!(span, vec![&rows[1]]);
        let point = focus_rows(&rows, &json!({"start":1.04}))?;
        assert_eq!(point, vec![&rows[2]]);
        assert!(
            focus_rows(&rows, &json!({"start":4}))
                .unwrap_err()
                .to_string()
                .contains("outside")
        );
        assert!(
            focus_rows(&rows, &json!({"segmentIds":["missing"]}))
                .unwrap_err()
                .to_string()
                .contains("Unknown")
        );
        let after = json!({"segments":[a,c]});
        assert_eq!(affected_segments(&before, &after, &[]), ["a", "c"]);
        Ok(())
    }
}
