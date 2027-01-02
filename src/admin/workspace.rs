use std::collections::HashSet;

use serde_json::{Value, json};
use storybench_core::{Result, error};
use storybench_store::{Store, html_info, is_html_asset};
use storybench_video::arcs::{arc_index, save_arc_round};
use storybench_video::{capture_video_input, ingest_video, query_video_transcript};
use tokio_util::sync::CancellationToken;

use super::{
    array, check,
    inbox::{import_inbox, list_inbox},
    limit, merge, offset, page, page_result, project_context,
    schema::{operation_schema, parse},
    select, text, trim, truthy, without,
};

pub async fn workspace_admin_with_cancel(
    store: &Store,
    bound: &str,
    chat_mode: &str,
    args: &Value,
    cancel: CancellationToken,
) -> Result<Value> {
    let operation = text(&args["operation"]);
    let schema = operation_schema(bound, chat_mode, operation)?;
    let Some(parameters) = args.get("parameters") else {
        return Ok(schema);
    };
    let args = parse(parameters, &schema["inputSchema"])?;
    let admin = Admin {
        store,
        bound,
        scope: if bound.is_empty() { "library" } else { bound },
        library: bound.is_empty() || (bound == "library" && chat_mode == "library"),
        project: !bound.is_empty() && chat_mode == "project",
    };
    let key = text(&args["productionId"]);
    let owner = text(&args["projectId"]);
    let revision = args["revision"].as_u64();
    let items = array(&args["items"]);
    match operation {
        "edit_production" => {
            admin.production(key)?;
            let patch = without(args.clone(), &["productionId", "revision"]);
            check(
                patch.as_object().is_some_and(|patch| !patch.is_empty()),
                "Supply a change.",
            )?;
            let row = store.update(key, &patch, "agent", revision)?;
            Ok(
                json!({"productionId":key, "name":row["name"], "revision":row["revision"], "archived":truthy(&row["archived"])}),
            )
        }
        "inbox" => list_inbox(store, admin.scope, &args),
        "import_files" => {
            let mut seen = HashSet::new();
            for item in items {
                let key = text(&item["productionId"]);
                if !seen.insert(key) {
                    continue;
                }
                if admin.wide() && truthy(&store.get(key)?["projectOnly"]) {
                    admin.owner(key)?;
                } else {
                    admin.production(key)?;
                }
            }
            import_inbox(store, admin.scope, &args["items"])
        }
        "releases" => admin.releases(key, &args),
        "edit_releases" => {
            admin.production(key)?;
            store.edit_releases(key, revision, &args["items"])
        }
        "ingest" => {
            let mut seen = HashSet::new();
            for item in items {
                let key = text(&item["productionId"]);
                if seen.insert(key) {
                    admin.production(key)?;
                }
            }
            let mut rows = Vec::new();
            for (index, item) in items.iter().enumerate() {
                cancelled(&cancel)?;
                let key = text(&item["productionId"]);
                let result = match store.project_folder(key) {
                    Ok(folder) => {
                        ingest_video(
                            &folder,
                            &without(item.clone(), &["productionId"]),
                            cancel.clone(),
                        )
                        .await
                    }
                    Err(err) => Err(err),
                };
                rows.push(batch_item(index, result));
            }
            Ok(batch_result(rows))
        }
        "create_project" => {
            let mut input = args;
            input["projectOnly"] = json!(true);
            let row = store.create(&input, "agent")?;
            Ok(json!({"projectId":row["id"], "name":row["name"], "revision":row["revision"]}))
        }
        "discover" => admin.discover(&args),
        "create_productions" => {
            admin.owner(owner)?;
            process_batch(items, &cancel, |item| {
                check(
                    !truthy(&item["sourceId"])
                        || (!truthy(&item["template"]) && item.get("brief").is_none()),
                    "A copy uses the original template and brief.",
                )?;
                let row = store.create_output(owner, item, "agent")?;
                Ok(
                    json!({"productionId": row["id"], "name":row["name"], "mode":row["mode"], "revision":row["revision"]}),
                )
            })
        }
        "project" => {
            let row = admin.owner(owner)?;
            let mut result =
                json!({"projectId":owner, "name":row["name"], "revision":row["revision"]});
            merge(&mut result, store.project_brief(owner, None, "agent")?);
            result["style"] = row["style"].clone();
            let files = array(&row["files"])
                .iter()
                .filter(|file| matches!(file["kind"].as_str(), Some("source" | "asset")))
                .filter(|file| !truthy(&args["htmlOnly"]) || is_html_asset(file))
                .map(|file| {
                    let mut item =
                        json!({"fileId":file["id"], "path":file["path"], "size":file["size"]});
                    merge(&mut item, html_info(file));
                    item
                })
                .collect::<Vec<_>>();
            result["assets"] = page(files.into_iter(), offset(&args), limit(&args, 25));
            Ok(result)
        }
        "edit_project" => {
            let row = admin.owner(owner)?;
            let mut patch = without(args.clone(), &["projectId", "revision"]);
            check(
                patch.as_object().is_some_and(|patch| !patch.is_empty()),
                "Supply a change.",
            )?;
            if let Some(style) = patch.get("style").cloned() {
                let mut merged = row["style"].as_object().cloned().unwrap_or_default();
                if let Value::Object(style) = style {
                    merged.extend(style);
                }
                merged.retain(|_, value| !trim(text(value)).is_empty());
                patch["style"] = Value::Object(merged);
            }
            Ok(select(
                &store.update(owner, &patch, "agent", revision)?,
                &["name", "revision"],
            ))
        }
        "save_brief" => {
            admin.owner(owner)?;
            store.project_brief(owner, Some(&without(args.clone(), &["projectId"])), "agent")?;
            Ok(json!({"projectId":owner, "saved":true}))
        }
        "production" => {
            admin.production(key)?;
            let mut options = without(args.clone(), &["productionId"]);
            options["projectId"] = json!(key);
            let mut result = project_context(store, &options, true)?;
            if args["scope"] == "story" {
                let index = arc_index(
                    &store.project_folder(key)?,
                    key,
                    args["storyFormat"].as_str(),
                )?;
                result["baseRevision"] = index["revision"].clone();
            }
            Ok(result)
        }
        "copy_shared" => process_batch(items, &cancel, |item| {
            let key = text(&item["productionId"]);
            admin.production(key)?;
            let file = store.copy_asset(key, text(&item["fileId"]), None, "agent")?;
            Ok(json!({"productionId":key, "fileId":file["id"], "path":file["path"]}))
        }),
        "transcript" => {
            admin.production(key)?;
            let folder = store.project_folder(key)?;
            let input = capture_video_input(&folder, text(&args["transcript"]), "json")?;
            query_video_transcript(
                &folder,
                &input,
                &without(args.clone(), &["productionId", "transcript"]),
            )
        }
        "propose" => admin.propose(key, &args),
        _ => unreachable!("workspace admin operation has a schema"),
    }
}

struct Admin<'a> {
    store: &'a Store,
    bound: &'a str,
    scope: &'a str,
    library: bool,
    project: bool,
}

impl Admin<'_> {
    fn wide(&self) -> bool {
        self.library || self.project
    }

    fn owner(&self, key: &str) -> Result<Value> {
        check(
            self.library || (self.project && key == self.bound),
            "Choose the current project.",
        )?;
        let row = self.store.get(key)?;
        check(
            truthy(&row["projectOnly"]),
            "Choose a project, not a production.",
        )?;
        Ok(row)
    }

    fn production(&self, key: &str) -> Result<Value> {
        check(
            self.wide() || key == self.bound,
            "Choose the current production.",
        )?;
        let row = self.store.get(key)?;
        check(
            !truthy(&row["projectOnly"])
                && (!self.project
                    || (truthy(&row["fixedMode"])
                        && row["productionId"] == self.bound
                        && !truthy(&row["disconnected"]))),
            "Choose a production in the current scope.",
        )?;
        check(
            !truthy(&row["disconnected"]),
            "Reconnect the project before working with this production.",
        )?;
        if truthy(&row["retired"]) {
            return Err(error(
                409,
                "Restore the parent project or retired production before editing.",
            ));
        }
        Ok(row)
    }

    fn in_scope(&self, row: &Value) -> bool {
        if truthy(&row["retired"]) || truthy(&row["production"]["retired"]) {
            return false;
        }
        self.library
            || if self.project {
                row["production"]["id"] == self.bound
            } else {
                row["id"] == self.bound
            }
    }

    fn releases(&self, key: &str, args: &Value) -> Result<Value> {
        let options = without(args.clone(), &["productionId"]);
        if !key.is_empty() {
            self.production(key)?;
            return self.store.release_list(key, &options);
        }
        let catalog = self.store.catalog("")?;
        let mut rows = Vec::new();
        let mut total = 0;
        for row in array(&catalog["projects"]) {
            if !self.in_scope(row)
                || truthy(&row["projectOnly"])
                || truthy(&row["archived"])
                || !truthy(&row["stats"]["byKind"]["release"]["count"])
            {
                continue;
            }
            let id = text(&row["id"]);
            let mut options = options.clone();
            options["offset"] = json!(offset(args).saturating_sub(total));
            let result = self.store.release_list(id, &options)?;
            total += result["total"].as_u64().unwrap_or_default();
            for item in array(&result["items"]) {
                if rows.len() as u64 == limit(args, 25) {
                    break;
                }
                let mut row = json!({"productionId":id, "production":row["name"], "revision":result["revision"]});
                merge(&mut row, item.clone());
                rows.push(row);
            }
        }
        Ok(page_result(rows, total, offset(args)))
    }

    fn discover(&self, args: &Value) -> Result<Value> {
        let catalog = self.store.catalog("")?;
        let mut results = Vec::new();
        let scoped = truthy(&args["section"]) || truthy(&args["status"]);
        let search = text(&args["search"]).to_lowercase();
        let section = args["section"].as_str().unwrap_or("productions");
        for row in array(&catalog["projects"]) {
            if !self.in_scope(row)
                || (truthy(&args["projectId"]) && row["production"]["id"] != args["projectId"])
                || (truthy(&row["archived"]) && !truthy(&args["includeArchived"]))
                || ![&row["name"], &row["production"]["name"]]
                    .iter()
                    .any(|name| {
                        name.as_str()
                            .is_some_and(|name| name.to_lowercase().contains(&search))
                    })
            {
                continue;
            }
            let project_only = truthy(&row["projectOnly"]);
            let stats = if scoped && !project_only {
                scope_stats(&row["stats"]["browse"], section)
            } else {
                Value::Null
            };
            if scoped && stats.is_null()
                || !match args["status"].as_str() {
                    Some("pending") => truthy(&stats["pending"]),
                    Some("review") => truthy(&stats["review"]),
                    Some("published") => truthy(&stats["staged"]),
                    Some("consumed") => truthy(&stats["consumed"]),
                    _ => true,
                }
            {
                continue;
            }
            let mut result = json!({"name":row["name"], "revision":row["revision"]});
            if let Some(project_id) = row["production"].get("id") {
                result["projectId"] = project_id.clone();
            }
            if project_only {
                result["productions"] = json!(array(&row["production"]["outputs"]).len());
            } else {
                result["productionId"] = row["id"].clone();
                result["mode"] = row["mode"].clone();
                result["archived"] = json!(truthy(&row["archived"]));
                result["files"] = row["stats"]["files"].clone();
                result["staged"] = if stats.is_null() {
                    row["stats"]["staged"].clone()
                } else {
                    stats["staged"].clone()
                };
                if !stats.is_null() {
                    result["consumed"] = json!(truthy(&stats["consumed"]));
                    result["pending"] = stats["pending"].clone();
                    result["openNotes"] = stats["open"].clone();
                    result["updatedAt"] = stats["updatedAt"].clone();
                }
            }
            results.push(result);
        }
        Ok(page(results.into_iter(), offset(args), limit(args, 25)))
    }

    fn propose(&self, key: &str, args: &Value) -> Result<Value> {
        let production = self.production(key)?;
        let folder = self.store.project_folder(key)?;
        let video = production["mode"] == "video";
        let transcript = args["transcript"].as_str();
        let source = args["source"].as_str();
        check(
            if video {
                transcript.is_some()
            } else {
                source.is_none() && transcript.is_none()
            },
            "Use transcript evidence only for video proposals.",
        )?;
        let inputs = if let Some(transcript) = transcript {
            let transcript = capture_video_input(&folder, transcript, "json")?;
            let sources = source
                .map(|source| capture_video_input(&folder, source, "source"))
                .transpose()?;
            query_video_transcript(&folder, &transcript, &json!({"limit":1}))?;
            json!({"transcript":transcript, "sources": sources.into_iter().collect::<Vec<_>>()})
        } else {
            json!({"kind":"slides", "sources":[]})
        };
        let format = args["storyFormat"].as_str();
        let both = format == Some("both");
        check(
            format.is_none() || video,
            "Choose video for a story format.",
        )?;
        let short = args.get("shortBaseRevision").is_some();
        let short_docs = args.get("shortDocuments").is_some();
        check(
            if both {
                short && short_docs && array(&args["documents"]).len() == 3
            } else {
                !short && !short_docs
            },
            "For both formats supply three options and a revision for each.",
        )?;
        let mut spec = json!({"name": "Story options", "model": "Workspace agent", "inputs": inputs,
            "baseRevision": args["baseRevision"], "documents": args["documents"]});
        if let Some(format) = format {
            spec["storyFormat"] = json!(if both { "long" } else { format });
        }
        let companion = both.then(|| json!({"baseRevision": args["shortBaseRevision"], "documents":args["shortDocuments"]}));
        let result = save_arc_round(&folder, key, &spec, companion.as_ref())?;
        let titles = |round: &Value| {
            array(&round["documents"])
                .iter()
                .map(|doc| doc["title"].clone())
                .collect::<Vec<_>>()
        };
        let mut response = json!({"productionId":key, "round":result["round"]["id"], "options":titles(&result["round"])});
        if truthy(&result["companion"]) {
            let round = &result["companion"]["round"];
            response["shortRound"] = round["id"].clone();
            response["shortOptions"] = json!(titles(round));
        }
        Ok(response)
    }
}

fn scope_stats(browse: &Value, section: &str) -> Value {
    if section != "productions" {
        return browse[section].clone();
    }
    let parts = browse.as_object();
    let mut total = json!({"active":0, "review":0, "staged":0, "consumed":0, "open":0,
        "pending":parts.is_none_or(|parts| parts.is_empty()), "updatedAt":""});
    for part in parts.into_iter().flat_map(|parts| parts.values()) {
        for key in ["active", "review", "staged", "consumed", "open"] {
            total[key] = json!(
                total[key].as_u64().unwrap_or_default() + part[key].as_u64().unwrap_or_default()
            );
        }
        total["pending"] = json!(truthy(&total["pending"]) || truthy(&part["pending"]));
        if text(&part["updatedAt"]) > text(&total["updatedAt"]) {
            total["updatedAt"] = part["updatedAt"].clone();
        }
    }
    total
}

fn cancelled(token: &CancellationToken) -> Result<()> {
    if token.is_cancelled() {
        Err(error(499, "This operation was aborted"))
    } else {
        Ok(())
    }
}

fn batch_item(index: usize, result: Result<Value>) -> Value {
    let mut row = json!({"index":index});
    match result {
        Ok(fields) => merge(&mut row, fields),
        Err(err) => row["error"] = json!(err.to_string()),
    }
    row
}

fn batch_result(items: Vec<Value>) -> Value {
    let failed = items.iter().filter(|row| truthy(&row["error"])).count();
    json!({"items":items, "failed":failed})
}

fn process_batch(
    items: &[Value],
    token: &CancellationToken,
    run: impl Fn(&Value) -> Result<Value>,
) -> Result<Value> {
    let mut rows = Vec::new();
    for (index, item) in items.iter().enumerate() {
        cancelled(token)?;
        rows.push(batch_item(index, run(item)));
    }
    Ok(batch_result(rows))
}
