//! Local video production, source analysis, rendering and delegated editing.
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use storybench_core::{Result, error};
use storybench_store::Store;
use tokio_util::sync::CancellationToken;

pub mod arcs;
mod audio;
mod brief;
mod cache;
pub mod frame;
mod ingest;
mod input;
mod media;
mod render;
mod review;
mod revision;
mod scout;
mod story;
mod timeline;
mod transcript;
mod workflow;

pub use audio::validate_video_timeline;
pub use brief::read_brief_for_timeline;
pub use ingest::ingest_video;
pub use input::{assert_video_input, capture_video_input, read_video_json, video_metadata};
pub use render::read_video_render_manifest;
pub use scout::scout_video;
pub use story::{has_authored_beats, story_for, video_story};
pub use timeline::{
    create_video_timeline, edit_video_timeline, load_video_timeline, video_timeline_diff,
};
pub use transcript::query_video_transcript;
pub use workflow::{assignment, finish_stage, plan_iteration, stage_tools};

fn check(ok: bool, message: impl Into<String>) -> Result<()> {
    if !ok {
        return Err(error(400, message));
    }
    Ok(())
}

fn conflict(ok: bool, message: impl Into<String>) -> Result<()> {
    if !ok {
        return Err(error(409, message));
    }
    Ok(())
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn num(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.0)
}
fn uint(value: &Value) -> u64 {
    value.as_u64().unwrap_or_default()
}
fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn present(value: &Value) -> bool {
    !value.is_null()
}
fn number(value: f64) -> Value {
    if value.fract() == 0. && value.abs() < (1u64 << 53) as f64 {
        json!(value as i64)
    } else {
        json!(value)
    }
}
// Metadata written by Whisper and other tools can use 5.0 for a timestamp.
// The original JSON representation treats that as the integer 5.
fn normalize_numbers(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(normalize_numbers),
        Value::Object(fields) => fields.values_mut().for_each(normalize_numbers),
        Value::Number(n) if n.is_f64() => *value = number(n.as_f64().unwrap()),
        _ => {}
    }
}
fn round(value: f64) -> f64 {
    // Legacy Math.round breaks negative ties toward positive infinity.
    // Adding 0.5 first would also lose the low bit immediately below a tie.
    if value.fract() == -0.5 {
        value.ceil()
    } else {
        value.round()
    }
}
fn round_time(value: f64) -> Value {
    number(round(value * 1000.) / 1000.)
}

/// Optional fields use absence on disk. Explicit null values (patches, readings)
/// are retained by the caller when they have meaning.
fn compact(mut value: Value) -> Value {
    if let Some(fields) = value.as_object_mut() {
        fields.retain(|_, v| !v.is_null());
    }
    value
}
fn extend(target: &mut Value, other: Value) {
    if let (Some(a), Value::Object(b)) = (target.as_object_mut(), other) {
        a.extend(b);
    }
}
fn pick(value: &Value, keys: &[&str]) -> Value {
    let mut result = json!({});
    for &key in keys {
        if let Some(v) = value.get(key) {
            result[key] = v.clone();
        }
    }
    result
}
fn remove(value: &mut Value, key: &str) {
    if let Some(fields) = value.as_object_mut() {
        fields.shift_remove(key);
    }
}
fn allowed(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|o| o.keys().all(|key| keys.contains(&key.as_str())))
}
fn check_cancel(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        return Err(error(499, "This operation was aborted"));
    }
    Ok(())
}

pub type Progress = Arc<dyn Fn(Value) + Send + Sync>;

struct Run {
    cancel: CancellationToken,
    progress: Progress,
}
impl Run {
    fn new(cancel: CancellationToken) -> Self {
        Self {
            cancel,
            progress: Arc::new(|_| {}),
        }
    }
    fn report(&self, n: usize, total: usize, message: impl Into<String>) {
        (self.progress)(json!({"progress": n, "total": total, "message": message.into()}));
    }
    fn check(&self) -> Result<()> {
        check_cancel(&self.cancel)
    }
}

pub async fn render_video(
    folder: &Path,
    input: &Value,
    cancel: CancellationToken,
) -> Result<Value> {
    render::render_video(folder, input, &Run::new(cancel)).await
}

pub async fn verify_video_render(
    folder: &Path,
    name: &str,
    cancel: CancellationToken,
) -> Result<Value> {
    render::verify_video_render(folder, name, &Run::new(cancel)).await
}

/// Execute a project-bound video operation. The MCP layer supplies validated
/// arguments and translates image replies and worker receipts to the transport.
pub async fn call(
    store: &Store,
    name: &str,
    args: Value,
    context: &Value,
    cancel: CancellationToken,
) -> Result<Value> {
    call_with_progress(store, name, args, context, cancel, Arc::new(|_| {})).await
}

pub async fn call_with_progress(
    store: &Store,
    name: &str,
    mut args: Value,
    context: &Value,
    cancel: CancellationToken,
    progress: Progress,
) -> Result<Value> {
    let run = Run { cancel, progress };
    run.check()?;
    normalize_numbers(&mut args);
    let operation = if name == "manual_video" {
        let op = text(&args["operation"]).to_owned();
        check(
            matches!(
                op.as_str(),
                "video_timeline"
                    | "video_revision"
                    | "video_audio_analysis"
                    | "video_rough_cut"
                    | "video_validate_timeline"
                    | "video_brief"
                    | "render_video"
                    | "verify_video_render"
            ),
            "Invalid edit parameters.",
        )?;
        let Some(parameters) = args.get("parameters") else {
            return Ok(
                json!({"operation":op,"description":context["operation"]["description"],
                "inputSchema":context["operation"]["inputSchema"]}),
            );
        };
        check(
            parameters.is_object() && parameters.get("projectId").is_none(),
            "Invalid edit parameters.",
        )?;
        let mut input = parameters.clone();
        input["projectId"] = args["projectId"].clone();
        args = input;
        op
    } else {
        name.to_owned()
    };
    let id = text(&args["projectId"]);
    let folder = store.project_folder(id)?;
    match operation.as_str() {
        "video_timeline" => timeline::tool(&folder, &args),
        "video_transcript" => transcript::tool(&folder, &args),
        "video_brief" => brief::tool(&folder, &args),
        "video_audio_analysis" => audio::tool(&folder, &args, &run.cancel).await,
        "video_validate_timeline" => {
            let version =
                load_video_timeline(&folder, text(&args["timeline"]), args["revision"].as_u64())?;
            validate_video_timeline(&folder, &version, &args, &run.cancel).await
        }
        "video_rough_cut" => revision::rough_cut(store, &folder, &args, &run).await,
        "video_revision" => {
            revision::revise(store, &folder, &args, &run, text(&context["stage"])).await
        }
        "render_video" => {
            remove(&mut args, "projectId");
            render::render_video(&folder, &args, &run).await
        }
        "verify_video_render" => {
            render::verify_video_render(&folder, text(&args["name"]), &run).await
        }
        "video_review" => review::review(store, &args, context, &run).await,
        "video_glance" => review::glance(store, &args, context, &run).await,
        "video_ingest" => {
            remove(&mut args, "projectId");
            ingest::ingest(&folder, &args, &run).await
        }
        "video_scout" => {
            let refs = if let Some(scoped) = context["sources"].as_array() {
                json!(scoped)
            } else {
                Value::Array(
                    rows(&args["sources"])
                        .iter()
                        .map(|p| capture_video_input(&folder, text(p), "source"))
                        .collect::<Result<Vec<_>>>()?,
                )
            };
            remove(&mut args, "projectId");
            remove(&mut args, "sources");
            let mut answer = scout_video(&folder, &refs, &args, run.cancel).await?;
            let mut content = vec![json!({"type":"text","text":answer["metadata"].to_string()})];
            if answer["image"].is_string() {
                content.push(
                    json!({"type":"image","data":answer["image"].take(),"mimeType":"image/jpeg"}),
                );
            }
            Ok(json!({"content":content}))
        }
        _ => Err(error(400, "Unknown video operation.")),
    }
}
