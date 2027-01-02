use super::*;
use tempfile::tempdir;

fn entry(id: &str, name: &str, efforts: &[&str]) -> Value {
    json!({"id": id, "name": name, "efforts": efforts})
}

fn client(id: &str, entries: &[Value]) -> Value {
    json!({"id": id, "name": id, "models": entries})
}

fn selector(provider: &str, model: &str, effort: &str) -> Value {
    json!({"provider": provider, "model": model, "effort": effort})
}

fn role<'a>(plan: &'a Value, id: &str) -> &'a Value {
    plan["roles"]
        .rows()
        .iter()
        .find(|row| row["id"] == id)
        .unwrap()
}

fn models(choices: &Value) -> Vec<&str> {
    choices.rows().iter().map(|row| row["model"].s()).collect()
}

#[test]
fn standards_are_ranked_by_numeric_versions_and_ignore_specialized_models() {
    let rows = [
        "gpt-6.20-sol-pro",
        "gpt-6.21-sol-mini",
        "gpt-6.22-sol-preview",
        "gpt-6.30-solar",
        "gpt-6.32-sol-fast",
        "gpt-6.31-sol-healthcare",
        "sonnet",
    ];
    let mut entries: Vec<_> = rows.iter().map(|id| entry(id, id, &[])).collect();
    assert_eq!(lead_model(&client("codex", &entries)), "");
    entries.push(entry("gpt-6.2-sol", "GPT 6.2 Sol", &["high"]));
    entries.push(entry("gpt-6.10-sol", "GPT 6.10 Sol (preview rollout)", &[]));
    let codex = client("codex", &entries);
    assert_eq!(lead_model(&codex), "gpt-6.10-sol");
    assert_eq!(
        preferred_lead(&codex),
        Some(selector("codex", "gpt-6.10-sol", ""))
    );
    let chosen = recommendations(&[codex], "eco", "bulk");
    assert_eq!(
        chosen[1]["choice"],
        selector("codex", "gpt-6.2-sol", "high")
    );

    let sonnet = [
        json!({"id":"default","name":"Default (recommended) · Sonnet 5.6","default":true}),
        entry("claude-sonnet-5-5", "Sonnet 5.5", &["high"]),
        entry("sonnet", "Sonnet 5.5 · claude-sonnet-5-5", &["High"]),
    ];
    assert_eq!(
        preferred_lead(&client("claude", &sonnet)),
        Some(selector("claude", "sonnet", "High"))
    );
}

#[test]
fn family_ties_prefer_native_provider_then_alias_then_lexical_order() {
    let mut catalogs = vec![
        client("opencode", &[entry("astra", "Astra 6.3", &["High"])]),
        client(
            "codex",
            &[
                entry("gpt-a", "Astra 6.3", &["High"]),
                entry("gpt_a", "Astra 6.3", &["High"]),
            ],
        ),
    ];
    assert_eq!(
        recommendations(&catalogs, "balanced", "design")[0]["choice"],
        selector("codex", "gpt_a", "High")
    );
    catalogs[1]["models"]
        .as_array_mut()
        .unwrap()
        .push(entry("astra", "Astra 6.3", &["HIGH"]));
    assert_eq!(
        recommendations(&catalogs, "balanced", "design")[0]["choice"],
        selector("codex", "astra", "HIGH")
    );
    catalogs[0]["models"][0]["name"] = json!("Astra 6.10");
    assert_eq!(
        recommendations(&catalogs, "balanced", "design")[0]["choice"],
        selector("opencode", "astra", "High")
    );
}

#[test]
fn accented_aliases_sort_by_base_letter_accent_and_case() {
    for (before, after) in [
        ("modèle", "zeta"),
        ("model", "modèl"),
        ("modél", "modèl"),
        ("modèl", "Modèl"),
        ("mode\u{300}l", "modèl"),
    ] {
        let catalog = client(
            "codex",
            &[entry(before, "Sol 6.2", &[]), entry(after, "Sol 6.2", &[])],
        );
        assert_eq!(lead_model(&catalog), before);
    }
}

#[test]
fn opencode_automatic_lead_stays_on_the_default_account() {
    let mut entries = vec![
        json!({"id":"chosen/opus","name":"Opus","default":true}),
        entry("chosen/anthropic/claude-sonnet-5-5", "Sonnet 5.5", &[]),
        entry("other/openai/gpt-6.2-sol", "GPT 6.2 Sol", &[]),
    ];
    assert_eq!(
        lead_model(&client("opencode", &entries)),
        "chosen/anthropic/claude-sonnet-5-5"
    );
    entries[0]["default"] = json!(false);
    assert_eq!(lead_model(&client("opencode", &entries)), "");
    entries[2]["id"] = json!("chosen/openai/gpt-6.2-sol");
    assert_eq!(
        lead_model(&client("opencode", &entries)),
        "chosen/openai/gpt-6.2-sol"
    );
    assert_eq!(lead_model(&Value::Null), "");
}

#[test]
fn public_catalogs_filter_private_fields_and_signed_out_entries() {
    let cli = json!({"id":"claude","name":"Claude Code","executable":"/cli"});
    let mut info = json!({"stamp":"private","version":"2.1","error":"Offline","models":[
        {"id":"", "name":"Empty"},
        {"id":"--flag", "name":"Invalid"},
        {"id":"sonnet", "name":"", "efforts":["","high","two words"], "default":true, "defaultEffort":"high"},
        {"id":"opus", "efforts":["high"], "default":false, "defaultEffort":"medium"}
    ]});
    assert_eq!(
        models::catalog(&cli, &info),
        json!({
            "id":"claude","name":"Claude Code","version":"2.1","error":"Offline",
            "models":[{"id":"sonnet","name":"sonnet","efforts":["high"],"default":true,"defaultEffort":"high"},
                      {"id":"opus","name":"opus","efforts":["high"]}]
        })
    );
    info["signInRequired"] = json!(true);
    assert_eq!(models::catalog(&cli, &info)["models"], json!([]));
}

#[test]
fn plans_follow_built_in_role_orders_and_distinguish_empty_custom_routes() {
    let catalogs = vec![
        client(
            "codex",
            &[
                entry("astra", "Astra 6.3", &["medium", "high"]),
                entry("sol", "Sol 6.2", &["high"]),
            ],
        ),
        client(
            "claude",
            &[
                entry("fable", "Fable 5", &["high"]),
                entry("opus", "Opus 5", &["medium", "high"]),
                entry("sonnet", "Sonnet 5", &["high"]),
            ],
        ),
    ];
    let mut desktop = json!({"format":2,"preset":"balanced","edits":{}});
    let plan = plan_from(catalogs.clone(), &desktop);
    assert_eq!(
        models(&role(&plan, "design")["choices"]),
        ["astra", "fable", "opus"]
    );
    assert_eq!(
        models(&role(&plan, "bulk")["choices"]),
        ["opus", "sonnet", "sol"]
    );
    assert_eq!(
        role(&plan, "bulk")["choices"],
        role(&plan, "research")["choices"]
    );
    assert_eq!(
        models(&role(&plan, "review")["choices"]),
        ["opus", "astra", "fable"]
    );
    assert_eq!(models(&role(&plan, "lead")["choices"]), ["sol", "sonnet"]);

    desktop["preset"] = json!("eco");
    let eco = plan_from(catalogs.clone(), &desktop);
    assert_eq!(
        eco["recommendations"]["design"][2]["unavailable"],
        "Effort unavailable"
    );
    assert_eq!(models(&role(&eco, "review")["choices"]), ["sonnet", "sol"]);

    desktop["preset"] = json!("quality");
    desktop["edits"]["quality"] = json!([
        {"id":"design","label":"A renamed role","choices":[]},
        {"id":"research","label":"Story"}
    ]);
    let quality = plan_from(catalogs, &desktop);
    assert_eq!(
        role(&quality, "design"),
        &json!({"id":"design","label":"Creative design","choices":[]})
    );
    assert!(!quality["recommendations"].has("design"));
    assert_eq!(models(&role(&quality, "research")["choices"]), ["astra"]);
    assert_eq!(
        models(&role(&quality, "review")["choices"]),
        ["opus", "astra"]
    );
    assert_eq!(quality["customized"], json!(["quality"]));
}

#[test]
fn worker_selection_prioritizes_own_role_and_names_only_choices_in_the_preset() {
    let alpha = selector("codex", "a-v4", "focus");
    let beta = selector("claude", "vendor/b-v3", "fast");
    let mut catalogs = vec![
        client("codex", &[entry("a-v4", "Astra 4", &["focus"])]),
        client(
            "claude",
            &[
                entry("vendor/b-v3", "Opus 3", &["fast"]),
                entry("fable", "Fable", &["medium"]),
                entry("sonnet-9", "Sonnet 9", &["high"]),
            ],
        ),
    ];
    let settings = json!({"preset":"quality","roles":[
        {"id":"design","choices":[alpha, beta]},
        {"id":"bulk","choices":[beta]},
        {"id":"lead","choices":[alpha]}
    ]});
    let choose =
        |catalogs: &[Value], role: &str, agent| resolve_from(catalogs, &settings, role, agent);
    assert_eq!(choose(&catalogs, "design", None).unwrap(), alpha);
    assert_eq!(choose(&catalogs, "bulk", Some("astra")).unwrap(), alpha);
    assert_eq!(
        choose(&catalogs, "design", Some("fable")).unwrap()["model"],
        "fable"
    );
    for agent in ["opus", "Opus 3", "claude", "vendor/b-v3", "opus,·fast"] {
        assert_eq!(choose(&catalogs, "design", Some(agent)).unwrap(), beta);
    }
    let error = choose(&catalogs, "design", Some("sonnet"))
        .unwrap_err()
        .to_string();
    assert!(error.contains(
        "sonnet is not in the quality preset. Approved agents: a-v4 focus, vendor/b-v3 fast"
    ));
    catalogs[1]["models"] = json!([]);
    assert!(
        choose(&catalogs, "design", Some("b-v3"))
            .unwrap_err()
            .to_string()
            .contains("Model vendor/b-v3 is unavailable")
    );

    for input in [
        json!({"role":"design","provider":"codex"}),
        json!({"role":"design","model":"a-v4"}),
        json!({"role":"design","effort":""}),
        json!({"role":"design","agent":null}),
        json!({"role":"design","agent":"a\nb"}),
        json!({"role":" lead "}),
    ] {
        assert!(
            worker_selection(&input)
                .unwrap_err()
                .to_string()
                .starts_with("Choose only a worker role")
        );
    }
    for input in [json!({"role":"lead"}), json!({"role":"invalid"})] {
        assert!(
            worker_selection(&input)
                .unwrap_err()
                .to_string()
                .starts_with("Unknown delegation role")
        );
    }
    let request = json!({"role":"design","agent":"\u{feff}opus\u{a0}"});
    assert_eq!(
        worker_selection(&request).unwrap(),
        ("design", Some("opus"))
    );
    assert!(valid_agent(&json!("🎬".repeat(60))));
    assert!(!valid_agent(&json!("🎬".repeat(61))));
}

#[test]
fn quota_never_retargets_explicit_leads_and_later_eligible_workers_win() {
    let mut catalogs = vec![client(
        "claude",
        &[
            json!({"id":"fable","name":"Claude Fable","default":true,"efforts":["high"],"defaultEffort":"high"}),
            entry("sonnet", "Sonnet", &["high"]),
        ],
    )];
    catalogs[0]["windows"] = json!([{"used":90,"model":"Fable"},{"used":89.9,"model":""}]);
    let fable = selector("claude", "", "high");
    let sonnet = selector("claude", "sonnet", "");
    let removed = selector("claude", "retired", "");
    let settings = json!({"preset":"eco","roles":[
        {"id":"design","choices":[removed,fable,sonnet]},
        {"id":"lead","choices":[removed,fable,sonnet]}
    ]});
    assert_eq!(
        resolve_from(&catalogs, &settings, "design", None).unwrap(),
        sonnet
    );
    let error =
        configured_lead(&catalogs, &settings, std::slice::from_ref(&fable), true).unwrap_err();
    assert_eq!(status(&error), 429);
    assert!(
        error
            .to_string()
            .contains("Choose another model or provider for this chat. claude Fable usage")
    );
    assert_eq!(
        configured_lead(
            &catalogs,
            &settings,
            configured(&settings, "lead").unwrap(),
            false
        )
        .unwrap(),
        json!({"preset":"eco","provider":"claude","model":"sonnet","effort":"","automatic":false})
    );
    let error = first_available(&catalogs, &[removed, fable.clone()]).unwrap_err();
    assert_eq!(status(&error), 429);
    catalogs[0].drop_key("windows");
    assert_eq!(
        configured_lead(&catalogs, &settings, std::slice::from_ref(&fable), true).unwrap()["model"],
        ""
    );
    assert_eq!(
        lead_preview(&fable, &catalogs[0], &catalogs[0]).unwrap(),
        json!({"model":"fable","effort":"high"})
    );
    catalogs[0]["models"][0]["efforts"] = json!(["low"]);
    let error = lead_preview(&fable, &catalogs[0], &catalogs[0]).unwrap_err();
    assert_eq!(status(&error), 409);
    assert_eq!(error.to_string(), MODEL_CHANGED);
}

#[test]
fn automatic_cli_defaults_prefer_catalogs_with_models_and_report_sign_in() {
    let settings = json!({"preset":"balanced"});
    let catalogs = [
        client("codex", &[]),
        client("opencode", &[entry("private/custom", "Local model", &[])]),
    ];
    assert_eq!(
        default_lead(&catalogs, &settings, &[]).unwrap(),
        json!({"preset":"balanced","provider":"opencode","model":"","effort":"","automatic":true})
    );
    assert_eq!(
        default_lead(&catalogs[..1], &settings, &[]).unwrap()["provider"],
        "codex"
    );
    let err = default_lead(&[], &settings, &["Codex".into(), "Claude Code".into()]).unwrap_err();
    assert_eq!(status(&err), 409);
    assert_eq!(
        err.to_string(),
        "Sign in to Codex, Claude Code or open Edit presets to update Main chat."
    );
}

#[test]
fn preferences_keep_legacy_defaults_and_canonical_revisions() {
    let temp = tempdir().unwrap();
    let home = temp.path();
    let directory = home.join(".local/state/storybench-next");
    fs::create_dir_all(&directory).unwrap();
    fs::write(
        directory.join("delegation-presets.json"),
        r#"{"preset":"quality"}"#,
    )
    .unwrap();
    let mut desktop = preferences::load(home).unwrap();
    let initial = current(&desktop);
    assert_eq!(initial, json!({"preset":"balanced"}));
    assert_eq!(
        state(&initial)["revision"],
        "80684c741c8e5989355f3579253b5eac9de0c59aadc73fc5543c7a9a443c06d6"
    );
    let save = json!({"action":"save","preset":"eco","roles":[{"choices":[],"label":"  Renamed  ","id":"design"}]});
    preferences::request(&save).unwrap();
    assert!(preferences::edit(&mut desktop, &save).unwrap().is_some());
    preferences::save(home, &desktop).unwrap();
    let file = directory.join("delegation-presets-v2.json");
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "{\"format\":2,\"preset\":\"eco\",\"edits\":{\"eco\":[{\"id\":\"design\",\"label\":\"Creative design\",\"choices\":[]}]}}\n"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o077, 0);
    }
    let current_state = state(&current(&preferences::load(home).unwrap()));
    assert_eq!(
        current_state["revision"],
        "bd9c037fa35eaa66aaf2c3c95501d1605589f6cee50ef29da2d90ed89678c40a"
    );
    let stale = json!({"action":"reset","preset":"eco","expected":state(&initial)["revision"]});
    assert_eq!(
        status(&preferences::edit(&mut desktop, &stale).unwrap_err()),
        409
    );
    assert_eq!(desktop["preset"], "eco");
    assert!(preferences::edit(&mut desktop, &save).unwrap().is_none());
    assert_eq!(
        fs::read_to_string(directory.join("delegation-presets.json")).unwrap(),
        r#"{"preset":"quality"}"#
    );
}

#[test]
fn preferences_reject_bad_files_and_non_schema_requests() {
    let temp = tempdir().unwrap();
    let home = temp.path();
    let directory = home.join(".local/state/storybench-next");
    fs::create_dir_all(&directory).unwrap();
    let file = directory.join("delegation-presets-v2.json");
    fs::write(&file, r#"{"format":1,"preset":"quality","edits":{}}"#).unwrap();
    assert!(
        preferences::load(home)
            .unwrap_err()
            .to_string()
            .starts_with("Unreadable delegation settings.")
    );
    let other = home.join("another-link");
    fs::hard_link(&file, other).unwrap();
    assert_eq!(
        preferences::load(home).unwrap_err().to_string(),
        "Invalid delegation settings file"
    );
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    assert_eq!(
        preferences::load(home).unwrap_err().to_string(),
        "Invalid delegation settings file"
    );
    #[cfg(unix)]
    {
        fs::remove_dir(&file).unwrap();
        std::os::unix::fs::symlink(home, &file).unwrap();
        assert_eq!(
            preferences::load(home).unwrap_err().to_string(),
            "Invalid delegation settings file"
        );
    }
    for request in [
        json!({"action":"select","preset":"unknown"}),
        json!({"action":"select","preset":"eco","expected":"0".repeat(64)}),
        json!({"action":"read","refresh":null}),
        json!({"action":"reset","preset":"eco","projectId":"project"}),
        json!({"action":"save","preset":"eco","roles":[]}),
        json!({"action":"save","preset":"eco","roles":[{"id":"design","label":"x"},{"id":"design","label":"y"}]}),
        json!({"action":"save","preset":"eco","roles":[{"id":"design","label":"x","choices":null}]}),
        json!({"action":"save","preset":"eco","roles":[{"id":"lead","label":"x","choices":[selector("codex","--bad","")]}]}),
    ] {
        assert!(preferences::request(&request).is_err(), "{request}");
    }
}

struct TestHost;

#[async_trait::async_trait]
impl Host for TestHost {
    async fn call(&self, op: &str, _: Value) -> Result<Value> {
        panic!("routing called host operation {op}");
    }
}

#[tokio::test]
async fn desktop_state_is_shared_and_stale_selection_cannot_start_a_route() {
    let temp = tempdir().unwrap();
    let home = temp.path().join("home");
    fs::create_dir(&home).unwrap();
    let first = Chat::with_env(
        Store::new(temp.path().join("library-a")).unwrap(),
        home.clone(),
        Arc::new(TestHost),
        Env::new(),
    );
    let second = Chat::with_env(
        Store::new(temp.path().join("library-b")).unwrap(),
        home.clone(),
        Arc::new(TestHost),
        Env::new(),
    );
    let snapshot = first.settings().unwrap();
    let compact = second
        .delegation(&json!({"action":"select","preset":"quality","compact":true}))
        .await
        .unwrap();
    assert_eq!(compact, first.preset_state());
    assert_eq!(first.summary().unwrap()["preset"], "quality");
    assert_eq!(second.plan(false).await.unwrap()["warnings"][0], NO_CLI);
    let failed = first
        .resolve(&json!({"role":"research"}), &snapshot, true)
        .await
        .unwrap_err();
    assert_eq!(status(&failed), 409);
    assert_eq!(
        failed.to_string(),
        "Delegation settings changed. Request the job again."
    );
    let lead = first.selected_lead(false, None).await.unwrap_err();
    assert_eq!(lead.to_string(), NO_CLI);
    assert_eq!(
        status(
            &first
                .selected_lead(false, Some(&Value::Null))
                .await
                .unwrap_err()
        ),
        400
    );
    fs::write(
        home.join(".local/state/storybench-next/delegation-presets-v2.json"),
        "invalid",
    )
    .unwrap();
    assert_eq!(first.preset_state(), json!({"revision":"unavailable"}));
    assert!(first.selected_lead(false, None).await.is_err());
}

#[cfg(unix)]
mod local_cli {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::TempDir;

    fn fixture() -> (TempDir, Chat) {
        let temp = tempdir().unwrap();
        let bin = temp.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let executable = bin.join("codex");
        fs::write(&executable, r#"#!/bin/sh
case "$1" in
    --version) printf 'codex 1.0.0\n'; exit ;;
    --help) exit ;;
    app-server) ;;
    *) exit 1 ;;
esac
while IFS= read -r request; do
    case "$request" in
        *'"method":"initialize"'*) result='{}' ;;
        *'"method":"initialized"'*) continue ;;
        *'"method":"account/read"'*) result='{"requiresOpenaiAuth":false}' ;;
        *'"method":"config/read"'*) result='{"config":{"model":"gpt-6.2-sol","model_reasoning_effort":"high"}}' ;;
        *'"method":"account/rateLimits/read"'*)
            result='{"rateLimitsByLimitId":{"sol":{"primary":{"usedPercent":90}}}}' ;;
        *'"method":"model/list"'*)
            if [ -f hold ]; then
                : > model-started
                while [ -f hold ]; do /bin/sleep 0.02; done
            fi
            result='{"data":[{"model":"gpt-6.2-sol","displayName":"Sol 6.2","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]}' ;;
        *) exit 1 ;;
    esac
    id=${request#*\"id\":}
    id=${id%%,*}
    printf '{"id":%s,"result":%s}\n' "$id" "$result"
done
"#).unwrap();
        fs::set_permissions(executable, fs::Permissions::from_mode(0o700)).unwrap();
        let env = Env::from([
            ("PATH".into(), bin.to_string_lossy().into_owned()),
            ("HOME".into(), temp.path().to_string_lossy().into_owned()),
            ("TMPDIR".into(), temp.path().to_string_lossy().into_owned()),
        ]);
        let chat = Chat::with_env(
            Store::new(temp.path().join("library")).unwrap(),
            temp.path().to_owned(),
            Arc::new(TestHost),
            env,
        );
        (temp, chat)
    }

    async fn lookup_started(path: &Path) {
        timeout(Duration::from_secs(5), async {
            while !path.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fixture CLI received the model list request");
    }

    #[tokio::test]
    async fn selected_lead_and_worker_retry_use_the_same_pinned_selector() {
        let (_temp, chat) = fixture();
        let choice = selector("codex", "", "high");
        let lead = chat.selected_lead(true, Some(&choice)).await.unwrap();
        assert_eq!(lead["overQuota"], true);
        assert_eq!(lead["choice"], choice);
        assert_eq!(
            lead["preview"],
            json!({"model":"gpt-6.2-sol","effort":"high"})
        );
        assert_eq!(lead["lead"]["automatic"], false);
        assert_eq!(lead["state"], chat.preset_state());
        assert_eq!(
            lead["selection"],
            chat.selected_lead(false, Some(&choice)).await.unwrap()["selection"],
        );
        assert_eq!(
            chat.selected_lead(false, None).await.unwrap()["lead"]["automatic"],
            true
        );
        let settings = chat.settings().unwrap();
        let input = json!({"role":"research","agent":"sol high"});
        let failure = chat.resolve(&input, &settings, false).await.unwrap_err();
        assert_eq!(status(&failure), 429);
        assert_eq!(
            chat.resolve(&input, &settings, true).await.unwrap(),
            selector("codex", "gpt-6.2-sol", "high"),
        );
        let failure = chat
            .resolve(
                &json!({"role":"research","agent":"sonnet"}),
                &settings,
                true,
            )
            .await
            .unwrap_err();
        assert_eq!(status(&failure), 400);
        assert!(
            failure
                .to_string()
                .contains("sonnet is not in the balanced preset")
        );
    }

    #[tokio::test]
    async fn cancelled_probes_release_catalogs_and_in_flight_routes_reject_new_presets() {
        let (temp, chat) = fixture();
        let hold = temp.path().join("hold");
        let started = temp.path().join("model-started");
        fs::write(&hold, "").unwrap();
        let pending = {
            let chat = chat.clone();
            tokio::spawn(async move { chat.plan(true).await })
        };
        lookup_started(&started).await;
        pending.abort();
        assert!(pending.await.unwrap_err().is_cancelled());
        fs::remove_file(&started).unwrap();
        let pending = {
            let chat = chat.clone();
            let settings = chat.settings().unwrap();
            tokio::spawn(async move {
                chat.resolve(&json!({"role":"research"}), &settings, true)
                    .await
            })
        };
        lookup_started(&started).await;
        chat.delegation(&json!({"action":"select","preset":"eco","compact":true}))
            .await
            .unwrap();
        fs::remove_file(hold).unwrap();
        let error = timeout(Duration::from_secs(5), pending)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert_eq!(status(&error), 409);
        assert_eq!(
            error.to_string(),
            "Delegation settings changed. Request the job again."
        );
        let plan = chat.plan(false).await.unwrap();
        assert_eq!(plan["preset"], "eco");
        assert_eq!(models(&role(&plan, "lead")["choices"]), ["gpt-6.2-sol"]);
    }
}
