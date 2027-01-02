use std::{io::Cursor, path::PathBuf, sync::Arc};

use anyhow::Result;
use axum::{body::Body, http::HeaderMap, response::Response};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use storybench_core::{error, open_local, pick_files, sha256};
use storybench_store::{Store, StyleUpload};
use storybench_video::arcs;
use tokio_util::sync::CancellationToken;

use super::{
    App, Write, blocking,
    http::{Route, check, json},
    rows, string, uploads,
};
use crate::{admin, postures, updates};

#[cfg(test)]
mod tests;

const WINDOW: &str = "Open the local Storybench window.";
const SETUP: &str = "Open the local Storybench window for setup.";
const UPDATING: &str = "An update is in progress. Try again shortly.";

pub(super) async fn handle(
    app: Arc<App>,
    route: Route,
    local: bool,
    client: bool,
    headers: &HeaderMap,
    body: &mut Body,
) -> Result<Response> {
    if route.op == "opencode" && route.id == "keys" && route.part.is_empty() {
        let data = super::keys::mutation_data(std::mem::take(body)).await?;
        let write = app.writing(UPDATING)?;
        return super::keys::update(write, data).await;
    }
    let scoped = local && !route.id.is_empty() && route.part.is_empty();
    if route.op == "updates" {
        check(local, 403, "Open the local Storybench window for updates.")?;
        let data = uploads::data(std::mem::take(body)).await?;
        // The installer and plugin refresh must finish even if the initiating
        // tab disappears, including shutdown after handing over to Setup.
        return tokio::spawn(update(app, data)).await?.map(json);
    }
    if route.op == "pick-source" {
        check(!app.activity.lock().updating, 409, UPDATING)?;
        check(scoped, 403, WINDOW)?;
        let data = uploads::data(std::mem::take(body)).await?;
        return pick_source(app, route.id, data, pick_files).await;
    }
    let write = app.writing(UPDATING)?;
    let value = match route.op.as_str() {
        "add" | "reference-upload" | "inbox" => {
            if route.op == "inbox" {
                check(
                    local && route.part.is_empty(),
                    403,
                    "Attach files from the local Storybench window.",
                )?;
            }
            let reader = uploads::reader(std::mem::take(body));
            let writing = write.clone();
            blocking(move || {
                let _guard = writing;
                match route.op.as_str() {
                    "add" => app
                        .store
                        .add_file(&route.id, &route.fields(), reader, "user"),
                    "inbox" => {
                        admin::stage_inbox(&app.store, &route.id, route.value("name"), reader)
                    }
                    _ => {
                        let mut input = route.fields();
                        if let Some(fields) = input.as_object_mut() {
                            fields.retain(|key, _| {
                                matches!(key.as_str(), "name" | "role" | "title" | "instructions")
                            });
                        }
                        app.store.upload_reference(route.scope(), &input, reader)
                    }
                }
            })
            .await?
        }
        "html-folder" | "style-profile" => {
            let html = route.op == "html-folder";
            check(
                if html {
                    scoped
                } else {
                    local && route.part.is_empty()
                },
                403,
                WINDOW,
            )?;
            let fields = uploads::form(headers, body, html).await?;
            let writing = write.clone();
            blocking(move || {
                let _guard = writing;
                if html {
                    let mut files = Vec::new();
                    for field in fields.into_iter().filter(|f| f.key == "files") {
                        let name = field
                            .filename
                            .ok_or_else(|| error(400, "Choose files from one HTML folder."))?;
                        files.push((name, Cursor::new(field.bytes)));
                    }
                    app.store.add_html_folder(&route.id, files)
                } else {
                    save_style(&app.store, route.scope(), fields)
                }
            })
            .await?
        }
        _ => {
            let data = uploads::data(std::mem::take(body)).await?;
            match route.op.as_str() {
                "worker" => {
                    check(client, 403, "Use the local MCP client.")?;
                    // Chat checks the envelope and library before parsing worker arguments.
                    app.chat.dispatch(data).await?
                }
                "canva" => {
                    check(local && route.id.is_empty(), 403, SETUP)?;
                    let origin = route
                        .client_origin
                        .as_ref()
                        .map_or(&app.url, |client| &client.0);
                    app.canva.action(data, origin).await?
                }
                "costs" => {
                    check(
                        local && route.id.is_empty(),
                        403,
                        "Open the local Storybench window to see costs.",
                    )?;
                    app.chat.costs(data).await?
                }
                "quota" | "plugins" | "delegation" => {
                    check(local, 403, SETUP)?;
                    app.chat.setup(&route.op, data).await?
                }
                "chat" => {
                    check(local, 403, "Open the local Storybench window to use chat.")?;
                    app.chat.action(&route.id, data).await?
                }
                _ => {
                    let cancel = CancellationToken::new();
                    let _cancel_on_close = cancel.clone().drop_guard();
                    let remember =
                        route.op == "deliverable" && data["patch"].get("consumed").is_some();
                    let writing = write.clone();
                    let result =
                        blocking(move || mutate(&writing, &route, scoped, &data, &cancel)).await?;
                    if remember {
                        let chat = app.chat.clone();
                        tokio::spawn(async move {
                            chat.remember_outputs(true).await;
                        });
                    }
                    result
                }
            }
        }
    };
    Ok(written(write, value))
}

async fn pick_source(
    app: Arc<App>,
    id: String,
    data: Value,
    picker: impl FnOnce() -> Result<Vec<PathBuf>> + Send + 'static,
) -> Result<Response> {
    // The chooser can stay open after the window closes. Await it separately
    // so a disconnected request never starts an import and cleanup stays free.
    let store = app.store.clone();
    let (id, paths) = blocking(move || {
        store.get(&id)?;
        Ok((id, picker()?))
    })
    .await?;
    if paths.is_empty() {
        return Ok(json(json!({"files":[],"skipped":[],"bytes":0})));
    }
    let write = app.writing(UPDATING)?;
    let writing = write.clone();
    let value = blocking(move || {
        let input = json!({"paths":paths,"folder":data["folder"]});
        writing.0.store.import_source(&id, &input, "user", None)
    })
    .await?;
    Ok(written(write, value))
}

fn written(write: Arc<Write>, value: Value) -> Response {
    // Keep the write active until Hyper consumes or drops this response.
    json(value).map(|body| {
        Body::new(body.map_frame(move |frame| {
            let _active = &write;
            frame
        }))
    })
}

struct Updating(Arc<App>);
impl Drop for Updating {
    fn drop(&mut self) {
        if !self.0.shutdown.is_cancelled() {
            self.0.activity.lock().updating = false;
        }
    }
}

async fn update(app: Arc<App>, data: Value) -> Result<Value> {
    let busy = || app.chat.busy() || app.activity.lock().writes > 0;
    if data["action"] == "check" {
        return updates::action_with_busy(&data, busy).await;
    }
    {
        let mut activity = app.activity.lock();
        check(!activity.updating, 409, "An update is already in progress.")?;
        activity.updating = true;
    }
    let _guard = Updating(app.clone());
    let mut result = updates::action_with_busy(&data, busy).await?;
    if data["action"] == "install-plugins" {
        let warnings = app.chat.refresh_plugins().await;
        if !rows(&warnings).is_empty() {
            result["warnings"] = warnings;
        }
    } else if cfg!(windows) && data["action"] == "install" {
        app.shutdown.cancel();
    }
    Ok(result)
}

fn save_style(store: &Store, scope: Option<&str>, fields: Vec<uploads::Field>) -> Result<Value> {
    let mut input = None;
    let mut screenshots = Vec::new();
    for field in fields {
        if field.key == "profile" {
            if input.is_none() {
                input = Some(serde_json::from_slice::<Value>(&field.bytes)?);
            }
            continue;
        }
        let name = field
            .filename
            .filter(|_| field.bytes.len() <= 16 * 1024 * 1024)
            .ok_or_else(|| error(400, "Choose screenshots up to 16 MB each."))?;
        let ready = field.key.strip_prefix("ready.");
        screenshots.push(StyleUpload {
            field: ready.unwrap_or(&field.key).to_owned(),
            name,
            ready: ready.is_some(),
            bytes: field.bytes.to_vec(),
        });
    }
    store.save_style_profile(scope, &input.unwrap_or_default(), screenshots)
}

fn boolean(value: &Value, message: &str) -> Result<bool> {
    value.as_bool().ok_or_else(|| error(400, message))
}

fn running(app: &App) -> Vec<String> {
    rows(&app.chat.activity()["running"])
        .iter()
        .filter_map(|s| s.as_str().map(str::to_owned))
        .collect()
}

fn mutate(
    write: &Write,
    route: &Route,
    scoped: bool,
    data: &Value,
    cancel: &CancellationToken,
) -> Result<Value> {
    let app = &write.0;
    let store = &app.store;
    let id = route.id.as_str();
    let file_id = string(&data["fileId"]);
    let action = string(&data["action"]);
    let patch = &data["patch"];
    // A malformed explicit revision cannot be interpreted as no precondition.
    let revision = data.get("revision").map(|v| v.as_u64().unwrap_or(u64::MAX));
    let op = route.op.as_str();
    if matches!(
        op,
        "project-storage"
            | "retire-production"
            | "postures"
            | "copy-asset"
            | "project-brief"
            | "output"
            | "production"
    ) {
        check(scoped, 403, WINDOW)?;
    }
    match op {
        "project-storage" => {
            if action == "clear-cache" {
                check(
                    !app.chat.busy() && app.activity.lock().writes == 1,
                    409,
                    "Wait for agents and file operations to finish before cleanup.",
                )?;
            }
            store.project_storage_with_cancel(id, data, &|| cancel.is_cancelled())
        }
        "retire-production" => store.retire_production(
            id,
            boolean(&data["retired"], "Choose a production.")?,
            revision,
            &running(app),
        ),
        "arcs" => {
            check(scoped, 403, "Open Story in the local Storybench window.")?;
            check(
                !app.chat.using_arc(id, string(&data["storyFormat"])),
                409,
                "A cut is using the selected story option. Stop it or wait for review before changing the choice.",
            )?;
            arcs::decide_arc(store, id, data)
        }
        "copy-asset" => store.copy_asset(id, file_id, revision, "user"),
        "project-brief" => store.project_brief(id, Some(data), "user"),
        "output" => store.create_output(id, data, "user"),
        "production" => store.rename_production(id, data),
        "postures" => postures::change_posture(&store.project_folder(id)?, id, data),
        "reference" => {
            check(
                matches!(action, "add" | "edit" | "remove" | "prepare"),
                400,
                "Invalid reference action",
            )?;
            store.reference(route.scope(), action, &data["input"], "user")
        }
        "decision" => {
            check(
                matches!(action, "approve" | "dismiss"),
                400,
                "Invalid style decision",
            )?;
            store.decide(route.scope(), string(&data["proposalId"]), action)
        }
        "sample" => store.create_sample(),
        "create" => store.create(data, "user"),
        "update" if patch.get("retired").is_some() => {
            check(scoped, 403, WINDOW)?;
            check(
                patch.as_object().is_some_and(|p| p.len() == 1),
                400,
                "Retire or restore a project separately.",
            )?;
            store.retire_project(
                id,
                boolean(&patch["retired"], "Choose a project to retire or restore.")?,
                revision,
                &running(app),
            )
        }
        "update" => store.update(id, patch, "user", revision),
        "configure" => store.configure(data, "user", data.get("expectedStyle")),
        "deliverable" => store.deliverable(id, file_id, patch, "user", revision),
        "address" => store.address(
            id,
            string(&data["noteId"]),
            boolean(&data["addressed"], "Invalid feedback status")?,
            "user",
            revision,
        ),
        "release" => store.release(
            id,
            file_id,
            data.get("patch").unwrap_or(&json!({})),
            "user",
            revision,
        ),
        "publish-deck" => {
            check(
                scoped,
                403,
                "Open the local Storybench window to publish a deck.",
            )?;
            // Store verifies the revision and the pinned deck runtime before copying.
            store.publish_deck(id, file_id, revision)
        }
        "pin" => store.pin(
            id,
            file_id,
            boolean(&data["pinned"], "Invalid pin status")?,
            "user",
        ),
        "open" => {
            let mut folder = app.root.clone();
            if !id.is_empty() {
                folder.push(string(&store.get(id)?["folder"]));
                if !file_id.is_empty() {
                    folder = store.path(id, file_id)?;
                    folder.pop();
                }
            }
            open_local(&folder.to_string_lossy())?;
            Ok(json!({"ok":true}))
        }
        "clean" => {
            let plan = store.cleanup(false, None)?;
            let digest = sha256(serde_json::to_vec(&plan["items"])?);
            check(
                data["digest"] == digest,
                409,
                "Storage changed. Review the list again.",
            )?;
            store.cleanup(true, Some(&digest))
        }
        _ => Err(error(404, "Unknown action")),
    }
}
