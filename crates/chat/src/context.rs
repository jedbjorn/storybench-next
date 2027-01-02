use super::*;
use prompts::*;
use storybench_store::{
    HTML_GUIDANCE, RETIRED_SHORTS_GUIDANCE, feedback_prompt, html_info, project_guidance,
    release_info, templates,
};
use storybench_video::{arcs::arc_context, story_for, video_story};

fn identifier(value: &Value) -> bool {
    (1..=128).contains(&len(value.s()))
}
pub fn validate_frame(v: &Value) -> bool {
    if !v.fields(&[
        "fileId",
        "changedAt",
        "time",
        "end",
        "slide",
        "slideKey",
        "stage",
        "stageLabel",
        "box",
    ]) || !identifier(&v["fileId"])
        || !v["changedAt"].is_string()
        || len(v["changedAt"].s()) > 64
    {
        return false;
    }
    for key in ["time", "end"] {
        if v.has(key) && !v[key].as_f64().is_some_and(|n| (0.0..=1e8).contains(&n)) {
            return false;
        }
    }
    for key in ["slide", "stage"] {
        if v.has(key) && v[key].n() <= 0 {
            return false;
        }
    }
    for key in ["slideKey", "stageLabel"] {
        if v.has(key) && (!v[key].is_string() || len(v[key].s()) > 512) {
            return false;
        }
    }
    if let Some(b) = v.get("box") {
        if !b.fields(&["x", "y", "w", "h"]) {
            return false;
        }
        for (start, size) in [("x", "w"), ("y", "h")] {
            let (Some(a), Some(w)) = (b[start].as_f64(), b[size].as_f64()) else {
                return false;
            };
            if !(0.0..=1.).contains(&a) || w <= 0. || w > 1. || a + w > 1.00001 {
                return false;
            }
        }
    }
    true
}
fn validate_view(view: &Value) -> bool {
    let arc = &view["arc"];
    view.fields(&[
        "mode",
        "page",
        "episode",
        "storyFormat",
        "propose",
        "arc",
        "beatId",
        "files",
        "publishing",
        "review",
        "noteId",
    ]) && matches!(view["mode"].s(), "slides" | "video")
        && matches!(
            view["page"].s(),
            "arcs"
                | "story"
                | "assets"
                | "options"
                | "review"
                | "release"
                | "direction"
                | "history"
        )
        && (!view.has("episode") || view["episode"].n() > 0)
        && (!view.has("storyFormat")
            || matches!(view["storyFormat"].s(), "long" | "short" | "both"))
        && ["propose", "publishing"]
            .iter()
            .all(|key| !view.has(key) || view[*key] == true)
        && (!view.has("arc")
            || (arc.fields(&["round", "index", "revision"])
                && uuid_ok(arc["round"].s())
                && arc["index"].as_u64().is_some_and(|n| n <= 2)
                && usage::count(&arc["revision"]).is_some()))
        && ["beatId", "noteId"]
            .iter()
            .all(|k| !view.has(k) || identifier(&view[*k]))
        && (!view.has("files")
            || (view["files"].is_array()
                && view["files"].rows().len() <= 40
                && view["files"].rows().iter().all(identifier)))
        && (!view.has("review") || validate_frame(&view["review"]))
}
pub(super) fn thumbnail_instructions(connected: bool, publishing: bool) -> String {
    match (connected, publishing) {
        (false, false) => String::new(),
        (true, false) => format!(
            "{CANVA} {BOARD} Use Canva for other work only on creator request. Never publish."
        ),
        (false, true) => format!("{LOCAL}{NATIVE}"),
        (true, true) => [
            CANVA,
            BOARD,
            CANVA_OPT,
            CANVA_SETUP,
            CANVA_LINK,
            CANVA_PREVIEWS,
        ]
        .join("\n"),
    }
}
pub(super) fn routing_prompt(summary: &Value, mode: &str) -> String {
    let roles: Vec<_> = summary["roles"]
        .rows()
        .iter()
        .filter(|r| r["id"] != "lead")
        .map(|r| r.only(&["id", "label"]))
        .collect();
    let data = json!({"preset":summary["preset"],"limit":8,"roles":roles});
    let routing = if mode == "video" {
        VIDEO_ROUTE
    } else {
        SLIDE_ROUTE
    };
    format!("\nStorybench delegation {data}{routing}{DELEGATE}{WORKER_NOTICE}{ROUTE_END}")
}
pub(super) fn proposing(view: &Value) -> bool {
    view["page"] == "arcs" || view["arc"].yes() || view["propose"] == true
}
pub(super) fn same_scope(a: &Value, b: &Value) -> bool {
    a["mode"] == b["mode"]
        && proposing(a) == proposing(b)
        && (a["storyFormat"] == "short") == (b["storyFormat"] == "short")
}

pub(super) struct Handoff {
    pub brief: String,
    pub label: String,
    pub review: Value,
}
impl Chat {
    pub(super) async fn direction(&self, cwd: &Path, project: &str) -> Value {
        self.0
            .host
            .call("posture-context", json!({"folder":cwd,"projectId":project}))
            .await
            .unwrap_or_else(|_| json!({"unavailable":true}))
    }
    pub(super) async fn handoff(
        &self,
        p: &Value,
        cwd: &Path,
        view: &Value,
        admin: bool,
    ) -> Result<Handoff> {
        if admin {
            let data = self
                .0
                .host
                .call("admin-handoff", json!({"project":p,"surface":view}))
                .await?;
            return Ok(Handoff {
                label: data["label"].s().into(),
                brief: data["brief"].s().into(),
                review: Value::Null,
            });
        }
        require(validate_view(view), VIEW_ERROR)?;
        let mode = view["mode"].s();
        let page = view["page"].s();
        let is_story = matches!(page, "story" | "arcs");
        let proposing = proposing(view);
        require(
            !p["projectOnly"].yes() && (!p["fixedMode"].yes() || mode == p["mode"].s()),
            "Open the production to start a chat.",
        )?;
        let format = view["storyFormat"].as_str();
        let both = format == Some("both");
        require(
            format.is_none()
                || (mode == "video"
                    && page == "story"
                    && (!both
                        || (view["propose"] == true && !view.has("arc") && !view.has("beatId")))),
            "Choose a video Story format.",
        )?;
        let selected = story_for(p, format, view["episode"].as_u64());
        if view.has("episode") {
            require(
                mode == "video"
                    && page == "story"
                    && !proposing
                    && !selected["beats"].rows().is_empty(),
                "Choose a current video in Story.",
            )?
        }
        let story = video_story(&selected);
        let mut ctx = json!({"projectId":p["id"],"production":p["name"]});
        ctx.merge(view.only(&["storyFormat", "episode"]));
        if both {
            ctx["shortStory"] = json!({"beatCount":p["shortBeats"].rows().len(),"read":"project_context scope story with storyFormat short"})
        }
        ctx.merge(project_guidance(p, cwd));
        if p["productionName"].yes() {
            ctx["project"] = p["productionName"].clone()
        }
        ctx.merge(json!({"revision":p["revision"],"mode":mode,"page":page,"folder":cwd}));
        ctx.set("creativeDirection", self.direction(cwd, p["id"].s()).await);
        if story.yes() {
            ctx["story"] = if is_story && len(&story.to_string()) <= 1800 {
                story
            } else {
                json!({"beatCount":selected["beats"].rows().len(),"read":"project_context scope story"})
            }
        }
        let mut labels = vec![
            match format {
                Some("short") => "Shorts",
                Some("both") => "Long videos and shorts",
                _ if mode == "video" => "Video",
                _ => "Slides",
            }
            .to_owned(),
        ];
        require(
            !view.has("arc") && !view.has("propose") || is_story,
            "Open Story to discuss a proposal.",
        )?;
        if mode == "video" || is_story {
            ctx.set("arcs", arc_context(cwd, p["id"].s(), &view["arc"], format)?);
            if both {
                ctx.set(
                    "shortArcs",
                    arc_context(cwd, p["id"].s(), &Value::Null, Some("short"))?,
                )
            }
            if view.has("arc") {
                labels.push(format!(
                    "Option {}",
                    (b'A' + view["arc"]["index"].n() as u8) as char
                ))
            }
        }
        if let Some(beat) = view.get("beatId") {
            let found = selected["beats"]
                .rows()
                .iter()
                .find(|b| b["id"] == *beat && page == "story")
                .ok_or_else(|| error(400, "This beat has changed. Refresh Storybench."))?;
            ctx["beat"] = found.only(&["id", "title", "episode"]);
            labels.push(found["title"].s().into());
        }
        let publishing = view["publishing"] == true;
        let ids = view["files"].rows();
        if publishing {
            require(
                page == "release" && mode == "video" && !ids.is_empty(),
                "Choose a staged video.",
            )?;
            require(
                ids.iter().map(Json::s).collect::<HashSet<_>>().len() == ids.len(),
                "Choose each staged video only once.",
            )?;
        }
        if !ids.is_empty() {
            let mut selected = vec![];
            for id in ids {
                let file = p["files"]
                    .rows()
                    .iter()
                    .find(|f| f["id"] == *id)
                    .ok_or_else(|| error(400, "A selected file is missing. Refresh Storybench."))?;
                let release = release_info(file).unwrap_or_default();
                if publishing {
                    check(
                        file["mode"] == "video" && release["releaseState"] == "staged",
                        "This video is no longer staged. Check Release before trying again.",
                        409,
                    )?
                }
                let mut row = file.only(&["id", "path"]);
                row.merge(release);
                row.merge(html_info(file));
                selected.push(row);
            }
            labels.push(if page == "release" && ids.len() == 1 {
                format!(
                    "Release · {}",
                    selected[0]["path"]
                        .s()
                        .rsplit('/')
                        .next()
                        .unwrap_or_default()
                )
            } else {
                format!("{} selected", ids.len())
            });
            ctx["selected"] = Value::Array(selected);
        }
        let review = attach_review(&mut ctx, &mut labels, p, view)?;
        if page == "options" && p.has("choice") {
            ctx["chosenFileId"] = p["choice"].clone()
        }
        if labels.len() == 1 {
            labels.push(if page == "direction" {
                "Style".into()
            } else {
                format!("{}{}", page[..1].to_uppercase(), &page[1..])
            })
        }
        let mut lines = vec![START.to_owned(), ctx.to_string()];
        if ctx["projectBrief"].yes() {
            lines.push(PROJECT_BRIEF.into())
        }
        if ctx["projectStyleUnavailable"].yes() {
            lines.push(ctx["instruction"].s().into())
        } else if ctx["projectBriefUnavailable"].yes() {
            lines.push(MISSING_BRIEF.into())
        }
        if p["fixedMode"].yes() && !proposing {
            lines.push(READ_STYLE.into())
        }
        if mode == "slides" && is_story {
            lines.push(SLIDE_OPTIONS.into())
        }
        lines.push(
            if ctx["creativeDirection"]["unavailable"].yes() {
                NO_POSTURES
            } else {
                POSTURES
            }
            .into(),
        );
        if ctx["story"].yes() {
            lines.push(READ_STORY.into())
        }
        if !proposing
            && p["references"]
                .rows()
                .iter()
                .any(|r| r["status"] == "analyzed")
        {
            lines.push(ANALYZED.into())
        }
        lines.push(feedback_prompt(p));
        if mode == "video" {
            lines.push(RETIRED_SHORTS_GUIDANCE.into())
        }
        if page == "assets" {
            lines.push(format!(
                "Use project_context scope html for freeform pages. {HTML_GUIDANCE}"
            ))
        }
        if !proposing {
            lines.push(ADMIN.into());
            if mode == "video" {
                lines.push(MANUAL_VIDEO.into())
            }
        }
        lines.push(if proposing { PROPOSING } else { GENERAL }.into());
        let template = &templates()[p["template"].s()];
        if mode == "video" && !proposing && template["step"].yes() {
            lines.push(format!("This production uses the {} template. Before gathering, planning or cutting, follow pipeline_skill mode video step {}.", template["name"].s(), template["step"].s()))
        }
        if page == "release" {
            lines.push(RELEASE.into())
        }
        if publishing {
            lines.push(PUBLISH.into())
        }
        Ok(Handoff {
            brief: lines
                .into_iter()
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join("\n"),
            label: labels.join(" · "),
            review,
        })
    }
}
fn attach_review(
    ctx: &mut Value,
    labels: &mut Vec<String>,
    p: &Value,
    view: &Value,
) -> Result<Value> {
    let mut review = view["review"].clone();
    if review.is_null() {
        return Ok(Value::Null);
    }
    let draft = p["files"]
        .rows()
        .iter()
        .find(|f| f["id"] == review["fileId"])
        .unwrap_or(&Value::Null);
    let note = p["notes"]
        .rows()
        .iter()
        .find(|n| view.has("noteId") && n["id"] == view["noteId"])
        .unwrap_or(&Value::Null);
    // A follow-up may outlive its marked draft or have its note moved.
    if draft["retired"].yes()
        || draft["missing"].yes()
        || (view.has("noteId") && note["fileId"] != draft["id"])
    {
        return Ok(Value::Null);
    }
    require(
        !review.has("end")
            || review["end"]
                .as_f64()
                .zip(review["time"].as_f64())
                .is_some_and(|(to, from)| to > from),
        "Seek forward to mark the end, or clear the range.",
    )?;
    let timestamp = if draft["changedAt"].is_null() {
        &draft["createdAt"]
    } else {
        &draft["changedAt"]
    };
    check(
        view["page"] == "review"
            && draft["kind"] == "draft"
            && draft["mode"] == view["mode"]
            && *timestamp == review["changedAt"],
        "The draft changed. Refresh and check your selection before sending.",
        409,
    )?;
    let mut frame = draft.only(&["path"]);
    frame.merge(review.clone());
    ctx["draft"] = frame;
    labels.push(
        if draft["name"] == "index.html" {
            draft["path"].s().rsplit('/').nth(1).unwrap_or_default()
        } else {
            draft["name"].s()
        }
        .to_owned(),
    );
    if let Some(slide) = review.get("slide") {
        labels.push(format!("Slide {slide}"))
    }
    if let Some(stage) = review.get("stage") {
        labels.push(format!("Stage {stage}"))
    }
    if let Some(from) = review["time"].as_f64() {
        let end = review["end"]
            .as_f64()
            .map(|to| format!("–{to:.2}s"))
            .unwrap_or_default();
        labels.push(format!("{from:.2}s{end}"))
    }
    if review["box"].yes() {
        labels.push("Box".into())
    }
    if note.yes() {
        ctx["feedback"] = note.only(&["id", "text", "resolved", "fromFileId"]);
        if note["fromFileId"].yes() {
            review["noteId"] = note["id"].clone()
        }
        labels.push("Feedback".into())
    }
    Ok(review)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frame_geometry_and_view_scope() {
        let mut frame =
            json!({"fileId":"x","changedAt":"now","box":{"x":0.2,"y":0.4,"w":0.8,"h":0.6}});
        assert!(validate_frame(&frame));
        frame["box"]["w"] = json!(0.9);
        assert!(!validate_frame(&frame));
        assert!(same_scope(
            &json!({"mode":"video","page":"review"}),
            &json!({"mode":"video","page":"assets"})
        ));
        assert!(!same_scope(
            &json!({"mode":"video","page":"story","storyFormat":"short"}),
            &json!({"mode":"video","page":"story"})
        ));
    }
    #[test]
    fn retired_review_removed_changed_review_rejected() {
        let mut project = json!({"files":[{"id":"d","mode":"video","kind":"draft","name":"video.mp4","changedAt":"later","retired":true}]});
        let view = json!({"mode":"video","page":"review","review":{"fileId":"d","changedAt":"before","time":0}});
        let mut context = json!({});
        let mut labels = vec![];
        assert!(
            attach_review(&mut context, &mut labels, &project, &view)
                .unwrap()
                .is_null()
        );
        project["files"][0]["retired"] = json!(false);
        assert!(attach_review(&mut context, &mut labels, &project, &view).is_err());
        project["files"][0]["changedAt"] = json!("before");
        attach_review(&mut context, &mut labels, &project, &view).unwrap();
        assert_eq!(labels, vec!["video.mp4", "0.00s"]);
    }
}
