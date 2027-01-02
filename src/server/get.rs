use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

use anyhow::Result;
use axum::{
    body::Body,
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use regex::Regex;
use serde_json::{Value, json};
use storybench_core::{deck_files, error, resources, sha256};
use storybench_store::{Store, detached_uploads};
use storybench_video::{arcs, frame};

use super::{
    App, Write, blocking,
    http::{Route, bytes, check, json},
    rows, string,
};
use crate::postures::read_postures;

pub(super) async fn handle(
    app: Arc<App>,
    route: Route,
    path: &str,
    headers: &HeaderMap,
    head: bool,
) -> Result<Response> {
    let (op, id, part) = (route.op.as_str(), route.id.as_str(), route.part.as_str());
    match route.area.as_str() {
        "api" => match op {
            "opencode" if id == "keys" && part.is_empty() => super::keys::status(&app.chat).await,
            "deck" => Ok(json(app.previews.deck(id, part).await?)),
            "html" => {
                let preview = app.previews.html(id, part).await?;
                if route.param("open").is_some() {
                    return Ok(Response::builder()
                        .status(StatusCode::FOUND)
                        .header(header::LOCATION, string(&preview["url"]))
                        .header(header::REFERRER_POLICY, "no-referrer")
                        .body(Body::empty())?);
                }
                Ok(json(preview))
            }
            "zip" => {
                let write = app.writing("Wait for the update to finish before exporting.")?;
                blocking(move || bundle(&app, &route, write, head)).await
            }
            "state" => blocking(move || state(&app, route.param("project"))).await,
            _ => blocking(move || api(&app, &route).map(json)).await,
        },
        "reference" | "media" | "poster" | "pdf" => {
            let store = app.store.clone();
            let reference = route.area == "reference";
            let project = op.to_owned();
            let file_id = id.to_owned();
            let file = blocking(move || {
                if reference {
                    store
                        .reference_path((project != "global").then_some(project.as_str()), &file_id)
                } else {
                    store.path(&project, &file_id)
                }
            })
            .await?;
            match route.area.as_str() {
                "reference" if part == "poster" => Ok(bytes(
                    frame::poster_type(&file),
                    frame::reference_poster(&file).await?,
                )),
                "poster" => Ok(bytes(
                    frame::poster_type(&file),
                    frame::poster(&app.store, op, id, &file).await?,
                )),
                "pdf" if part.is_empty() => {
                    Ok(json(json!({"pages":frame::pdf_pages(&file).await?})))
                }
                "pdf" => {
                    let page = part
                        .parse::<u64>()
                        .ok()
                        .filter(|n| (1..=10000).contains(n) && n.to_string() == part)
                        .ok_or_else(|| error(400, "Invalid PDF page"))?;
                    Ok(bytes(
                        "image/png",
                        frame::pdf_image(&file, page, None).await?,
                    ))
                }
                _ => {
                    frame::send_file(
                        &file,
                        headers,
                        head,
                        true,
                        route.param("download").is_some(),
                    )
                    .await
                }
            }
        }
        _ => frame::send_file(&asset(path)?, headers, head, false, false).await,
    }
}

fn asset(path: &str) -> Result<PathBuf> {
    static VALID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z0-9-]+\.(js|css|html|woff2|svg)$").unwrap());
    let name = if path == "/" {
        "index.html"
    } else {
        path.strip_prefix('/').unwrap_or(path)
    };
    check(VALID.is_match(name), 404, "Not found")?;
    let base = resources();
    let web = base.join("web").join(name);
    let source = match name {
        "lucide.js" => "node_modules/lucide/dist/umd/lucide.min.js",
        "templates.js" => "lib/templates.js",
        "arc-choice.js" => "lib/arc-choice.js",
        "inter.woff2" => {
            "node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"
        }
        "manrope.woff2" => {
            "node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2"
        }
        _ => return Ok(web),
    };
    Ok(if web.is_file() {
        web
    } else {
        base.join(source)
    })
}

fn api(app: &App, route: &Route) -> Result<Value> {
    let store = &app.store;
    let id = route.id.as_str();
    match route.op.as_str() {
        "identity" => {
            // Both native and legacy launchers reuse only "storybench-next".
            let name = if route.client_origin.is_some() {
                "storybench-next-client"
            } else {
                "storybench-next"
            };
            Ok(json!({"app":name,"root":store.root}))
        }
        "project-brief" if !id.is_empty() && route.part.is_empty() => {
            store.project_brief(id, None, "user")
        }
        "arcs" if !id.is_empty() => {
            let project = store.get(id)?;
            let round = (!route.part.is_empty()).then_some(route.part.as_str());
            let state = arcs::read_story_options(
                &store.project_folder(id)?,
                &project,
                round,
                route.param("storyFormat"),
            )?;
            arcs::browser_arcs(&state, &project)
        }
        "postures" if !id.is_empty() => read_postures(
            &store.project_folder(id)?,
            id,
            &json!({
                "history":matches!(route.value("history"),"1"|"true")
            }),
        ),
        "search" => store.search(
            route.value("q"),
            route.value("scope"),
            route.value("status"),
        ),
        "changes" => super::changes::read(app, route),
        "history" => store.history(id, 0),
        "consumption" => store.consumption(id, route.value("fileId")),
        "cleanup" => {
            let mut plan = store.cleanup(false, None)?;
            plan["digest"] = json!(sha256(serde_json::to_vec(&plan["items"])?));
            Ok(plan)
        }
        _ => Err(error(404, "Not found")),
    }
}

pub(super) fn merge(target: &mut Value, fields: Value) {
    if let Value::Object(fields) = fields {
        for (key, value) in fields {
            target[key] = value;
        }
    }
}

fn state(app: &App, project: Option<&str>) -> Result<Response> {
    let disk = fs2::statvfs(&app.root)?;
    let mut state = match project {
        Some(id) => app.store.catalog_with_cursor(id)?,
        None => app.store.list()?,
    };
    // The cursor-bearing catalog measured detached files in its snapshot.
    // Only the legacy full listing still needs to calculate the totals.
    if project.is_none() {
        state["detached"] =
            detached_uploads(&app.root, &state["references"]).unwrap_or_else(|_| {
                if let Some(warnings) = state["warnings"].as_array_mut() {
                    warnings.push(json!(
                        "Could not measure unlinked files in Style references. Check folder access."
                    ));
                }
                json!({"files":0,"bytes":0})
            });
    }
    if let Some(projects) = state["projects"].as_array_mut() {
        for p in projects {
            if !string(&p["productionId"]).is_empty()
                && let Some(obj) = p.as_object_mut()
            {
                obj.shift_remove("production");
            }
        }
    }
    merge(&mut state, app.chat.activity());
    state["root"] = json!(app.root);
    state["connections"] = app.clients.clone();
    state["disk"] = json!({"free":disk.available_space(),"total":disk.total_space()});
    Ok(if project.is_some() {
        bytes("application/json", Store::catalog_json(&state))
    } else {
        json(state)
    })
}

mod archive;

fn bundle(app: &App, route: &Route, write: Arc<Write>, head: bool) -> Result<Response> {
    let project = app.store.get(&route.id)?;
    let deck = route.value("deck");
    let group;
    let (name, prefix, ids): (&str, &str, HashSet<&str>) = if deck.is_empty() {
        (
            string(&project["folder"]),
            "",
            route
                .query
                .iter()
                .filter(|(k, _)| k == "id")
                .map(|(_, v)| v.as_str())
                .collect(),
        )
    } else {
        check(
            project["revision"]
                .as_u64()
                .is_some_and(|n| route.value("revision").parse() == Ok(n)),
            409,
            "The deck changed. Review the file list again.",
        )?;
        group = deck_files(&project, deck)?;
        let folder = string(&group["folder"]);
        let name = Path::new(folder)
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or_default();
        (
            name,
            folder,
            rows(&group["files"])
                .iter()
                .map(|f| string(&f["id"]))
                .collect(),
        )
    };
    let files: Vec<_> = rows(&project["files"])
        .iter()
        .filter(|f| ids.contains(string(&f["id"])))
        .collect();
    check(
        !ids.is_empty() && files.len() == ids.len(),
        400,
        "A selected file is missing",
    )?;
    let mut entries = Vec::new();
    for file in files {
        let path = app.store.path(&route.id, string(&file["id"]))?;
        let relative = string(&file["path"])
            .strip_prefix(prefix)
            .ok_or_else(|| error(400, "A selected file is missing"))?;
        entries.push(archive::Entry::new(path, relative)?);
    }
    let body = if head {
        Body::empty()
    } else {
        archive::body(entries, write)
    };
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "application/zip")
        .header(
            header::CONTENT_DISPOSITION,
            frame::attachment(&format!("{name}.zip")),
        )
        .body(body)?)
}
