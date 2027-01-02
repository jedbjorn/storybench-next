use super::*;
use chrono::{DateTime, Local, NaiveDate, TimeZone};

const MILLION: u64 = 1_000_000;
const SOL: &str = "gpt-6.2-sol";
const OPUS: &str = "claude-opus-5-6";
const OLLAMA: &str = "ollama-cloud/deepseek-v4.1-flash:1214";

fn now(text: &str) -> i64 {
    DateTime::parse_from_rfc3339(text)
        .unwrap()
        .timestamp_millis()
}

fn at() -> i64 {
    now("2026-12-22T09:00:00Z")
}

fn local(text: &str) -> i64 {
    Local
        .from_local_datetime(
            &NaiveDate::parse_from_str(text, "%Y-%m-%d")
                .unwrap()
                .and_hms_opt(12, 0, 0)
                .unwrap(),
        )
        .earliest()
        .unwrap()
        .timestamp_millis()
}

fn near(value: Option<f64>, expected: f64) {
    let value = value.unwrap();
    assert!((value - expected).abs() < 1e-9, "{value} != {expected}");
}

#[test]
fn request_pricing_uses_cache_durations_context_speed_and_utc_peak() -> Result<()> {
    let home = tempfile::tempdir()?;
    let book = RateBook::new(home.path());
    let request = |provider, request| {
        price_run(provider, &[request], &Value::Null, at(), false, |key| {
            book.lookup(key)
        })
    };
    let claude = request(
        "claude",
        json!({"model": format!("{OPUS}[1M]"), "input": MILLION, "cached": MILLION,
        "write": MILLION, "write1h": MILLION, "output": MILLION, "reasoning": MILLION}),
    );
    near(claude.usd, 37.2);
    assert!(!claude.approximate);
    assert_eq!(claude.lines[0]["rates"]["write1h"].as_f64(), Some(8.0));
    let at_limit = request(
        "codex",
        json!({"model":SOL,"input":2000,"cached":270000,"output":1000}),
    );
    near(at_limit.usd, 0.041);
    assert!(!at_limit.lines[0].has("long"));
    let above = request(
        "codex",
        json!({"model":SOL,"input":2001,"cached":270000,"output":1000,"speed":"priority"}),
    );
    near(above.usd, 0.077004);
    assert_eq!(above.lines[0]["long"], true);
    assert!(above.approximate);
    let priority = request(
        "codex",
        json!({"model":SOL,"input":100000,"speed":"priority"}),
    );
    near(priority.usd, 0.4);
    assert!(!priority.approximate);
    let requests = [
        "2026-12-22T11:59:59Z",
        "2026-12-22T12:00:00Z",
        "2026-12-22T17:59:59Z",
        "2026-12-22T18:00:00Z",
        "2026-12-26T13:00:00Z",
    ]
    .map(|stamp| json!({"model": OLLAMA, "at": now(stamp), "input": MILLION, "output": MILLION}));
    let peak = price_run("opencode", &requests, &Value::Null, at(), false, |key| {
        book.lookup(key)
    });
    near(peak.usd, 5.25);
    assert_eq!(peak.lines.len(), 2);
    assert_eq!(peak.lines[0]["requests"], 3);
    assert_eq!(peak.lines[1]["peak"], true);
    assert_eq!(peak.lines[1]["requests"], 2);
    Ok(())
}

#[test]
fn final_totals_do_not_duplicate_requests_reasoning_or_cross_model_guesses() -> Result<()> {
    let home = tempfile::tempdir()?;
    let book = RateBook::new(home.path());
    let usage = json!({"input":300,"cachedInput":100,"cacheWrite":100,"output":50,"reasoning":20,"model":OPUS});
    let measured = json!({"model":OPUS,"input":100,"cached":100,"write":100,"output":50});
    let priced = price_run("claude", &[measured], &usage, at(), false, |key| {
        book.lookup(key)
    });
    near(priced.usd, 0.00192);
    assert_eq!(priced.lines.len(), 1);
    assert!(!priced.approximate);
    let total = price_run("claude", &[], &usage, at(), false, |key| book.lookup(key));
    near(total.usd, 0.00222);
    assert!(total.approximate);
    let mut mixed = usage;
    mixed["models"] = json!([OPUS, "claude-sonnet-5-6"]);
    let result = price_run("claude", &[], &mixed, at(), false, |key| book.lookup(key));
    assert!(result.usd.is_none());
    assert_eq!(result.unpriced, 1);
    assert_eq!(result.lines[0]["model"], "");
    let malformed = json!({"model":SOL,"input":-12,"cached":0.5,"write":"200","output":9_007_199_254_740_992u64});
    assert!(
        price_run("codex", &[malformed], &Value::Null, at(), false, |key| book
            .lookup(key))
        .lines
        .is_empty()
    );
    let tiny_residue = price_run(
        "codex",
        &[json!({"model":SOL,"input":MILLION})],
        &json!({"model":SOL,"input":MILLION + 1}),
        at(),
        false,
        |key| book.lookup(key),
    );
    assert_eq!(tiny_residue.lines.len(), 2);
    assert!(!tiny_residue.approximate);
    Ok(())
}

struct HostWithoutProviders;
#[async_trait::async_trait]
impl Host for HostWithoutProviders {
    async fn call(&self, _: &str, _: Value) -> Result<Value> {
        unreachable!("cost tests do not call host services")
    }
}

fn chat(home: &Path) -> Result<Chat> {
    let store = Store::new(home.join("Library"))?;
    Ok(Chat::with_env(
        store,
        home.to_owned(),
        Arc::new(HostWithoutProviders),
        HashMap::new(),
    ))
}

#[test]
fn partial_and_failed_calls_preserve_counts_and_ignore_late_events() -> Result<()> {
    let home = tempfile::tempdir()?;
    let chat = chat(home.path())?;
    let meter = chat.meter("codex", SOL, "high", &json!({"role":"bulk","project":"p","turn":"t","worker":"w","preset":"eco","text":"Private"}));
    let row = || {
        chat.history(|db| {
            Ok(history::rows(db, "SELECT * FROM cost_runs WHERE id=?", [&meter.id])?.remove(0))
        })
    };
    assert_eq!(row()?["status"], "running");
    assert!(row()?["usd"].is_null());
    meter.request(&json!({"key":"a","model":SOL,"input":100000,"text":"Private"}));
    meter.measurement.lock().saved -= SAVE_EVERY;
    meter.request(&json!({"key":"a","model":SOL,"input":100000,"output":100000}));
    let progress = row()?;
    assert_eq!(progress["status"], "running");
    assert!(progress["ended"].is_null());
    near(progress["usd"].as_f64(), 1.2);
    assert_eq!(meter.measurement.lock().held.len(), 1);
    meter.finish("failed");
    let ended = row()?;
    assert_eq!(ended["status"], "failed");
    assert!(ended["ended"].as_i64().is_some());
    assert_eq!(ended["worker"], "w");
    assert_eq!(ended["role"], "bulk");
    assert!(!ended.to_string().contains("Private"));
    meter.request(&json!({"key":"b","model":SOL,"input":MILLION}));
    meter.finish("completed");
    assert_eq!(row()?, ended);
    let interrupted = chat.meter("codex", SOL, "", &json!({"role":"learning"}));
    interrupted.usage(&json!({"model":SOL,"input":MILLION}));
    chat.stop_costs();
    interrupted.finish("completed");
    chat.history(|db| {
        let stopped = history::rows(
            db,
            "SELECT status,usd FROM cost_runs WHERE id=?",
            [&interrupted.id],
        )?
        .remove(0);
        assert_eq!(stopped["status"], "stopped");
        near(stopped["usd"].as_f64(), 2.0);
        Ok(())
    })
}

#[test]
fn legacy_import_is_idempotent_and_keeps_costs_after_chat_and_project_deletion() -> Result<()> {
    let home = tempfile::tempdir()?;
    let book = RateBook::new(home.path());
    let mut db = Connection::open_in_memory()?;
    db.execute_batch(include_str!("../history.sql"))?;
    db.execute_batch(COST_TABLES)?;
    let root = "/library";
    for (chat, library, provider) in [
        ("c1", root, "codex"),
        ("c2", root, "external"),
        ("c3", "/other", "codex"),
    ] {
        db.execute("INSERT INTO chats(id,library,project,folder,provider,model,title,updated) VALUES(?,?,'p','p',?,?,?,?)",
            params![chat, library, provider, SOL, "Private", at()])?;
    }
    for (turn, chat) in [("t1", "c1"), ("t2", "c1"), ("t3", "c2"), ("t4", "c3")] {
        db.execute(
            "INSERT INTO turns(id,chat,message,context,model) VALUES(?,?,'Private','{}',?)",
            params![turn, chat, SOL],
        )?;
    }
    let usage = json!({"input":MILLION,"model":SOL});
    for (turn, counts) in [
        ("t1", usage.to_string()),
        ("t2", "damaged".to_owned()),
        ("t4", usage.to_string()),
    ] {
        db.execute(
            "INSERT INTO turn_usage(turn,usage,started) VALUES(?,?,?)",
            params![turn, counts, at()],
        )?;
    }
    db.execute("INSERT INTO work_reports VALUES('t2',?)", [json!([{"provider":"codex","role":"bulk","workerId":"w0","status":"Completed","usage":usage}]).to_string()])?;
    db.execute("INSERT INTO work_reports VALUES('t3',?)", [json!([
        {"provider":"codex","role":"bulk","workerId":"w1","status":"Completed","usage":usage,"started":true},
        {"provider":"codex","role":"bulk","workerId":"w2","status":"Failed","started":true},
        {"provider":"codex","role":"bulk","workerId":"w3","status":"Stopped","started":false},
        {"provider":"codex","role":"bulk","workerId":"w4","status":"Denied"}
    ]).to_string()])?;
    import_history(&mut db, root, &book)?;
    import_history(&mut db, root, &book)?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM cost_runs", [], |row| row
            .get::<_, i64>(0))?,
        7
    );
    db.execute("DELETE FROM chats WHERE library=?", [root])?;
    let report = report::report(&db, root, &book, 0, at())?;
    near(report["headline"]["usd"].as_f64(), 6.0);
    assert_eq!(
        report["coverage"],
        json!({"runs":5,"uncounted":2,"unpriced":0,"external":1,"approximate":3,"models":[]})
    );
    assert!(
        !json!(history::rows(&db, "SELECT * FROM cost_runs", [])?)
            .to_string()
            .contains("Private")
    );
    Ok(())
}

#[test]
fn published_rates_fill_only_unpriced_lines() -> Result<()> {
    let home = tempfile::tempdir()?;
    let root = "/library";
    let db = Connection::open_in_memory()?;
    db.execute_batch(COST_TABLES)?;
    let book = RateBook::new(home.path());
    let original = price_run(
        "codex",
        &[
            json!({"model":SOL,"input":100000}),
            json!({"model":"gpt-later","input":100000}),
        ],
        &Value::Null,
        at(),
        false,
        |key| book.lookup(key),
    );
    insert(
        &db,
        root,
        &json!({"id":"call","project":"p","provider":"codex","model":SOL,"started":at(),"status":"completed"}),
        &original,
    )?;
    let folder = home.path().join(".local/state/storybench-next");
    fs::create_dir_all(&folder)?;
    storybench_core::write_json(
        &folder.join("rates.json"),
        &json!({"models": {
            "openai/gpt-6.2-sol": {"input":7,"output":7,"source":"LiteLLM","asOf":"2026-12-22"},
            "openai/gpt-later": {"input":7,"output":7,"long":{"input":14,"output":14,"above":200000},"source":"LiteLLM","asOf":"2026-12-22"}
        }}),
    )?;
    let updated = RateBook::new(home.path());
    reprice(&db, root, &updated)?;
    let row = history::rows(&db, "SELECT * FROM cost_runs", [])?.remove(0);
    let lines = saved_lines(&row["lines"])?;
    near(row["usd"].as_f64(), 0.9);
    assert_eq!(row["unpriced"], 0);
    assert_eq!(row["approximate"], 1);
    assert_eq!(lines[0], original.lines[0]);
    assert_eq!(lines[1]["approximate"], true);
    assert_eq!(lines[1]["source"], "LiteLLM");
    assert!(!lines[1].has("long"));
    reprice(&db, root, &updated)?;
    assert_eq!(
        history::rows(&db, "SELECT * FROM cost_runs", [])?.remove(0),
        row
    );
    Ok(())
}

#[test]
fn report_preserves_deliveries_recognizes_gaps_and_keeps_daily_calendar_windows() -> Result<()> {
    let home = tempfile::tempdir()?;
    let book = RateBook::new(home.path());
    let mut db = Connection::open_in_memory()?;
    db.execute_batch(COST_TABLES)?;
    let root = "/library";
    let add = |db: &_, id, provider, model, date, usd, unpriced| {
        insert(
            db,
            root,
            &json!({"id":id,"provider":provider,"model":model,"role":"lead","version":"3.19.0","started":local(date),"status":"completed"}),
            &Price {
                usd,
                unpriced,
                lines: if unpriced == 0 {
                    vec![]
                } else {
                    vec![json!({"model":model,"usd":null})]
                },
                ..Price::default()
            },
        )
    };
    add(&db, "first", "codex", SOL, "2026-10-20", Some(10.0), 0)?;
    add(&db, "second", "codex", SOL, "2026-11-29", Some(6.0), 0)?;
    add(&db, "other", "external", "", "2026-11-30", None, 0)?;
    let output = |id, patch: Value| {
        let mut file = json!({"id":id,"kind":"release","mode":"video","name":"video.mp4", "sourceId":format!("draft-{id}"),
            "path":format!("Release/Video/{id}/video.mp4"),"createdAt":"2026-11-30T12:00:00"});
        file.merge(patch);
        file
    };
    let project = json!({"id":"p","files":[
        output("one",json!({"consumed":true,"consumedAt":"2026-10-21"})),
        output("two",json!({"consumed":true,"consumedAt":"2026-11-30","format":"short","missing":true})),
        output("deck",json!({"mode":"slides","path":"Release/Slides/deck.zip","name":"deck.zip","consumed":true,"consumedAt":"2026-11-30"})),
        output("waiting",json!({})), output("retired",json!({"retired":true})),
        output("broken",json!({"createdAt":"damaged","consumed":true})),
        output("invalid",json!({"consumed":true,"consumedAt":"damaged"})),
        output("thumb",json!({"path":"Release/Video/one/thumb.png","name":"thumb.png"}))
    ]});
    let waiting = report::sync_outputs(&mut db, root, std::slice::from_ref(&project))?;
    assert_eq!(waiting, 1);
    book.ledger.waiting.store(waiting, Ordering::Release);
    let now = local("2026-11-30");
    let report = report::report(&db, root, &book, 0, now)?;
    assert_eq!(report["series"].rows().len(), 42);
    near(report["series"][1]["perDeliverable"].as_f64(), 10.0);
    near(report["series"][29]["usd"].as_f64(), 10.0);
    near(report["series"][30]["usd"].as_f64(), 0.0);
    assert_eq!(report["headline"]["types"], json!({"short":1,"deck":1}));
    near(report["headline"]["perDeliverable"].as_f64(), 3.0);
    assert_eq!(report["headline"]["gaps"], 1);
    assert_eq!(report["staged"], 1);
    assert_eq!(report["coverage"]["external"], 1);
    let recent = report::report(&db, root, &book, 5, now)?;
    assert_eq!(recent["series"].rows().len(), 5);
    assert_eq!(recent["headline"], report["headline"]);
    assert_eq!(recent["roles"][0]["runs"], 1);
    // Unmarking a release updates its consumption, but removing the project
    // preserves all previously synced rows including the still-consumed deck.
    let mut staged = output("two", json!({"format":"short"}));
    staged["consumed"] = json!(false);
    assert_eq!(
        report::sync_outputs(
            &mut db,
            root,
            &[json!({"id":"p","retired":true,"files":[staged]})]
        )?,
        0
    );
    assert_eq!(report::sync_outputs(&mut db, root, &[])?, 0);
    add(&db, "unknown", "codex", "new", "2026-11-30", None, 1)?;
    let later = report::report(&db, root, &book, 0, now)?;
    assert_eq!(later["headline"]["types"], json!({"deck":1}));
    assert_eq!(later["coverage"]["models"], json!(["new"]));
    db.execute(
        "DELETE FROM cost_runs WHERE id NOT IN ('unknown','other')",
        [],
    )?;
    let unpriced = report::report(&db, root, &book, 0, now)?;
    assert_eq!(unpriced["since"], "2026-11-30");
    assert!(unpriced["headline"]["perDeliverable"].is_null());
    Ok(())
}

#[tokio::test]
async fn report_endpoint_waits_without_starting_a_refresh_and_rejects_other_ranges() -> Result<()> {
    let home = tempfile::tempdir()?;
    let chat = chat(home.path())?;
    chat.cost_external("p", "turn", ms(), "eco", "stopped");
    chat.cost_external("p", "turn", ms(), "eco", "completed");
    chat.cost_routing(&json!({"action":"select","preset":"eco","roles":["lead"]}));
    let report = chat.costs(json!({"wait":true,"range":90})).await?;
    assert_eq!(report["coverage"]["external"], 1);
    assert_eq!(report["routing"][0]["preset"], "eco");
    assert!(report["headline"].is_null());
    assert_eq!(report["rates"]["refreshing"], false);
    assert!(
        !home
            .path()
            .join(".local/state/storybench-next/rates.json")
            .exists()
    );
    for range in [json!(7), json!(null), json!("90")] {
        assert_eq!(
            chat.costs(json!({"range":range}))
                .await
                .unwrap_err()
                .to_string(),
            "Choose a listed range."
        );
    }
    Ok(())
}

#[tokio::test]
async fn refresh_preserves_rates_held_by_an_active_meter() -> Result<()> {
    let home = tempfile::tempdir()?;
    let mut chat = chat(home.path())?;
    Arc::get_mut(&mut chat.0).unwrap().prices = RateBook::with_reader(
        home.path(),
        Box::new(|_| {
            Box::pin(async {
                Ok(json!({"gpt-6.2-sol":{
                    "litellm_provider":"openai","mode":"chat","input_cost_per_token":0.000007,"output_cost_per_token":0.00001
                }}))
            })
        }),
        Box::new(at),
    );
    let running = chat.meter("codex", SOL, "", &json!({"role":"compaction"}));
    running.measurement.lock().saved -= SAVE_EVERY;
    running.request(&json!({"model":SOL,"key":1,"input":100000}));
    let initial = chat.costs(json!({"wait":false})).await?;
    near(initial["headline"]["usd"].as_f64(), 0.2);
    chat.costs(json!({"wait":true})).await?;
    near(
        chat.0.prices.lookup("openai/gpt-6.2-sol").unwrap()["input"].as_f64(),
        7.0,
    );
    running.request(&json!({"model":SOL,"key":2,"input":100000}));
    running.finish("completed");
    let next = chat.meter("codex", SOL, "", &json!({"role":"lead"}));
    next.request(&json!({"model":SOL,"key":1,"input":100000}));
    next.finish("completed");
    let report = chat.costs(json!({"wait":true})).await?;
    near(report["headline"]["usd"].as_f64(), 1.1);
    near(report["roles"][0]["usd"].as_f64(), 0.7);
    assert_eq!(report["roles"][0]["role"], "lead");
    near(report["roles"][1]["usd"].as_f64(), 0.4);
    assert_eq!(report["roles"][1]["role"], "compaction");
    Ok(())
}

#[tokio::test]
async fn catalog_matches_full_library_through_output_changes() -> Result<()> {
    let home = tempfile::tempdir()?;
    let chat = chat(home.path())?;
    let store = &chat.0.store;
    let project = store.create(&json!({"name":"Film","template":"blank"}), "user")?;
    let id = project["id"].s();
    let slides = store.create(&json!({"name":"Deck","template":"blank"}), "user")?;
    let deck_id = slides["id"].s();
    for project in [id, deck_id] {
        let call = chat.meter("codex", SOL, "", &json!({"role":"lead","project":project}));
        call.usage(&json!({"model":SOL,"input":MILLION}));
        call.finish("completed");
    }
    let add = |project, kind, mode, name| {
        store.add_file(
            project,
            &json!({"kind":kind,"mode":mode,"name":name}),
            &b"fixture"[..],
            "user",
        )
    };
    let draft = add(id, "draft", "video", "clip.mp4")?;
    let clip = store.release(id, draft["id"].s(), &json!({}), "user", None)?;
    let video = add(id, "release", "video", "full.mp4")?;
    let deck = add(deck_id, "release", "slides", "slides.pdf")?;
    let unused = add(deck_id, "release", "slides", "extra.pdf")?;
    fs::write(
        store
            .root
            .join(project["folder"].s())
            .join("Assets/unused.png"),
        b"image",
    )?;
    let sql = "SELECT * FROM cost_outputs ORDER BY library,project,file";
    let rows = || chat.history(|db| history::rows(db, sql, []));
    let mut reference = Connection::open_in_memory()?;
    reference.execute_batch(COST_TABLES)?;
    let mut compare = |waiting| -> Result<()> {
        let full = store.list()?;
        let count = report::sync_outputs(&mut reference, &chat.0.root, full["projects"].rows())?;
        assert_eq!(count, waiting);
        assert_eq!(chat.0.prices.ledger.waiting.load(Ordering::Acquire), count);
        let expected = history::rows(&reference, sql, [])?;
        assert_eq!(expected.len(), 4);
        assert_eq!(rows()?, expected);
        Ok(())
    };
    // At startup a library with only staged outputs defers the first write.
    chat.remember_outputs(false).await;
    assert!(rows()?.is_empty());
    chat.remember_outputs(true).await;
    compare(4)?;

    // The short inherits its format from the draft, even when classified later.
    store.deliverable(
        id,
        draft["id"].s(),
        &json!({"format":"short"}),
        "user",
        None,
    )?;
    let consumed = json!({"consumed":true});
    store.deliverable(id, clip["id"].s(), &consumed, "user", None)?;
    store.deliverable(deck_id, deck["id"].s(), &consumed, "user", None)?;
    chat.remember_outputs(false).await;
    compare(2)?;
    fs::remove_file(store.path(id, video["id"].s())?)?;
    store.deliverable(
        deck_id,
        unused["id"].s(),
        &json!({"retired":true}),
        "user",
        None,
    )?;
    chat.remember_outputs(true).await;
    compare(0)?;
    store.deliverable(
        deck_id,
        deck["id"].s(),
        &json!({"consumed":false}),
        "user",
        None,
    )?;
    chat.remember_outputs(true).await;
    compare(1)?;
    store.retire_project(deck_id, true, store.get(deck_id)?["revision"].as_u64(), &[])?;
    let report = chat.costs(json!({"wait":true})).await?;
    compare(0)?;
    assert_eq!(report["headline"]["types"], json!({"short":1}));
    near(report["headline"]["perDeliverable"].as_f64(), 4.0);
    assert_eq!(report["staged"], 0);
    Ok(())
}

#[tokio::test]
async fn remember_outputs_keeps_consumed_release_after_its_file_is_removed() -> Result<()> {
    let home = tempfile::tempdir()?;
    let chat = chat(home.path())?;
    let store = &chat.0.store;
    let project = store.create(&json!({"name":"Cost history","template":"blank"}), "user")?;
    let project_id = project["id"].s();
    let release = store.add_file(
        project_id,
        &json!({"kind":"release","mode":"video","name":"used.mp4"}),
        &b"disposable video fixture"[..],
        "user",
    )?;
    let file_id = release["id"].s();
    store.deliverable(
        project_id,
        file_id,
        &json!({"consumed":true}),
        "user",
        release["revision"].as_u64(),
    )?;
    let call = chat.meter(
        "codex",
        SOL,
        "",
        &json!({"role":"lead","project":project_id}),
    );
    call.usage(&json!({"model":SOL,"input":MILLION}));
    call.finish("completed");
    chat.remember_outputs(true).await;
    fs::remove_file(store.path(project_id, file_id)?)?;
    let report = chat.costs(json!({"wait":true})).await?;
    assert_eq!(report["headline"]["types"], json!({"video":1}));
    near(report["headline"]["perDeliverable"].as_f64(), 2.0);
    Ok(())
}
