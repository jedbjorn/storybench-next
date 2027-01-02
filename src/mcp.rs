//! Native Storybench MCP server. The published tools and the schemas used for
//! calls are built together for each connection, including stage-specific pins.
mod catalog;
mod projects;
mod protocol;
mod validate;
mod worker;

use anyhow::{Result, anyhow, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use catalog::Catalog;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use storybench_store::Store;
use storybench_video::{self as video, Progress};
use tokio_util::sync::CancellationToken;
use worker::Worker;

// Extracted from the SDK input schemas at c5abffbb. No runtime JS dependency.
static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("mcp/catalog.json")).expect("MCP tool catalog")
});
fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace() && c != '\u{85}')
}
fn truncate(s: &str, len: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(len).collect::<Vec<_>>())
}
fn text(body: Value) -> Value {
    json_text(body.to_string())
}
fn json_text(body: String) -> Value {
    json!({"content":[{"type":"text","text":body}]})
}

struct Session {
    // Keep the selected spelling for agents. The store and worker share a
    // canonical identity even when the library was opened through an alias.
    root: PathBuf,
    store: Store,
    catalog: Catalog,
    rpc: Arc<Worker>,
    postures: crate::postures::PostureSession,
}

pub async fn serve(root: PathBuf, project: Option<String>, surface: Option<Value>) -> Result<()> {
    let store = Store::new(&root)?;
    let env = std::env::vars_os()
        .filter_map(|(key, value)| {
            Some((
                key.to_str()?.strip_prefix("STORYBENCH_")?.to_owned(),
                value.into_string().ok()?,
            ))
        })
        .collect();
    let catalog = Catalog::new(project.unwrap_or_default(), surface, &env)?;
    let rpc = Arc::new(Worker::new(store.root.clone(), &catalog, &env)?);
    let session = Arc::new(Session {
        root,
        store: store.clone(),
        catalog,
        rpc,
        postures: Default::default(),
    });
    let result = protocol::run(session).await;
    store.close();
    result
}

impl Session {
    async fn call(
        self: &Arc<Self>,
        name: &str,
        input: &Value,
        cancel: CancellationToken,
        progress: Progress,
    ) -> Result<Value> {
        let c = &self.catalog;
        let Some(schema) = c.schemas.get(name) else {
            bail!("MCP error -32602: Tool {name} not found")
        };
        let a = validate::parse(schema, input, false).map_err(|e| {
            anyhow!(
                "MCP error -32602: Input validation error: Invalid arguments for tool {name}: {e}"
            )
        })?;
        if name == "surface_frame" {
            return self.frame().await;
        }
        if !c.bound.is_empty() && !matches!(name, "workspace_overview" | "workspace_admin") {
            ensure!(
                a["projectId"] == c.bound,
                "This chat is bound to one production."
            );
        }
        let output = match name {
            "workspace_admin" => {
                let result = crate::admin::workspace_admin_with_cancel(
                    &self.store,
                    &c.bound,
                    &c.mode,
                    &a,
                    cancel,
                )
                .await?;
                if a["operation"] == "production" {
                    let result = self.context_paths(result)?;
                    if a["parameters"]["scope"] == "summary" {
                        return Ok(json_text(Store::feedback_json(&result)));
                    }
                    result
                } else {
                    result
                }
            }
            "manual_video" => {
                let op = string(&a["operation"]);
                let schema = c
                    .manual
                    .get(op)
                    .ok_or_else(|| anyhow!("Invalid edit parameters."))?;
                if let Some(params) = a.get("parameters") {
                    let mut args = validate::parse(schema, params, true)?;
                    args["projectId"] = a["projectId"].clone();
                    return self.video(op, args, cancel, progress).await;
                }
                json!({"operation":op,"description":catalog::definition(op).unwrap()["description"],"inputSchema":validate::public(schema.clone())})
            }
            _ if worker::registered(name) => self.rpc.rpc(name, &a, &cancel).await?,
            _ if name.starts_with("video_")
                || matches!(name, "render_video" | "verify_video_render") =>
            {
                return self.video(name, a, cancel, progress).await;
            }
            _ => {
                let session = Arc::clone(self);
                let name = name.to_owned();
                return tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        bail!("This operation was aborted")
                    }
                    session.local_call(&name, a)
                })
                .await?;
            }
        };
        Ok(text(output))
    }

    fn context_paths(&self, mut context: Value) -> Result<Value> {
        if self.root != self.store.root
            && let Some(folder) = context["folder"].as_str()
        {
            let relative = Path::new(folder).strip_prefix(&self.store.root)?;
            context["folder"] = json!(self.root.join(relative));
            if context.get("frameCommand").is_some() {
                context["frameCommand"] = json!(crate::agents::frame_command(
                    &self.root,
                    string(&context["projectId"]),
                ));
            }
        }
        Ok(context)
    }

    fn local_call(&self, name: &str, mut a: Value) -> Result<Value> {
        let store = &self.store;
        let catalog = &self.catalog;
        let result = match name {
            "project_context" => {
                if let Some(screenshot) = a["screenshotId"].as_str() {
                    ensure!(a["scope"] == "style", "Use style scope for a screenshot.");
                    let shot =
                        store.style_screenshots(string(&a["projectId"]), Some(screenshot))?;
                    return Ok(
                        json!({"content":[{"type":"text","text":shot["item"].to_string()},
                        {"type":"image","mimeType":shot["mimeType"],"data":shot["bytes"]}]}),
                    );
                }
                if catalog.mode == "video"
                    && a["scope"] == "story"
                    && catalog.short
                    && a["storyFormat"].is_null()
                {
                    a["storyFormat"] = json!("short");
                }
                let result = crate::admin::project_context(store, &a, catalog.mode.is_empty())?;
                self.context_paths(result)?
            }
            "record_posture" => self.postures.call(store, name, &a)?,
            _ => projects::call(store, &self.root, &catalog.bound, name, &a)?,
        };
        Ok(match name {
            "workspace_overview" => json_text(Store::overview_json(&result)),
            "create_project" | "create_production" | "update_project" => {
                json_text(Store::feedback_json(&result))
            }
            "project_context" if a["scope"].as_str().unwrap_or("summary") == "summary" => {
                json_text(Store::feedback_json(&result))
            }
            _ => text(result),
        })
    }

    async fn frame(&self) -> Result<Value> {
        let frame = &self.catalog.surface;
        let id = &self.catalog.bound;
        let project = self.store.get(id)?;
        let Some(draft) = array(&project["files"])
            .iter()
            .find(|f| f["id"] == frame["fileId"] && f["kind"] == "draft")
        else {
            bail!("The selected draft has changed.")
        };
        let changed = if draft["changedAt"].is_null() {
            &draft["createdAt"]
        } else {
            &draft["changedAt"]
        };
        ensure!(
            changed == &frame["changedAt"],
            "The selected draft has changed."
        );
        let (draft, note) = if let Some(note) = frame["noteId"].as_str() {
            video::frame::review_target(&project, note, draft["id"].as_str())?
        } else {
            (draft, frame)
        };
        let bytes = video::frame::capture_frame(&self.store, id, draft, note).await?;
        Ok(
            json!({"content":[{"type":"image","mimeType":"image/png","data":STANDARD.encode(bytes)}]}),
        )
    }

    async fn video(
        &self,
        name: &str,
        mut args: Value,
        cancel: CancellationToken,
        progress: Progress,
    ) -> Result<Value> {
        let c = &self.catalog;
        let id = string(&args["projectId"]).to_owned();
        let mut ctx = json!({"session":self.rpc.session});
        if !c.stage.is_empty() {
            ctx["stage"] = json!(c.stage)
        }
        let pin = if !c.transcript.is_null() && matches!(name, "video_transcript" | "video_brief") {
            let folder = self.store.project_folder(&id)?;
            video::assert_video_input(&folder, &c.transcript)?;
            args["transcript"] = c.transcript["path"].clone();
            Some(folder)
        } else {
            None
        };
        let scout = name == "video_scout" && c.arc == "visual" && !c.bound.is_empty();
        let review = name == "video_review" && c.stage == "review" && self.rpc.has_token();
        if name == "video_glance" {
            ctx["glance"] = c.glance.clone();
        }
        if name == "video_review" && !c.draft.is_null() {
            ensure!(
                c.draft["path"] == format!("Drafts/Video/{}.mp4", string(&args["name"])),
                "Choose the assigned draft."
            );
            video::assert_video_input(&self.store.project_folder(&id)?, &c.draft)?;
            ctx["draft"] = c.draft.clone();
        }
        if scout
            || name == "video_review"
                && c.arc == "draft"
                && !c.bound.is_empty()
                && self.rpc.has_token()
                && self.rpc.has_port()
        {
            let evidence = self
                .rpc
                .rpc("arc_evidence", &json!({"projectId":id}), &cancel)
                .await?;
            if scout {
                ensure!(
                    (1..=50).contains(&array(&evidence).len()),
                    "Invalid visual sources."
                );
                for source in array(&evidence) {
                    validate::parse(&CATALOG["videoInputRef"], source, false)?;
                }
                ctx["sources"] = evidence;
            } else {
                ctx["evidence"] = evidence;
            }
        }
        let output =
            video::call_with_progress(&self.store, name, args, &ctx, cancel.clone(), progress)
                .await?;
        if let Some(folder) = pin {
            ensure!(
                folder == self.store.project_folder(&id)?,
                "The production has moved."
            );
            video::assert_video_input(&folder, &c.transcript)?;
            ensure!(
                name != "video_brief" || output["transcript"] == c.transcript["path"],
                "The brief does not match the assigned transcript."
            );
        }
        if review || scout && output["content"][1]["type"] == "image" {
            let report: Value = serde_json::from_str(string(&output["content"][0]["text"]))?;
            if review {
                // Recheck identity after awaiting the desktop receipt, just as
                // for the local verification and frame reads in the video crate.
                let folder = self.store.project_folder(&id)?;
                let path = format!("Drafts/Video/{}.mp4", string(&report["name"]));
                let input = video::capture_video_input(&folder, &path, "source")?;
                self.rpc
                    .rpc(
                        "review_receipt",
                        &worker::review_receipt(&id, &report),
                        &cancel,
                    )
                    .await?;
                ensure!(
                    folder == self.store.project_folder(&id)?,
                    "The production has moved."
                );
                video::assert_video_input(&folder, &input)?;
                if let Some(evidence) = ctx.get("evidence") {
                    video::arcs::assert_arc_inputs(&folder, evidence)?
                }
            } else {
                let samples = array(&report["samples"])
                    .iter()
                    .map(|s| projects::pick(s, &["id", "source", "time"]))
                    .collect::<Vec<_>>();
                self.rpc
                    .rpc(
                        "scout_receipt",
                        &json!({"projectId":id,"samples":samples}),
                        &cancel,
                    )
                    .await?;
            }
        }
        if matches!(name, "video_review" | "video_glance" | "video_scout") {
            Ok(output)
        } else {
            Ok(text(output))
        }
    }
}
