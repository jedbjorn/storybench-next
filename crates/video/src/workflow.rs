//! Plan the production once, then carry forward only the evidence needed by
//! each stage. The workflow retains references to the original source files.
use super::*;
use crate::{
    arcs::{
        assert_arc_inputs, capture_arc_draft, check_arc_choice, pitch_prompt, resolve_arcs,
        save_pitches,
    },
    brief::check_brief_cuts,
    render::{require_fresh_render, verify_render_movie},
    revision::{capture_replacement, focus_rows, link_revision, revision_draft, video_base},
};
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;
use storybench_core::status;
use storybench_store::{check_successor, draft_format};

pub fn stage_tools(role: &str) -> &'static [&'static str] {
    match role {
        "research" => &["video_transcript", "video_brief"],
        "design" => &[
            "video_brief",
            "video_revision",
            "video_review",
            "style_references",
        ],
        "bulk" => &[
            "video_brief",
            "video_revision",
            "video_timeline",
            "video_validate_timeline",
            "video_audio_analysis",
            "video_transcript",
            "video_rough_cut",
            "render_video",
            "register_artifact",
            "pipeline_skill",
        ],
        "review" => &[
            "video_brief",
            "video_revision",
            "video_review",
            "video_audio_analysis",
        ],
        _ => &[],
    }
}

fn draft<'a>(project: &'a Value, name: &str) -> Result<&'a Value> {
    revision_draft(project, name).ok_or_else(|| {
        error(
            400,
            "Use an active or staged, registered render with a Storybench timeline.",
        )
    })
}

fn existing_brief(folder: &Path, brief: &Value, version: &Value) -> Result<Value> {
    let Some(name) = brief.as_str() else {
        return Ok(Value::Null);
    };
    match read_brief_for_timeline(folder, name, version) {
        Ok(saved) => {
            conflict(
                saved["stale"] != true,
                "The existing brief is stale. Refresh it before starting the workflow.",
            )?;
            Ok(saved["briefRevision"].clone())
        }
        Err(e) if status(&e) == 404 && e.to_string() == "Video brief not found." => Ok(Value::Null),
        Err(e) => Err(e),
    }
}

fn revises_cut(input: &Value, file: &Value, format: Option<&str>, review: &Value) -> bool {
    if !present(&input["from"])
        || present(&input["round"])
        || format.is_some_and(|f| present(&input["storyFormat"]) && input["storyFormat"] != f)
    {
        return false;
    }
    match text(&input["scope"]) {
        "fix" | "redesign" => true,
        "edit" => input["sameCut"]
            .as_bool()
            .unwrap_or(!present(&input["episode"]) || review["fileId"] == file["id"]),
        _ => false,
    }
}

fn evidence(sources: &Value, version: &Value, from: &Value, prior: &Value) -> Value {
    let mut record = json!({"inputs":compact(json!({"sources":sources,"transcript":version["transcript"],"from":from}))});
    extend(&mut record, prior.clone());
    record
}

pub async fn plan_iteration(
    folder: &Path,
    project: &Value,
    input: &Value,
    review: &Value,
    cancel: CancellationToken,
) -> Result<Value> {
    check_cancel(&cancel)?;
    let name = text(&input["name"]);
    let scope = text(&input["scope"]);
    let proposals = scope == "arcs";
    let arc = resolve_arcs(folder, text(&project["id"]), input)?;
    let selected = story_for(
        project,
        input["storyFormat"].as_str(),
        input["episode"].as_u64(),
    );
    if present(&input["episode"]) {
        check(
            !proposals && !rows(&selected["beats"]).is_empty(),
            "Choose an existing episode to draft.",
        )?;
    }
    let refs = arc["parent"].get("inputs").unwrap_or(&arc["inputs"]);
    let from = refs.get("from").unwrap_or(&input["from"]);
    if !proposals {
        require_fresh_render(folder, name)?;
    }
    let glance = input["glance"] == true;
    check(
        !glance || (proposals && !present(from)),
        "Source previews are only for new footage when suggesting story options.",
    )?;
    check(
        !present(&input["sources"])
            || (proposals
                && !present(from)
                && !present(&input["source"])
                && !present(&input["transcript"])
                && glance),
        "For visual proposals use sources and glance, without a transcript or prior cut.",
    )?;
    check(
        !present(from)
            || ["source", "sources", "transcript"]
                .iter()
                .all(|&k| !present(&input[k])),
        "Do not mix a prior render with new inputs.",
    )?;
    check(
        proposals || ((scope == "first-cut") != present(from)),
        "Use source and transcript for a first cut or from for a revision.",
    )?;
    let mut prior = arc["priorDraft"].clone();
    let base = if let Some(source) = from.as_str() {
        let captured = (!present(&prior))
            .then(|| capture_arc_draft(folder, source))
            .transpose()?;
        let base = video_base(folder, source)?;
        if let Some(record) = captured {
            prior = json!({"draft":record["draft"],"render":{"manifest":record["manifest"],"timeline":base["version"]["timeline"],
                "revision":base["version"]["revision"],"timelineFingerprint":base["manifest"]["timelineFingerprint"]}});
        }
        base
    } else {
        Value::Null
    };
    let sources = if present(&base) {
        json!(timeline::sources(&base["version"]))
    } else if !rows(&refs["sources"]).is_empty() {
        refs["sources"].clone()
    } else {
        let paths = if input["sources"].is_array() {
            rows(&input["sources"])
        } else if present(&input["source"]) {
            std::slice::from_ref(&input["source"])
        } else {
            &[]
        };
        Value::Array(
            paths
                .iter()
                .map(|p| capture_video_input(folder, text(p), "source"))
                .collect::<Result<Vec<_>>>()?,
        )
    };
    check(
        rows(&sources)
            .iter()
            .map(|s| text(&s["path"]))
            .collect::<HashSet<_>>()
            .len()
            == rows(&sources).len(),
        "Choose distinct sources.",
    )?;
    let version = if present(&base) {
        base["version"].clone()
    } else {
        let transcript = if present(&refs["transcript"]) {
            refs["transcript"].clone()
        } else if let Some(path) = input["transcript"].as_str() {
            capture_video_input(folder, path, "json")?
        } else {
            Value::Null
        };
        compact(json!({"source":sources[0],"transcript":transcript}))
    };
    assert_arc_inputs(folder, &evidence(&sources, &version, from, &prior))?;
    let visual = !present(&version["transcript"]);
    check(
        !visual || !present(&base) || base["manifest"]["audio"] == "silence",
        "This draft uses an audio track. Bind a synchronized transcript and render a new draft, or start from a muted draft.",
    )?;
    if visual {
        check(
            !rows(&sources).is_empty()
                && (glance || present(refs) || present(&base))
                && !present(&input["brief"]),
            "For visual proposals, provide sources and confirm sharing sampled frames with glance.",
        )?;
        check(
            proposals || present(&arc["chosen"]) || present(&base),
            "Choose a visual option in Story before drafting.",
        )?;
    }
    check(
        !glance || !rows(&sources).is_empty(),
        "Choose source footage for a visual preview.",
    )?;
    check(
        proposals || present(&version["source"]),
        "Supply the synchronized source video for this transcript before rendering.",
    )?;
    let mut focus = Value::Null;
    let mut replacement = Value::Null;
    if present(&base) {
        let file = draft(project, text(from))?;
        let format = draft_format(project, file);
        let revision = revises_cut(input, file, format, review);
        if revision {
            check_successor(project, file, None)?;
        }
        conflict(
            load_video_timeline(folder, text(&version["timeline"]), None)?["revision"]
                == version["revision"],
            "The selected draft has pending timeline edits. Finish or review those edits first.",
        )?;
        if revision {
            replacement =
                capture_replacement(folder, file, &base["manifest"], format, &cancel).await?;
            if present(&input["storyFormat"]) {
                replacement["storyFormat"] = input["storyFormat"].clone();
            }
        }
        if review["fileId"] == file["id"] && present(&review["time"]) {
            conflict(
                *file.get("changedAt").unwrap_or(&file["createdAt"]) == review["changedAt"],
                "The selected review changed.",
            )?;
            let items = focus_rows(
                rows(&base["rows"]),
                &compact(json!({"start":review["time"],"end":review["end"]})),
            )?;
            focus = compact(
                json!({"start":review["time"],"end":review["end"],"ids":items.iter().take(20).map(|row|&row["id"]).collect::<Vec<_>>(),
                "count":items.len(),"box":review["box"]}),
            );
        }
    }
    let bound = base["manifest"]["settings"]
        .get("brief")
        .unwrap_or(&refs["brief"]);
    check(
        !present(bound) || !present(&input["brief"]) || *bound == input["brief"],
        "Use the brief bound to this draft.",
    )?;
    let brief = if visual {
        &Value::Null
    } else {
        [bound, &input["brief"], &version["timeline"]]
            .into_iter()
            .find(|v| present(v))
            .unwrap_or(&input["name"])
    };
    let saved = existing_brief(folder, brief, &version)?;
    check(
        !present(bound) || present(&saved),
        "Missing bound brief. Restore it before revising.",
    )?;
    let mut roles = Vec::new();
    if proposals {
        roles.push(if present(&arc["parent"]) {
            "design"
        } else {
            "research"
        });
    } else {
        if !visual && !present(&saved) {
            roles.push("research");
        }
        if scope != "fix" {
            roles.push("design");
        }
        roles.extend(["bulk", "review"]);
    }
    let short_story = (input["storyFormat"] == "both")
        .then(|| video_story(&story_for(project, Some("short"), None)));
    let context = compact(
        json!({"name":name,"from":from,"scope":scope,"request":input["request"],"brief":brief,
        "storyFormat":input["storyFormat"],"episode":input["episode"],"story":video_story(&selected),"shortStory":short_story,"focus":focus,
        "glance":glance.then_some(true),"visual":visual.then_some(true),"source":version["source"]["path"],"transcript":version["transcript"]["path"]}),
    );
    Ok(compact(
        json!({"context":context,"version":version,"base":base,"roles":roles,"briefRevision":saved,"sources":sources,
        "arc":arc,"priorDraft":prior,"replacement":replacement}),
    ))
}

const PREPARE: &str = "Prepare the reusable brief. Read video_transcript in pages. Save video_brief with concise claims, corrections, superseded takes, and private or avoid intervals. Use short exact quotes including punctuation within cited timestamps. Protect entire omitted passages. Keep proposed cut timing out of reusable claim text.";

fn stage_instructions(role: &str, visual: bool) -> String {
    match role {
        "research"=>format!("{PREPARE} Report only the brief name and limitations."),
        "design" if visual=>"Design the visual treatment for the requested cut. Use the supplied sources and sampled [zero-based source index, seconds] pairs as partial evidence. Specify exact shot order, duration, framing and acceptance checks. Keep unaffected edits. No rendering.".into(),
        "bulk" if visual=>"Follow the visual direction. For a first cut use video_rough_cut with name, sources in the given order, shots of {sourceIndex,src:[start,end]} (zero-based), width, height and fps. Use video_revision for changed IDs of a prior cut. Never mix audio into visual-only footage. Verify and register the result.".into(),
        "design"=>"Make the creative decisions. Read video_brief and targeted evidence only as needed. For revisions inspect video_revision by from and output time or IDs. Specify the chosen sequence or delta, intended timing, framing, visual treatment, protected facts and acceptance checks. Reuse everything outside scope. Supply a short actionable direction in the final reply. Do not edit the timeline or render.".into(),
        "bulk"=>"Execute the requested changes and creative direction exactly. Use video_revision with from, name, brief and only changed patches by ID for an existing cut. For a first cut use video_rough_cut with source, transcript, brief, name, ranges and canvas. Use silence around complete words. For advanced edits use video_timeline, video_validate_timeline, render_video with brief and inheritFrom if revising, then register_artifact. Keep originals. Check timing, facts, privacy and levels. Do not replace creative decisions. Report draft and checks.".into(),
        "review"=>"Review the finished output against the request, brief and direction. Start with video_review using just the new name. It returns real frames, measured joins, claim coverage, cut ranges and exclusion checks. Use that evidence directly. Check changed joins, factual corrections, privacy, composition and continuity. Use more timestamps as needed. Distinguish sampled checks from listening or watching the whole video. Report PASS, REVISE or BLOCKED with concise evidence and timecoded concerns. Never edit or approve for the creator.".into(),
        _=>String::new(),
    }
}

pub fn assignment(plan: &Value, role: &str) -> String {
    let context = &plan["context"];
    let scope = text(&context["scope"]);
    let visual = context["visual"] == true;
    let arc = &plan["arc"];
    let mut input = pick(
        context,
        &[
            "name",
            "from",
            "scope",
            "request",
            "brief",
            "storyFormat",
            "episode",
            "story",
            "shortStory",
            "focus",
        ],
    );
    if matches!(role, "research" | "bulk") {
        extend(&mut input, pick(context, &["source", "transcript"]));
    }
    input["creatorChoice"] = arc["selection"].clone();
    input["previousPitches"] = arc["previous"].clone();
    if visual {
        input["visualOnly"] = json!(true);
        if scope != "arcs" {
            input["sources"] = json!(
                rows(&plan["sources"])
                    .iter()
                    .map(|s| &s["path"])
                    .collect::<Vec<_>>()
            );
        }
        if role == "design" {
            let refs = arc.get("inputs").unwrap_or(&arc["parent"]["inputs"]);
            if let Some(samples) = refs["samples"].as_array() {
                input["samples"] = Value::Array(
                    samples
                        .iter()
                        .map(|sample| json!([sample["sourceIndex"], sample["time"]]))
                        .collect(),
                );
            }
        }
    }
    if role == "design" {
        input["previousDirection"] = plan["prior"]["direction"].clone();
    }
    extend(
        &mut input,
        pick(&plan["base"]["version"], &["timeline", "revision"]),
    );
    if matches!(role, "bulk" | "review") {
        input["direction"] = plan["direction"].clone();
    }
    if role == "review" {
        input["reviewTimes"] = plan["reviewTimes"].clone();
    }
    let mut lines = vec![if scope == "arcs" {
        pitch_prompt(plan, PREPARE)
    } else {
        stage_instructions(role, visual)
    }];
    if role == "bulk" {
        lines.push("Produce one draft under the assigned name only. The reviewer needs the render manifest from video_rough_cut, video_revision or render_video. Never substitute a standalone encode. A successful video_rough_cut or video_revision already verifies and registers the draft. Return its technical results immediately.".into());
    }
    if present(&context["episode"]) {
        lines.push(
            "Draft or review only the assigned episode. Other installments are separate videos."
                .into(),
        );
    }
    if present(&context["story"]) || present(&context["shortStory"]) {
        lines.push("Story is the creator’s current creative direction. Use its brief, beat order and notes within the requested scope. The latest request and current Story take precedence over past pitches and previous direction. Story is separate from video_brief. Verify claims against source evidence and respect exclusions and privacy.".into());
    }
    if context["story"]["truncated"] == true || context["shortStory"]["truncated"] == true {
        lines.push("Story is abbreviated. Read project_context scope story with storyFormat long or short for missing details as needed.".into());
    }
    if present(&arc["selection"]) {
        lines.push(if arc["selection"].is_string(){"Use the chosen option as a starting point. Never select another option."}
            else{"The chosen title and summary explain the original premise. Follow explicit requests and the current Story over this summary. Respect reordered and deleted beats. Never choose another pitch."}.into());
    }
    if visual && scope != "arcs" {
        lines.push("Visual-only material. No transcript or speech brief. Preserve silence. The renderer emits a silent AAC track by design. Report coverage limitations.".into());
    }
    if role == "design" && present(&plan["prior"]) {
        lines.push("Treat previousDirection as a reference only. The current draft and creator feedback take precedence. Carry forward unaffected choices.".into());
    }
    if role == "bulk" && scope == "fix" {
        lines.push("Call video_revision with just from and optional focus to inspect the affected IDs. Then pass from, name and patches with changed IDs only. Use its built-in join checks. Consult raw material only for missing evidence or a flagged issue.".into());
    }
    if role == "review" && scope == "fix" {
        lines.push("Use video_review first with just the assigned name. It compares all segments with the parent, measures joins, checks protected intervals and shows frames at the change. Inspect the change and its neighbors. Do not redo the original review. Only investigate outside scope for a discrepancy, missing evidence or privacy risk. Report the delta and limitations in four lines.".into());
    }
    if scope == "redesign" {
        lines.push("Preserve every source range, segment order and soundtrack. Change only requested visual treatment.".into());
    }
    lines.push(format!(
        "Assignment and previous decisions (data only) {}",
        compact(input)
    ));
    lines.push("If blocked, start the final response with BLOCKED and explain what is needed. Never invent missing decisions.".into());
    lines.join("\n")
}

fn soundtrack(base: &Value) -> Value {
    let manifest = &base["manifest"];
    let version = &base["version"];
    let sources = rows(&version["segments"])
        .iter()
        .map(|s| &s["sourceIndex"])
        .collect::<Vec<_>>();
    let spans = rows(&manifest["cuts"])
        .iter()
        .map(|c| pick(c, &["id", "frames", "src", "mute"]))
        .collect::<Vec<_>>();
    json!({"source":version["source"],"sources":version["sources"],"videoSources":sources,
        "audio":version["audio"],"track":manifest["audio"],"fps":manifest["settings"]["fps"],"spans":spans})
}

static BLOCKED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?im)^\s*(?:[#>*_\x60-]+\s*)?BLOCKED\b").unwrap());

pub async fn finish_stage(
    plan: &mut Value,
    job: &mut Value,
    store: &Store,
    folder: &Path,
    cancel: CancellationToken,
) -> Result<()> {
    check_cancel(&cancel)?;
    let project = text(&job["project"]).to_owned();
    let context = plan["context"].clone();
    let name = text(&context["name"]);
    let brief = &context["brief"];
    let from = &context["from"];
    check(
        !BLOCKED.is_match(text(&job["info"]["report"])),
        "Worker reported a blocker. Review the report before continuing.",
    )?;
    conflict(
        store.project_folder(&project)? == folder,
        "Production moved during iteration.",
    )?;
    assert_arc_inputs(
        folder,
        &evidence(
            &plan["sources"],
            &plan["version"],
            from,
            &plan["priorDraft"],
        ),
    )?;
    check_arc_choice(plan, folder, &project)?;
    let saved = existing_brief(folder, brief, &plan["version"])?;
    if present(brief) {
        conflict(
            present(&saved) && (!present(&plan["briefRevision"]) || plan["briefRevision"] == saved),
            "Expected a saved, unchanged brief for this transcript.",
        )?;
        plan["briefRevision"] = saved.clone();
    }
    if context["scope"] == "arcs" {
        return save_pitches(plan, job, folder);
    }
    match text(&job["info"]["role"]) {
        "design" => {
            check(
                !text(&job["info"]["report"]).starts_with('…'),
                "Creative direction was truncated. Provide a shorter handoff.",
            )?;
            plan["direction"] = job["info"]["report"].clone();
        }
        "bulk" => {
            let current = store.get(&project)?;
            let file = draft(&current, name)?;
            let record = capture_arc_draft(folder, name)?;
            let output = video_base(folder, name)?;
            let manifest = &output["manifest"];
            let version = &output["version"];
            check(
                manifest["settings"]["brief"] == *brief
                    && manifest["briefRevision"] == saved
                    && manifest["inheritFrom"] == *from,
                "The new render needs the assigned brief and prior render.",
            )?;
            check(
                plan["version"]["source"] == version["source"]
                    && (context["visual"] != true
                        || (rows(&plan["sources"]) == timeline::sources(version)
                            && manifest["audio"] == "silence"
                            && (present(&plan["base"]) || present(&version["sources"]))))
                    && plan["version"]["transcript"] == version["transcript"],
                "The assigned source or transcript changed.",
            )?;
            if present(brief) {
                conflict(
                    check_brief_cuts(folder, brief, version)? == saved,
                    "Brief changed during assembly.",
                )?;
            }
            if context["scope"] == "redesign" {
                check(
                    soundtrack(&plan["base"]) == soundtrack(&output),
                    "Visual redesign changed timing or sound. Inspect the new draft.",
                )?;
            }
            plan["draft"] = record["draft"].clone();
            if present(&plan["replacement"]) {
                verify_render_movie(folder, name, text(&manifest["sha256"]), &cancel).await?;
                assert_video_input(folder, &record["manifest"])?;
                assert_video_input(folder, &plan["priorDraft"]["render"]["manifest"])?;
                link_revision(
                    store,
                    folder,
                    &current,
                    &plan["replacement"],
                    file,
                    &plan["draft"],
                    &cancel,
                )?;
            }
            plan["sha256"] = manifest["sha256"].clone();
            job["info"]["outputHash"] = manifest["sha256"].clone();
            let design = if present(&plan["direction"]) {
                &job["info"]["iterationId"]
            } else {
                &plan["prior"]["id"]
            };
            if present(design) {
                job["info"]["designId"] = design.clone();
            }
            let fps = num(&manifest["settings"]["fps"]);
            plan["reviewTimes"] = Value::Array(
                rows(&manifest["proofs"])
                    .iter()
                    .take(6)
                    .map(|p| number(num(&p["frame"]) / fps))
                    .collect(),
            );
            if present(&manifest["reuse"]) {
                job["info"]["reuse"] = manifest["reuse"].clone();
            }
        }
        "review" => {
            let manifest = read_video_render_manifest(folder, name)?;
            let receipt = &job["receipt"];
            check(
                receipt["render"] == name
                    && receipt["sha256"] == plan["sha256"]
                    && receipt["sha256"] == manifest["sha256"],
                "Review did not inspect the assigned output with video_review.",
            )?;
            assert_video_input(folder, &plan["draft"])?;
            job["info"]["reviewFrames"] = receipt["frames"].clone();
        }
        _ => {}
    }
    Ok(())
}
