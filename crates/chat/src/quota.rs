use super::*;

pub(super) const THRESHOLD: f64 = 90.;

fn reset(v: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(v.s())
        .ok()
        .map(|t| t.timestamp_millis())
}

/// Keep only the routing and display fields. The provider envelopes also contain
/// billing and account details which do not belong in history or the sidebar.
fn windows(provider: &str, data: &Value, now: i64) -> Vec<Value> {
    let mut rows: Vec<Value> = vec![];
    let mut add = |label: &str, model: &str, used: &Value, reset: Option<i64>| {
        if !used.as_f64().is_some_and(|x| x >= 0.) || reset.is_some_and(|t| t != 0 && t <= now) {
            return;
        }
        if rows
            .iter()
            .any(|r| r["label"] == label && r["model"] == model)
        {
            return;
        }
        rows.push(json!({"label":label,"model":model,"used":used,"reset":reset.filter(|t|*t!=0)}));
    };
    if provider == "codex" {
        let mut limits = json!({"codex":data["rateLimits"]});
        limits.merge(data["rateLimitsByLimitId"].clone());
        for (id, limit) in limits.as_object().unwrap() {
            let model = limit["limitId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            let model = if model == "codex" { "" } else { model };
            for slot in ["primary", "secondary"] {
                let window = &limit[slot];
                let label = match window["windowDurationMins"].n() {
                    10080 => "Weekly".to_owned(),
                    0 => slot.into(),
                    n if n % 60 == 0 => format!("{} hours", n / 60),
                    n => format!("{n} minutes"),
                };
                add(
                    &label,
                    model,
                    &window["usedPercent"],
                    window["resetsAt"]
                        .as_i64()
                        .and_then(|n| n.checked_mul(1000)),
                );
            }
        }
    }
    if provider == "claude" {
        for row in data["limits"].rows() {
            let scope = &row["scope"];
            let model = &scope["model"];
            if scope["surface"].yes() || (scope.yes() && !model.yes()) {
                continue;
            }
            let name = if model.yes() {
                let Some(v) = [&model["display_name"], &model["id"], &row["scope_key"]]
                    .into_iter()
                    .find(|v| !v.s().is_empty())
                else {
                    continue;
                };
                v.s()
            } else {
                if !matches!(
                    row["kind"].s(),
                    "weekly_all" | "session" | "session_all" | "five_hour"
                ) {
                    continue;
                }
                ""
            };
            add(
                if row["group"] == "weekly" {
                    "Weekly"
                } else {
                    "5 hours"
                },
                name,
                if row["percent_precise"].is_null() {
                    &row["percent"]
                } else {
                    &row["percent_precise"]
                },
                reset(&row["resets_at"]),
            );
        }
        let re = Regex::new(r"^(five_hour|seven_day)(?:_(opus|sonnet|haiku|fable))?$").unwrap();
        for (key, row) in data.as_object().into_iter().flatten() {
            if let Some(m) = re.captures(key) {
                let family = m.get(2).map(|s| s.as_str()).unwrap_or_default();
                let mut name = family.to_string();
                if let Some(first) = name.get_mut(0..1) {
                    first.make_ascii_uppercase()
                }
                add(
                    if &m[1] == "seven_day" {
                        "Weekly"
                    } else {
                        "5 hours"
                    },
                    &name,
                    if row["utilization_precise"].is_null() {
                        &row["utilization"]
                    } else {
                        &row["utilization_precise"]
                    },
                    reset(&row["resets_at"]),
                );
            }
        }
    }
    rows
}

pub(super) fn block<'a>(rows: &'a [Value], model: &str) -> Option<&'a Value> {
    let words = |s: &str| {
        format!(
            " {} ",
            s.split(|c: char| !c.is_ascii_alphanumeric())
                .filter(|v| !v.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
                .to_ascii_lowercase()
        )
    };
    let text = words(model);
    rows.iter().find(|row| {
        row["used"].as_f64().unwrap_or(0.) >= THRESHOLD
            && (!row["model"].yes() || text.contains(&words(row["model"].s())))
    })
}

impl Clients {
    async fn read_usage(&self, client: &Value) -> Result<Value> {
        if client["id"] == "codex" {
            return providers::codex::limits(&self.launcher(client)).await;
        }
        let env = &self.env;
        if [
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
        ]
        .iter()
        .any(|name| env.get(*name).is_some_and(|v| !v.is_empty()))
        {
            return Ok(Value::Null);
        }
        let token = match env.get("CLAUDE_CODE_OAUTH_TOKEN").filter(|s| !s.is_empty()) {
            Some(s) => s.clone(),
            None => {
                let dir = env
                    .get("CLAUDE_CONFIG_DIR")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| self.home.join(".claude"));
                let settings: Value =
                    serde_json::from_slice(&tokio::fs::read(dir.join(".credentials.json")).await?)?;
                settings["claudeAiOauth"]["accessToken"].s().to_string()
            }
        };
        if token.is_empty() {
            return Ok(Value::Null);
        }
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let response = http
            .get("https://api.anthropic.com/api/oauth/usage?skip_spend=1")
            .bearer_auth(token)
            .header("anthropic-beta", "oauth-2025-04-20")
            .send()
            .await?;
        if !response.status().is_success() {
            return Ok(Value::Null);
        }
        Ok(response.json().await?)
    }

    pub fn quota_key(client: &Value) -> String {
        format!("{}:{}", client["id"].s(), client["executable"].s())
    }
    pub async fn quota(&self, client: &Value, refresh: bool) -> Vec<Value> {
        let id = client["id"].s();
        if !client["executable"].yes() || !matches!(id, "codex" | "claude") {
            return vec![];
        }
        let slot = clients::cache(&self.windows, &Self::quota_key(client));
        let requested = ms();
        let mut state = slot.lock().await;
        if requested < state.until && (!refresh || requested - state.start < 5000) {
            return state.rows.clone();
        }
        let result = timeout(Duration::from_secs(5), self.read_usage(client)).await;
        let now = ms();
        let rows = result
            .ok()
            .and_then(Result::ok)
            .map(|v| windows(id, &v, now))
            .unwrap_or_default();
        let until = rows
            .iter()
            .filter_map(|row| row["reset"].as_i64())
            .fold(now + 30000, i64::min);
        *state = clients::QuotaCache {
            start: requested,
            until,
            rows: rows.clone(),
        };
        rows
    }
    pub async fn guard(&self, client: &Value, model: &str) -> Result<()> {
        let rows = self.quota(client, false).await;
        let mut key = if model.is_empty() {
            "default".to_string()
        } else {
            model.to_string()
        };
        if rows
            .iter()
            .any(|r| r["model"].yes() && r["used"].as_f64().unwrap_or(0.) >= THRESHOLD)
        {
            let info = self.inspect(client, false).await?;
            if let Some(m) = routing::model(&info, model) {
                key.push(' ');
                key.push_str(m["name"].s())
            }
        }
        check(
            block(&rows, &key).is_none(),
            format!(
                "{} usage has reached the {THRESHOLD}% cutoff. Check Usage for reset times.",
                client["id"].s()
            ),
            409,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn claude_windows_and_precision() {
        let rows = windows(
            "claude",
            &json!({"limits":[{"kind":"weekly_all","group":"weekly","percent":90,"percent_precise":89.9},{"kind":"weekly_scoped","group":"weekly","scope":{"model":{"display_name":"Fable"}},"percent":90}],"seven_day":{"utilization":90},"five_hour":{"utilization":12},"seven_day_opus":{"utilization":95},"extra_usage":{"utilization":100}}),
            0,
        );
        assert_eq!(rows.len(), 4);
        assert_eq!(
            block(&rows, "default · claude-fable-5").unwrap()["model"],
            "Fable"
        );
        assert_eq!(block(&rows, "opus").unwrap()["used"], 95);
        assert!(block(&rows, "sonnet").is_none());
        assert!(block(&rows, "fablet").is_none());
    }
    #[test]
    fn codex_reset_and_scoped_buckets() {
        let data = json!({"rateLimitsByLimitId":{"codex":{"primary":{"usedPercent":89},"secondary":{"usedPercent":90,"resetsAt":10}},"gpt-sol":{"primary":{"usedPercent":100}}}});
        assert_eq!(
            block(&windows("codex", &data, 9999), "astra").unwrap()["used"],
            90
        );
        assert!(block(&windows("codex", &data, 10000), "astra").is_none());
        assert_eq!(
            block(&windows("codex", &data, 10000), "gpt-sol").unwrap()["used"],
            100
        );
    }
}
