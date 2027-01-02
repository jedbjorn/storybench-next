use std::{collections::HashSet, path::Path};

use serde_json::{Value, json};
use storybench_core::{Result, error};

use crate::{
    check, conflict, extend, has_authored_beats, pick, remove, rows, story_for, text, uint,
};

use super::{
    ARC_TEMPLATE, arc_index,
    choice::{chosen_indexes, option_for_episode},
    equal, read_arc_state, save_arc_round,
    store::render_documents,
};

fn samples(value: &Value) -> Vec<&Value> {
    match value {
        Value::Array(entries) => entries.iter().collect(),
        Value::Object(entries) => entries.values().collect(),
        _ => Vec::new(),
    }
}

fn paths(inputs: &Value) -> Value {
    let mut public = inputs.clone();
    for field in ["sources", "transcript", "samples"] {
        remove(&mut public, field);
    }
    public["sources"] = json!(
        rows(&inputs["sources"])
            .iter()
            .map(|r| &r["path"])
            .collect::<Vec<_>>()
    );
    if let Some(path) = inputs["transcript"].get("path") {
        public["transcript"] = path.clone();
    }
    if let Some(samples) = inputs["samples"].as_array() {
        public["sampleCount"] = json!(samples.len());
        public["sampledSources"] = json!(
            samples
                .iter()
                .map(|s| uint(&s["sourceIndex"]))
                .collect::<HashSet<_>>()
                .len()
        );
    }
    public
}

pub fn browser_arcs(state: &Value, project: &Value) -> Result<Value> {
    let mut public = state.clone();
    if state["round"].is_null() {
        return Ok(public);
    }
    let round = &mut public["round"];
    remove(round, "draft");
    remove(round, "render");
    round["inputs"] = paths(&round["inputs"]);
    if !project.is_null() {
        let project = story_for(project, state["storyFormat"].as_str(), None);
        public["story"] = json!({
            "revision": project["revision"],
            "count": rows(&project["beats"]).len(),
            "hasAuthoredBeats": has_authored_beats(&project),
        });
    }
    Ok(public)
}

fn titles(round: &Value) -> Vec<Value> {
    rows(&round["documents"])
        .iter()
        .enumerate()
        .map(|(index, doc)| {
            let mut row = json!({"index": index});
            extend(&mut row, pick(doc, &["title", "summary", "path"]));
            row
        })
        .collect()
}

fn arc_result(state: &Value, index: Option<usize>) -> Result<Value> {
    let mut result = pick(state, &["revision", "chosen", "dismissed"]);
    let round = &state["round"];
    result["round"] = round["id"].clone();
    if round.is_null() {
        return Ok(result);
    }
    result["name"] = round["name"].clone();
    result["inputs"] = paths(&round["inputs"]);
    extend(&mut result, pick(round, &["stale", "reason"]));
    result["options"] = json!(titles(round));
    if let Some(index) = index {
        let doc = rows(&round["documents"])
            .get(index)
            .ok_or_else(|| error(400, "Choose an available proposal index."))?;
        result["markdown"] = doc["markdown"].clone();
    }
    Ok(result)
}

fn ready(state: &Value) -> Result<&Value> {
    let round = &state["round"];
    check(!round.is_null(), "Create a round of proposals first.")?;
    conflict(
        round["stale"] != true,
        round["reason"]
            .as_str()
            .unwrap_or("The inputs changed. Make new proposals."),
    )?;
    Ok(round)
}

pub fn submit_pitches(job: &mut Value, input: &Value) -> Result<Value> {
    let plan = &job["plan"];
    let context = &plan["context"];
    if context["scope"] != "arcs"
        || job["info"]["started"].is_null()
        || job["info"]["started"] == false
        || job["finished"] == true
        || job["aborted"] == true
        || job["controller"]["signal"]["aborted"] == true
    {
        return Err(error(
            403,
            "Only the active proposal worker can submit pitches.",
        ));
    }
    let format = context["storyFormat"].as_str();
    let both = format == Some("both");
    let documents = &input["documents"];
    let short = &input["shortDocuments"];
    check(
        input.get("storyFormat").is_none()
            && if both {
                rows(short).len() == 3
            } else {
                input.get("shortDocuments").is_none()
            },
        "For both formats, submit long plans in documents and three shorts plans in shortDocuments. For one format use documents only.",
    )?;
    if format.is_some() && plan["arc"]["parent"].is_null() {
        check(
            rows(documents).len() == 3,
            "Submit three distinct options per format.",
        )?;
    }
    check(
        (2..=3).contains(&rows(documents).len())
            && input["round"].is_null()
            && input.get("index").is_none()
            && input.get("baseRevision").is_none(),
        "Submit two or three distinct Markdown documents together.",
    )?;

    let rendered = render_documents(documents, true)?;
    let shorts = if both {
        Some(render_documents(short, true)?)
    } else {
        None
    };
    let mut result = json!({});
    if let Some(shorts) = shorts {
        job["shortPitches"] = json!(shorts.iter().map(|d| &d["markdown"]).collect::<Vec<_>>());
        result["validatedShorts"] = json!(shorts.iter().map(|d| &d["title"]).collect::<Vec<_>>());
    } else {
        remove(job, "shortPitches");
    }
    job["pitches"] = json!(rendered.iter().map(|d| &d["markdown"]).collect::<Vec<_>>());
    result["validated"] = json!(rendered.iter().map(|d| &d["title"]).collect::<Vec<_>>());
    result["instruction"] =
        json!("Finish with a short report. Storybench will save the round when this job succeeds.");
    Ok(result)
}

pub fn discuss_arcs(owner: &mut Value, input: &Value) -> Result<Value> {
    let project_id = text(&input["projectId"]);
    let round = input["round"].as_str();
    let index = input["index"]
        .as_u64()
        .and_then(|i| usize::try_from(i).ok());
    let format = input["storyFormat"]
        .as_str()
        .or_else(|| owner["storyFormat"].as_str());
    check(
        input.get("shortDocuments").is_none() && format != Some("both"),
        "Read or refine one format at a time.",
    )?;
    let cwd = Path::new(text(&owner["cwd"]));
    let state = read_arc_state(cwd, project_id, round, format)?;
    let Some(documents) = input.get("documents") else {
        check(
            input.get("baseRevision").is_none(),
            "Send baseRevision only when saving a revision.",
        )?;
        return arc_result(&state, index);
    };
    conflict(
        rows(&owner["workers"]).is_empty() && owner["revisedArcs"].is_null(),
        "Discuss the current options first. Save revisions in a fresh turn.",
    )?;
    let slides = owner["mode"] == "slides";
    let first_deck = slides && round.is_none();
    conflict(
        (first_deck || round.is_some())
            && input["baseRevision"] == state["revision"]
            && index.is_none(),
        if first_deck {
            "Supply the current baseRevision and a new documents array."
        } else {
            "Supply the current parent round, baseRevision and a new documents array."
        },
    )?;
    let mut next = json!({
        "name": "Deck options",
        "model": owner["model"].as_str().filter(|s| !s.is_empty()).unwrap_or_else(|| text(&owner["provider"])),
        "baseRevision": input["baseRevision"],
        "inputs": {"kind": "slides", "sources": []},
        "documents": documents,
    });
    if let Some(format) = format {
        next["storyFormat"] = json!(format);
    }
    if first_deck {
        check(
            rows(documents).len() >= 2,
            "Submit two or three distinct deck options together.",
        )?;
    } else {
        let parent = ready(&state)?;
        check(
            (parent["inputs"]["kind"] == "slides") == slides,
            "Propose fresh options for this production format.",
        )?;
        extend(
            &mut next,
            pick(parent, &["name", "inputs", "draft", "render"]),
        );
        next["parent"] = parent["id"].clone();
    }
    let saved = save_arc_round(cwd, project_id, &next, None)?;
    owner["revisedArcs"] = saved["round"]["id"].clone();
    owner["version"] = json!(uint(&owner["version"]) + 1);
    let mut result = arc_result(&saved, None)?;
    result["instruction"] =
        json!("Invite the creator to review Proposed options in Story. Stop before drafting.");
    Ok(result)
}

pub fn arc_context(
    folder: &Path,
    project_id: &str,
    view: &Value,
    format: Option<&str>,
) -> Result<Value> {
    let history = arc_index(folder, project_id, format)?;
    let rounds = rows(&history["rounds"]);
    if !view.is_null() {
        conflict(
            view["revision"] == history["revision"]
                && view["index"].as_u64().is_some_and(|index| {
                    rounds
                        .iter()
                        .any(|r| r["id"] == view["round"] && index < uint(&r["count"]))
                }),
            "The proposal changed. Refresh Story before sending.",
        )?;
    }
    if (history["dismissed"] == true && view.is_null()) || rounds.is_empty() {
        return Ok(Value::Null);
    }
    let mut result = pick(&history, &["revision", "chosen", "dismissed"]);
    result["latest"] = rounds[0]["id"].clone();
    if !view.is_null() {
        result["viewed"] = view["round"].clone();
        result["index"] = view["index"].clone();
    }
    Ok(result)
}

pub fn resolve_arcs(folder: &Path, project_id: &str, input: &Value) -> Result<Value> {
    let proposals = input["scope"] == "arcs";
    let format = input["storyFormat"].as_str();
    let round = input["round"].as_str();
    let escalate = input["escalate"] == true;
    check(
        format != Some("both") || (proposals && round.is_none()),
        "Choose one format for revisions or drafts.",
    )?;
    let history = arc_index(folder, project_id, format)?;
    check(
        !escalate || (proposals && round.is_some()),
        "Escalate only an existing proposal round.",
    )?;
    if proposals {
        return resolve_proposals(folder, project_id, input, &history, format, round);
    }
    if let Some(id) = round {
        conflict(
            history["chosen"]["round"] == id,
            "Choose that option in Story before drafting.",
        )?;
    }
    if rows(&history["rounds"]).is_empty() || history["dismissed"] == true {
        return Ok(json!({}));
    }
    let chosen = &history["chosen"];
    let state = read_arc_state(
        folder,
        project_id,
        round.or_else(|| chosen["round"].as_str()),
        format,
    )?;
    let refs = &state["round"]["inputs"];
    if refs["kind"] == "slides" {
        check(
            round.is_none(),
            "Deck options cannot provide footage. Supply video sources.",
        )?;
        return Ok(json!({}));
    }
    let sources = rows(&refs["sources"]);
    let matches = if let Some(from) = input["from"].as_str() {
        refs["from"] == from
    } else {
        input["transcript"]
            .as_str()
            .is_some_and(|p| refs["transcript"]["path"] == p)
            || std::iter::once(&input["source"])
                .chain(rows(&input["sources"]))
                .filter_map(Value::as_str)
                .any(|path| sources.iter().any(|source| source["path"] == path))
    };
    if round.is_none() && !matches {
        return Ok(json!({}));
    }
    conflict(
        !chosen.is_null(),
        "Review Proposed options in Story. Choose one or dismiss the round before drafting.",
    )?;
    let selected = ready(&state)?;
    let mut docs = chosen_indexes(chosen)
        .iter()
        .map(|&i| &selected["documents"][i])
        .collect::<Vec<_>>();
    if let Some(episode) = input["episode"].as_u64().filter(|&n| n > 0)
        && let Some(own) = option_for_episode(&docs, episode)
    {
        docs = vec![own];
    }
    let from = refs["from"].is_string();
    let scope = text(&input["scope"]);
    check(
        scope == if from { "edit" } else { "first-cut" }
            || (round.is_none() && from && matches!(scope, "fix" | "redesign")),
        if from {
            "Use edit with the chosen option."
        } else {
            "Use first-cut with the chosen option."
        },
    )?;
    check(
        input["from"].is_null() || input["from"] == refs["from"],
        "The prior draft differs from this option.",
    )?;
    check(
        input["brief"].is_null() || input["brief"] == refs["brief"],
        "Use the brief saved with this option.",
    )?;
    check(
        input["transcript"].is_null() || input["transcript"] == refs["transcript"]["path"],
        "The transcript differs from this option.",
    )?;
    check(
        input["sources"].is_null()
            && (input["source"].is_null()
                || sources.is_empty()
                || (sources.len() == 1 && sources[0]["path"] == input["source"])),
        "Use the footage saved with this option.",
    )?;
    let join = |field: &str, separator: &str| {
        docs.iter()
            .map(|d| text(&d[field]))
            .collect::<Vec<_>>()
            .join(separator)
    };
    let selection = if history["storyMode"].is_string() {
        json!({"title": join("title", " + "), "summary": join("summary", "\n\n")})
    } else {
        json!(join("markdown", "\n\n"))
    };
    let mut result = json!({"baseRevision": history["revision"], "chosen": chosen, "inputs": refs, "selection": selection});
    with_prior_draft(&mut result, selected);
    Ok(result)
}

fn resolve_proposals(
    folder: &Path,
    project_id: &str,
    input: &Value,
    history: &Value,
    format: Option<&str>,
    round: Option<&str>,
) -> Result<Value> {
    check(
        round.is_none() || input["escalate"] == true,
        "Use video_arcs for a chat revision. Only escalate a round by request.",
    )?;
    let mut result = json!({"baseRevision": history["revision"]});
    if round.is_none() {
        if format == Some("both") {
            result["shortRevision"] =
                arc_index(folder, project_id, Some("short"))?["revision"].clone();
        }
        return Ok(result);
    }
    check(
        ["from", "source", "sources", "transcript", "brief"]
            .iter()
            .all(|&key| input[key].is_null())
            && (input["glance"].is_null() || input["glance"] == false),
        "An escalation uses only the saved evidence for its parent round.",
    )?;
    let state = read_arc_state(folder, project_id, round, format)?;
    let parent = ready(&state)?;
    check(
        parent["inputs"]["kind"] != "slides",
        "Choose video evidence for a new proposal round.",
    )?;
    result["parent"] = parent.clone();
    result["previous"] = json!(
        titles(parent)
            .iter()
            .map(|v| pick(v, &["title", "summary"]))
            .collect::<Vec<_>>()
    );
    with_prior_draft(&mut result, parent);
    Ok(result)
}

fn with_prior_draft(result: &mut Value, round: &Value) {
    if round.get("draft").is_some() {
        result["priorDraft"] = pick(round, &["draft", "render"]);
    }
}

pub fn check_arc_choice(plan: &Value, folder: &Path, project_id: &str) -> Result<()> {
    let arc = &plan["arc"];
    if arc["chosen"].is_null() {
        return Ok(());
    }
    let state = read_arc_state(
        folder,
        project_id,
        arc["chosen"]["round"].as_str(),
        plan["context"]["storyFormat"].as_str(),
    )?;
    conflict(
        state["revision"] == arc["baseRevision"] && equal(&state["chosen"], &arc["chosen"]),
        "The creator changed the selected option. Review it before continuing.",
    )?;
    ready(&state)?;
    Ok(())
}

pub fn pitch_prompt(plan: &Value, prepare: &str) -> String {
    let context = &plan["context"];
    let arc = &plan["arc"];
    let story_format = context["storyFormat"].as_str();
    let scoped_evidence;
    let first = if arc["parent"].is_object() {
        "Offer fresh alternatives to the saved pitches, using the supplied summaries, current Story and saved brief if available. Do not fetch raw material."
    } else if context["visual"] == true && context["from"].is_string() {
        "Review only the selected draft with video_review. Use its verified cuts, observations and timecodes. Avoid unsupported assumptions."
    } else if context["transcript"].is_null() {
        "Call video_scout with preview true for one overview. If needed, use one focused grid page. Use numbered cells, file names and source times. These visual-only drafts will be muted. Be candid about unseen footage. Do not infer dialogue, causality or continuous action from snapshots."
    } else {
        let brief = if plan["briefRevision"].is_null() {
            prepare
        } else {
            "Read the saved video_brief. Reuse it unchanged. Only fetch missing transcript evidence."
        };
        let glance = if context["glance"] == true {
            "After saving the brief, call video_glance once. Describe only what the sampled frames support."
        } else {
            "Use transcript evidence only. Do not fetch frames."
        };
        scoped_evidence = format!("{brief} {glance}");
        &scoped_evidence
    };
    let format_prompt;
    let second = if story_format == Some("both") {
        "Submit one video_arcs call with three long video plans in documents and three companion shorts series plans in shortDocuments. Story is the long plan and shortStory is the shorts plan. Coordinate them but allow the creator to mix choices."
    } else {
        let count = if story_format.is_some() && arc["parent"].is_null() {
            "three"
        } else {
            "two or three"
        };
        let format = if story_format == Some("short") {
            "shorts series plans."
        } else {
            "long video plans."
        };
        format_prompt = format!("Use video_arcs documents for {count} distinct {format}");
        &format_prompt
    };
    [
        first, second,
        "Pitch distinct story arcs. Each option is a complete plan. For multiple videos repeat the entire ## Open, ## Beats, ## Close sequence once per episode or short between one ## TLDR Summary and one ## Why this arc. Give each its own hook, progression, payoff and source times. Keep shorts self-contained. One short document per pitch, max 6000 characters each. Use these exact headings, 2–8 actual list items for beats and no links or HTML. Replace the example text. Ground beats in source times. Explain the trade-off, evidence and uncertainties. Respect omissions. Never choose for the creator, edit, or render.",
        ARC_TEMPLATE,
        "A successful video_arcs response is required. Then finish with a short report.",
    ].join("\n")
}

fn report(round: &Value, limit: usize) -> String {
    let text = rows(&round["documents"])
        .iter()
        .enumerate()
        .map(|(i, doc)| {
            format!(
                "{}. {} — {}",
                (b'A' + i as u8) as char,
                text(&doc["title"]),
                text(&doc["summary"])
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    String::from_utf16_lossy(&text.encode_utf16().take(limit).collect::<Vec<_>>())
}

pub fn save_pitches(plan: &mut Value, job: &mut Value, folder: &Path) -> Result<()> {
    check(
        job["pitches"].is_array(),
        "The worker must submit checked Markdown with video_arcs before finishing.",
    )?;
    let context = &plan["context"];
    let arc = &plan["arc"];
    let format = context["storyFormat"].as_str();
    let short = job.get("shortPitches");
    check(
        format != Some("both") || short.is_some_and(|v| rows(v).len() == 3),
        "Submit both sets of options before finishing.",
    )?;
    let samples = samples(&job["samples"]);
    if context["visual"] == true && arc["parent"].is_null() && context["from"].is_null() {
        check(
            !samples.is_empty(),
            "Inspect at least one approved preview with video_scout before pitching.",
        )?;
    }
    let inputs = if let Some(inputs) = arc["parent"].get("inputs") {
        inputs.clone()
    } else {
        let mut inputs = pick(plan, &["sources", "briefRevision"]);
        extend(&mut inputs, pick(&plan["version"], &["transcript"]));
        extend(&mut inputs, pick(context, &["brief", "from"]));
        if !samples.is_empty() {
            inputs["samples"] = json!(samples);
        }
        inputs
    };
    let mut next = json!({
        "baseRevision": arc["baseRevision"], "inputs": inputs, "name": context["name"],
        "model": job["info"]["model"], "documents": job["pitches"],
    });
    if let Some(format) = format {
        next["storyFormat"] = json!(if format == "both" { "long" } else { format });
    }
    if let Some(id) = arc["parent"].get("id") {
        next["parent"] = id.clone();
    }
    extend(&mut next, pick(&plan["priorDraft"], &["draft", "render"]));
    // Plans are carried in JSON through chat and video. Optional values created by
    // either caller may be explicit null the way an absent JS property serialized.
    for key in ["transcript", "brief", "briefRevision", "from"] {
        if next["inputs"][key].is_null() {
            remove(&mut next["inputs"], key);
        }
    }
    let companion =
        short.map(|docs| json!({"baseRevision": arc["shortRevision"], "documents": docs}));
    let state = save_arc_round(folder, text(&job["project"]), &next, companion.as_ref())?;
    job["info"]["arcRound"] = state["round"]["id"].clone();
    job["info"]["report"] = if state["companion"].is_null() {
        json!(report(&state["round"], 2000))
    } else {
        json!(format!(
            "Long videos\n{}\nShorts\n{}",
            report(&state["round"], 950),
            report(&state["companion"]["round"], 950)
        ))
    };
    remove(job, "shortPitches");
    remove(job, "pitches");
    Ok(())
}
