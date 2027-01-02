use super::*;
use clients::{valid_effort, valid_model};
use futures_util::future::join_all;

mod models;
mod preferences;
#[cfg(test)]
mod tests;

use models::{lead_defaults, ordered_lead, preferred_lead, recommendations};
pub(crate) use models::{lead_model, model};
use preferences::{agent, configured, current, key, state};

const LABELS: [(&str, &str); 5] = [
    ("lead", "Main chat"),
    ("design", "Creative design"),
    ("bulk", "Edit assembly and technical checks"),
    ("research", "Briefs and story options"),
    ("review", "Output QA"),
];
const NO_CLI: &str = "No coding CLI found. Install and sign in to a supported agent.";
const MODEL_CHANGED: &str = "The available models changed. Refresh and check your selection.";

fn role_label(role: &str) -> Option<&'static str> {
    LABELS
        .iter()
        .find(|(id, _)| *id == role)
        .map(|(_, label)| *label)
}

pub fn valid_agent(selector: &Value) -> bool {
    agent(selector).is_some()
}

fn offers_effort(model: Option<&Value>, effort: &str) -> bool {
    effort.is_empty() || model.is_some_and(|row| row["efforts"].rows().iter().any(|e| e == effort))
}

fn candidate(catalogs: &[Value], row: &Value) -> Result<()> {
    let provider = row["provider"].s();
    let id = row["model"].s();
    let effort = row["effort"].s();
    let catalog = catalogs
        .iter()
        .find(|catalog| catalog["id"] == provider)
        .ok_or_else(|| error(400, format!("{provider} is unavailable.")))?;
    let name = catalog["name"].s();
    require(
        !catalog["signInRequired"].yes(),
        format!("{name} is signed out. Sign in and refresh."),
    )?;
    let selected = model(catalog, id);
    require(
        id.is_empty() || selected.is_some(),
        format!("Model {id} is unavailable. Check the selected CLIs and refresh models."),
    )?;
    require(offers_effort(selected, effort), {
        let label = if id.is_empty() {
            "The CLI default model"
        } else {
            id
        };
        format!(
            "{label} does not offer effort {effort}. Choose an advertised effort or the CLI default."
        )
    })?;
    let model_name = selected.map_or("", |row| row["name"].s());
    if let Some(window) = quota::block(catalog["windows"].rows(), &format!("{id} {model_name}")) {
        let subject = join_nonempty(&[name, window["model"].s()]);
        let threshold = quota::THRESHOLD;
        return Err(error(
            429,
            format!(
                "{subject} usage has reached the {threshold}% cutoff. Check Usage for reset times."
            ),
        ));
    }
    Ok(())
}

fn join_nonempty(parts: &[&str]) -> String {
    parts
        .iter()
        .copied()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

// Keep the first failure unless a quota cutoff occurs. A quota failure is
// what enables the caller to consider the existing per-turn quota override.
fn first_available<'a>(
    catalogs: &[Value],
    choices: impl IntoIterator<Item = &'a Value>,
) -> Result<Option<&'a Value>> {
    let mut failure = None;
    for row in choices {
        match candidate(catalogs, row) {
            Ok(()) => return Ok(Some(row)),
            Err(error) if failure.is_none() || status(&error) == 429 => failure = Some(error),
            Err(_) => {}
        }
    }
    failure.map_or(Ok(None), Err)
}

fn recommended_choices(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .filter_map(|row| row.get("choice").cloned())
        .collect()
}

fn plan_from(catalogs: Vec<Value>, desktop: &Value) -> Value {
    let mut warnings = Vec::new();
    if catalogs.is_empty() {
        warnings.push(NO_CLI.to_owned());
    }
    for catalog in &catalogs {
        let name = catalog["name"].s();
        if catalog["signInRequired"].yes() {
            unique(
                &mut warnings,
                format!("{name} is signed out. Sign in and refresh."),
            );
        } else if catalog["error"].yes() {
            unique(&mut warnings, format!("{name}: {}", catalog["error"].s()));
        } else if catalog["models"].rows().is_empty() {
            unique(
                &mut warnings,
                format!("{name} returned no models. Check sign-in and refresh."),
            );
        }
    }
    let settings = current(desktop);
    let preset = settings["preset"].s();
    let mut suggested = json!({});
    let mut roles = Vec::with_capacity(LABELS.len());
    for (id, label) in LABELS {
        let choices = if let Some(choices) = configured(&settings, id) {
            choices.to_vec()
        } else {
            let rows = recommendations(&catalogs, preset, id);
            let choices = recommended_choices(&rows);
            suggested[id] = json!(rows);
            choices
        };
        let mut available = false;
        for choice in &choices {
            match candidate(&catalogs, choice) {
                Ok(()) => available = true,
                Err(error) => unique(&mut warnings, format!("{label} · {error}")),
            }
        }
        if !available {
            let warning = if id == "lead" {
                "Main chat has no available choices. Check sign-in or open Edit presets.".to_owned()
            } else {
                format!("{label} has no available choices. Main chat will handle this work.")
            };
            unique(&mut warnings, warning);
        }
        roles.push(json!({"id": id, "label": label, "choices": choices}));
    }
    let customized: Vec<_> = desktop["edits"]
        .as_object()
        .into_iter()
        .flat_map(|edits| edits.keys())
        .collect();
    let mut output = state(&settings);
    output["customized"] = json!(customized);
    output["roles"] = json!(roles);
    output["catalogs"] = json!(catalogs);
    output["recommendations"] = suggested;
    output["warnings"] = json!(warnings);
    output
}

fn worker_selection(input: &Value) -> Result<(&str, Option<&str>)> {
    let named = input.get("agent").and_then(agent);
    require(
        input.fields(&["role", "agent"])
            && key(&input["role"])
            && (!input.has("agent") || named.is_some()),
        "Choose only a worker role. Change model choices in Edit presets.",
    )?;
    let role = input["role"].s();
    require(
        role != "lead" && role_label(role).is_some(),
        "Unknown delegation role. Choose a worker role in the active preset.",
    )?;
    Ok((role, named))
}

fn resolve_from(
    catalogs: &[Value],
    settings: &Value,
    role: &str,
    agent: Option<&str>,
) -> Result<Value> {
    let preset = settings["preset"].s();
    let mut rows = Vec::new();
    let defaults;
    let own = match configured(settings, role) {
        Some(choices) => choices,
        None => {
            rows = recommendations(catalogs, preset, role);
            defaults = recommended_choices(&rows);
            &defaults
        }
    };
    if let Some(agent) = agent {
        return named_agent(catalogs, settings, role, own, agent);
    }
    if let Some(choice) = first_available(catalogs, own)? {
        return Ok(choice.clone());
    }
    let detail = if rows.is_empty() {
        "Edit this preset to add a model.".to_owned()
    } else {
        let reasons = rows
            .iter()
            .map(|row| {
                join_nonempty(&[row["family"].s(), row["effort"].s(), row["unavailable"].s()])
            })
            .collect::<Vec<_>>()
            .join(", ");
        format!("{reasons}.")
    };
    let label = role_label(role).expect("validated worker role");
    Err(error(
        400,
        format!("No eligible choices for {label}. {detail}"),
    ))
}

fn named_agent(
    catalogs: &[Value],
    settings: &Value,
    role: &str,
    own: &[Value],
    agent: &str,
) -> Result<Value> {
    let preset = settings["preset"].s();
    let mut pool = own.to_vec();
    let others = LABELS
        .iter()
        .map(|(id, _)| *id)
        .filter(|id| *id != "lead" && *id != role);
    for id in others.chain(["lead"]) {
        match configured(settings, id) {
            Some(choices) => pool.extend_from_slice(choices),
            None => pool.extend(recommended_choices(&recommendations(catalogs, preset, id))),
        }
    }
    let mut seen = HashSet::new();
    pool.retain(|row| seen.insert(row.to_string()));
    let search = agent.to_lowercase();
    let words: Vec<_> = search
        .split(|c| js_whitespace(c) || matches!(c, ',' | '·'))
        .filter(|word| !word.is_empty())
        .collect();
    let matches = pool.iter().filter(|row| {
        let provider = row["provider"].s();
        let id = row["model"].s();
        let catalog = catalogs.iter().find(|catalog| catalog["id"] == provider);
        let client_name = catalog.map_or("", |catalog| catalog["name"].s());
        let model_name = catalog
            .and_then(|catalog| {
                catalog["models"]
                    .rows()
                    .iter()
                    .find(|model| model["id"] == id)
            })
            .map_or("", |model| model["name"].s());
        let description =
            join_nonempty(&[provider, client_name, id, model_name, row["effort"].s()])
                .to_lowercase();
        words.iter().all(|word| description.contains(word))
    });
    if let Some(choice) = first_available(catalogs, matches)? {
        return Ok(choice.clone());
    }
    let approved = pool
        .iter()
        .map(|row| {
            let id = row["model"].s();
            let default;
            let name = if id.is_empty() {
                default = format!("{} default", row["provider"].s());
                &default
            } else {
                id
            };
            join_nonempty(&[name, row["effort"].s()])
        })
        .collect::<Vec<_>>()
        .join(", ");
    let approved = if approved.is_empty() {
        "none"
    } else {
        &approved
    };
    Err(error(
        400,
        format!(
            "{agent} is not in the {preset} preset. Approved agents: {approved}. The creator can add it in Edit presets."
        ),
    ))
}

fn lead_result(settings: &Value, choice: &Value, automatic: bool) -> Value {
    let mut lead = json!({"preset": settings["preset"]});
    lead.merge(choice.clone());
    lead["automatic"] = json!(automatic);
    lead
}

fn configured_lead(
    catalogs: &[Value],
    settings: &Value,
    choices: &[Value],
    overridden: bool,
) -> Result<Value> {
    let failure = match first_available(catalogs, choices) {
        Ok(Some(choice)) => return Ok(lead_result(settings, choice, false)),
        Ok(None) => None,
        Err(error) => Some(error),
    };
    let mut message = if overridden {
        "Choose another model or provider for this chat.".to_owned()
    } else {
        "Main chat has no available choices. Open Edit presets to update Main chat.".to_owned()
    };
    let mut code = 409;
    if let Some(failure) = failure {
        message.push(' ');
        message.push_str(&failure.to_string());
        if status(&failure) == 429 {
            code = 429;
        }
    }
    Err(error(code, message))
}

fn default_lead(catalogs: &[Value], settings: &Value, signed_out: &[String]) -> Result<Value> {
    let choices = lead_defaults(catalogs);
    if let Some(choice) = first_available(catalogs, &choices)? {
        return Ok(lead_result(settings, choice, true));
    }
    let message = if signed_out.is_empty() {
        NO_CLI.to_owned()
    } else {
        format!(
            "Sign in to {} or open Edit presets to update Main chat.",
            signed_out.join(", ")
        )
    };
    Err(error(409, message))
}

fn lead_preview(lead: &Value, client: &Value, info: &Value) -> Result<Value> {
    check(
        !info["signInRequired"].yes(),
        format!("Sign in to {} and refresh.", client["name"].s()),
        409,
    )?;
    let (id, effort) = (lead["model"].s(), lead["effort"].s());
    let selected = model(info, id);
    check(
        (id.is_empty() || selected.is_some()) && offers_effort(selected, effort),
        MODEL_CHANGED,
        409,
    )?;
    let preview_model = if id.is_empty() {
        selected.map_or("", |row| row["id"].s())
    } else {
        id
    };
    let preview_effort = if effort.is_empty() {
        selected.map_or("", |row| row["defaultEffort"].s())
    } else {
        effort
    };
    Ok(json!({"model": preview_model, "effort": preview_effort}))
}

impl Chat {
    pub fn preset_state(&self) -> Value {
        self.settings().map_or_else(
            |_| json!({"revision": "unavailable"}),
            |settings| state(&settings),
        )
    }

    pub(crate) fn settings(&self) -> Result<Value> {
        Ok(current(&preferences::load(&self.0.home)?))
    }

    pub(crate) fn summary(&self) -> Result<Value> {
        let roles: Vec<_> = LABELS
            .iter()
            .map(|(id, label)| json!({"id": id, "label": label}))
            .collect();
        Ok(json!({"preset": self.settings()?["preset"], "roles": roles}))
    }

    pub(crate) async fn delegation(&self, data: &Value) -> Result<Value> {
        preferences::request(data)?;
        if data["action"] != "read" {
            let _editing = self.0.settings.lock();
            let mut desktop = preferences::load(&self.0.home)?;
            let event = preferences::edit(&mut desktop, data)?;
            preferences::save(&self.0.home, &desktop)?;
            if let Some(event) = event {
                self.cost_routing(&event);
            }
            if data["compact"] == true {
                return Ok(state(&self.settings()?));
            }
        }
        self.plan(data["refresh"] == true).await
    }

    fn installed(&self) -> Vec<Value> {
        self.available()
            .into_iter()
            .filter(|client| client["executable"].yes())
            .collect()
    }

    async fn routing_catalog(&self, client: &Value, refresh: bool, metered: bool) -> Value {
        let inspect = self.0.clients.inspect(client, refresh);
        if !metered {
            return models::catalog(client, &inspect.await.unwrap_or_default());
        }
        let quota = self.0.clients.quota(client, false);
        let (info, windows) = tokio::join!(inspect, quota);
        let mut catalog = models::catalog(client, &info.unwrap_or_default());
        catalog["windows"] = json!(windows);
        catalog
    }

    pub(crate) async fn plan(&self, refresh: bool) -> Result<Value> {
        let installed = self.installed();
        let catalogs = join_all(
            installed
                .iter()
                .map(|client| self.routing_catalog(client, refresh, false)),
        )
        .await;
        Ok(plan_from(catalogs, &preferences::load(&self.0.home)?))
    }

    fn check_current(&self, settings: &Value) -> Result<()> {
        check(
            self.settings()? == *settings,
            "Delegation settings changed. Request the job again.",
            409,
        )
    }

    pub(crate) async fn resolve(
        &self,
        input: &Value,
        settings: &Value,
        allow_over_quota: bool,
    ) -> Result<Value> {
        let (role, agent) = worker_selection(input)?;
        let result = self.resolve_worker(settings, role, agent, true).await;
        match result {
            Err(error) if allow_over_quota && status(&error) == 429 => {
                self.resolve_worker(settings, role, agent, false).await
            }
            result => result,
        }
    }

    async fn resolve_worker(
        &self,
        settings: &Value,
        role: &str,
        agent: Option<&str>,
        metered: bool,
    ) -> Result<Value> {
        let installed = self.installed();
        let catalogs = join_all(
            installed
                .iter()
                .map(|client| self.routing_catalog(client, false, metered)),
        )
        .await;
        self.check_current(settings)?;
        resolve_from(&catalogs, settings, role, agent)
    }

    async fn route_lead(
        &self,
        refresh: bool,
        override_choice: Option<&Value>,
        metered: bool,
    ) -> Result<Value> {
        let settings = self.settings()?;
        let override_choices = override_choice
            .map(preferences::choice)
            .transpose()?
            .map(|choice| [choice]);
        let choices = match &override_choices {
            Some(choices) => Some(choices.as_slice()),
            None => configured(&settings, "lead"),
        };
        let installed = self.installed();
        if let Some(choices) = choices {
            let catalogs = join_all(
                installed
                    .iter()
                    .filter(|client| {
                        choices
                            .iter()
                            .any(|choice| choice["provider"] == client["id"])
                    })
                    .map(|client| self.routing_catalog(client, refresh, metered)),
            )
            .await;
            self.check_current(&settings)?;
            return configured_lead(&catalogs, &settings, choices, override_choice.is_some());
        }
        let mut available = Vec::new();
        let mut signed_out = Vec::new();
        for client in ordered_lead(&installed) {
            let catalog = self.routing_catalog(client, refresh, metered).await;
            if catalog["signInRequired"].yes() {
                signed_out.push(catalog["name"].s().to_owned());
                continue;
            }
            if let Some(choice) = preferred_lead(&catalog)
                && candidate(std::slice::from_ref(&catalog), &choice).is_ok()
            {
                self.check_current(&settings)?;
                return Ok(lead_result(&settings, &choice, true));
            }
            available.push(catalog);
        }
        self.check_current(&settings)?;
        default_lead(&available, &settings, &signed_out)
    }

    pub(crate) async fn selected_lead(
        &self,
        refresh: bool,
        choice: Option<&Value>,
    ) -> Result<Value> {
        let state_before = state(&self.settings()?);
        let (lead, over_quota) = match self.route_lead(refresh, choice, true).await {
            Err(error) if status(&error) == 429 => {
                (self.route_lead(false, choice, false).await?, true)
            }
            result => (result?, false),
        };
        let client = self
            .installed()
            .into_iter()
            .find(|client| client["id"] == lead["provider"])
            .ok_or_else(|| {
                error(
                    400,
                    "CLI not found. Check the installation and reopen chat.",
                )
            })?;
        let info = self.0.clients.inspect(&client, false).await?;
        let preview = lead_preview(&lead, &client, &info)?;
        check(
            state(&self.settings()?)["revision"] == state_before["revision"],
            "The preset changed. Check the new selection and send again.",
            409,
        )?;
        let selection = sha256(
            json!([state_before, lead, preview, info["stamp"], choice.is_some()]).to_string(),
        );
        Ok(json!({
            "lead": lead,
            "overQuota": over_quota,
            "choice": lead.only(&["provider", "model", "effort"]),
            "state": state_before,
            "info": info,
            "client": client,
            "preview": preview,
            "selection": selection,
        }))
    }
}
