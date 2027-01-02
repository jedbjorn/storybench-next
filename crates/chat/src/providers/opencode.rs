use super::*;
use std::path::Path;
use tokio::time::{self, Duration, Instant};

mod events;
mod interactions;
mod transport;

#[cfg(test)]
mod tests;

use events::Turn;
use interactions::{LaunchRules, configuration};
use transport::{Api, CONNECT_TIMEOUT, Notice, Server, cancelled, outdated};

pub(crate) async fn models(launcher: &Launcher) -> Result<Value> {
    // Launcher::catalog owns the discovery deadline. A second deadline here
    // can race it and lose the timeout notice on the way to the UI.
    match discover_models(launcher).await {
        Ok(catalog) => Ok(json!({ "models": catalog.models })),
        Err(error) => {
            let notice = error.downcast::<Notice>()?;
            Ok(json!({ "models": [], "error": notice.to_string() }))
        }
    }
}

async fn discover_models(launcher: &Launcher) -> Result<Catalog> {
    let cancel = CancellationToken::new();
    // Discovery runs in the desktop home. Turns run in a production and
    // must still use that same desktop user's provider keys.
    let mut server = Server::start(
        launcher,
        &launcher.cwd,
        &Value::Null,
        &LaunchRules::new(false, false, false),
        false,
        &cancel,
    )
    .await?;
    let api = server.api.clone();
    let result = server.monitor(get_catalog(&api)).await;
    let result = server.exit_error(result, &cancel).await;
    server.close().await;
    result
}

pub(crate) async fn run(call: Call) -> Result<Value> {
    if call.cancel.is_cancelled() {
        return Err(cancelled());
    }
    let choice = model_choice(&call.model, call.effort.as_deref().unwrap_or_default())?;
    let rules = LaunchRules::new(call.mcp.yes(), call.can_ask(), call.administrative());
    call.on_status("Starting OpenCode");

    let mut server = Server::start(
        &call.launcher,
        &call.chat.0.home,
        &call.mcp,
        &rules,
        call.background,
        &call.cancel,
    )
    .await?;
    let api = server.api.clone();
    let mut turn = Turn::new(&call);
    let result = server
        .monitor(async {
            tokio::select! {
                biased;
                _ = call.cancel.cancelled() => Err(cancelled()),
                result = async {
                    if call.automatic && !choice.is_null() {
                        get_catalog(&api).await?.check_automatic(&choice, &call.model)?;
                    }
                    let session = prepare_session(&api, &call, &choice, &rules).await?;
                    turn.prompt(&api, &session).await
                } => result,
            }
        })
        .await;

    turn.emit_usage(result.is_ok());
    if result.is_err()
        && let Some(path) = turn.active_path()
    {
        let _ = time::timeout(
            Duration::from_millis(1200),
            api.post(&format!("{path}/interrupt"), &json!({})),
        )
        .await;
    }
    let result = server.exit_error(result, &call.cancel).await;
    server.close().await;
    result.map(|()| Value::Null)
}

fn model_choice(model: &str, effort: &str) -> Result<Value> {
    if model.is_empty() {
        return Ok(Value::Null);
    }
    let (provider, id) = model
        .split_once('/')
        .filter(|(provider, id)| {
            !provider.is_empty()
                && !id.is_empty()
                && !model.chars().any(|c| c.is_whitespace() || c == '\u{feff}')
        })
        .ok_or_else(|| anyhow!("Use provider/model for an OpenCode model."))?;
    let mut choice = json!({ "providerID": provider, "id": id });
    if !effort.is_empty() {
        choice["variant"] = json!(effort);
    }
    Ok(choice)
}

async fn prepare_session(
    api: &Api,
    call: &Call,
    choice: &Value,
    rules: &LaunchRules,
) -> Result<String> {
    let resumed = !call.session_id.is_empty();
    let permissions = rules.session();
    let cwd = &call.launcher.cwd;
    let reply = if resumed {
        api.get(&format!("/api/session/{}", identifier(&call.session_id)?))
            .await?
    } else {
        let mut body = json!({
            "title": "Storybench",
            "location": { "directory": cwd },
            "permissions": permissions,
        });
        if !choice.is_null() {
            body["model"] = choice.clone();
        }
        api.post("/api/session", &body).await?
    };
    let session = &reply["data"];
    let id = identifier(session["id"].s())?;
    if !same_directory(&session["location"]["directory"], cwd) || (resumed && id != call.session_id)
    {
        return Err(anyhow!("OpenCode session belongs to a different project."));
    }
    let path = format!("/api/session/{id}");
    if resumed {
        api.patch(&path, &json!({ "permissions": permissions }))
            .await?;
    }
    call.on_session(id);
    if resumed && !choice.is_null() {
        api.post(&format!("{path}/model"), &json!({ "model": choice }))
            .await?;
    }
    Ok(id.to_owned())
}

fn same_directory(directory: &Value, cwd: &Path) -> bool {
    directory
        .as_str()
        .and_then(|path| std::fs::canonicalize(path).ok())
        .zip(std::fs::canonicalize(cwd).ok())
        .is_some_and(|(directory, cwd)| directory == cwd)
}

fn identifier(id: &str) -> Result<&str> {
    if valid_label(id, 200) {
        return Ok(id);
    }
    Err(anyhow!("Invalid OpenCode session or request ID."))
}

fn valid_label(text: &str, max: usize) -> bool {
    !text.is_empty()
        && text.len() <= max
        && text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

fn model_id(model: &Value) -> Option<String> {
    let provider = model["providerID"].as_str()?;
    let id = model["id"].as_str()?;
    Some(format!("{provider}/{id}"))
}

struct Catalog {
    models: Vec<Value>,
    preferred: Value,
}

impl Catalog {
    fn check_automatic(&self, choice: &Value, model: &str) -> Result<()> {
        let provider = &choice["providerID"];
        let preferred = &self.preferred["providerID"];
        let same_provider = if preferred.yes() {
            preferred == provider
        } else {
            let prefix = format!("{}/", provider.s());
            self.models
                .iter()
                .all(|model| model["id"].s().starts_with(&prefix))
        };
        if !same_provider || !self.models.iter().any(|item| item["id"] == model) {
            return Err(anyhow!(
                "OpenCode has different models or providers in this production. Check Main chat in Edit presets before sending."
            ));
        }
        Ok(())
    }
}

fn catalog(models: &Value, preferred: Value) -> Result<Catalog> {
    let models = models
        .as_array()
        .ok_or_else(|| Notice::new("OpenCode returned an invalid model list."))?;
    let default = model_id(&preferred);
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for model in models {
        if model["enabled"] == false
            || model["status"] == "deprecated"
            || (model.get("type").is_some() && model["type"] != "chat")
        {
            continue;
        }
        let Some(id) = model_id(model) else { continue };
        if !seen.insert(id.clone()) {
            continue;
        }
        let name = model["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .unwrap_or(model["id"].s());
        let efforts: Vec<_> = model["variants"]
            .rows()
            .iter()
            .filter_map(|variant| variant["id"].as_str().filter(|id| !id.is_empty()))
            .collect();
        let mut item = json!({ "id": id, "name": name, "efforts": efforts });
        if default.as_ref() == Some(&id) {
            item["default"] = json!(true);
        }
        if let Some(effort) = model["experimental"]["defaultVariant"].as_str()
            && efforts.contains(&effort)
        {
            item["defaultEffort"] = json!(effort);
        }
        result.push(item);
    }
    Ok(Catalog {
        models: result,
        preferred,
    })
}

async fn get_catalog(api: &Api) -> Result<Catalog> {
    let mut events = api.events().await?;
    let early_update = time::timeout(CONNECT_TIMEOUT, async {
        loop {
            match events.next().await?["type"].s() {
                "server.connected" => break Ok::<_, anyhow::Error>(false),
                "model.updated" => break Ok(true),
                _ => {}
            }
        }
    })
    .await
    .map_err(|_| Notice::new("OpenCode did not open its event stream."))??;
    if !api.get("/api/model").await?["data"].is_array() {
        return Err(outdated().into());
    }
    if !early_update {
        let update = async {
            while events.next().await?["type"] != "model.updated" {}
            Ok::<_, anyhow::Error>(())
        };
        tokio::pin!(update);
        let mut watching = true;
        let mut previous = None;
        for waited in (0..8000).step_by(250) {
            let tick = Instant::now() + Duration::from_millis(250);
            if watching {
                match time::timeout_at(tick, &mut update).await {
                    Ok(Ok(())) => break,
                    Ok(Err(_)) => watching = false,
                    Err(_) => {}
                }
            }
            time::sleep_until(tick).await;
            if waited % 1500 == 1250 {
                let next = api.get("/api/model").await?["data"]
                    .as_array()
                    .map(Vec::len)
                    .filter(|count| *count > 0);
                if next.is_some() && next == previous {
                    break;
                }
                previous = next;
            }
        }
    }
    let (list, preferred) = tokio::try_join!(api.get("/api/model"), api.get("/api/model/default"))?;
    catalog(&list["data"], preferred["data"].clone())
}
