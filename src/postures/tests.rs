use serde_json::json;
use storybench_core::status;
use storybench_store::Store;
use tempfile::TempDir;

use super::*;

fn fixture() -> (TempDir, Store, String, String, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = store
        .create(&json!({"name":"Atlas","projectOnly":true}), "user")
        .unwrap();
    let parent = text(&parent["id"]);
    let create = |name| {
        let row = store
            .create_output(parent, &json!({"name":name,"mode":"video"}), "user")
            .unwrap();
        text(&row["id"]).to_owned()
    };
    let id = create("Map");
    let sibling = create("Terrain");
    let folder = store.project_folder(&id).unwrap();
    (dir, store, id, sibling, folder)
}

#[test]
fn postures_binds_receipts_to_session_and_revision() {
    let (_dir, store, id, sibling, folder) = fixture();
    let session = PostureSession::default();
    let record = |input: Value| {
        let mut input = input;
        input["projectId"] = json!(id);
        session.call(&store, "record_posture", &input)
    };
    assert_eq!(
        record(json!({"topic":"Opening","decision":"Lead with a map."})).unwrap()["result"],
        "recorded"
    );
    let pending = record(json!({"topic":"Hook","decision":"Lead with a photo."})).unwrap();
    assert_eq!(pending["candidates"][0]["decision"], "Lead with a map.");
    let other = PostureSession::default();
    let exception = json!({"projectId":id,"receipt":pending["receipt"],"resolve":"exception"});
    assert!(
        other
            .call(&store, "record_posture", &exception)
            .unwrap_err()
            .to_string()
            .contains("Unknown receipt")
    );
    assert_eq!(
        session.call(&store, "record_posture", &exception).unwrap()["result"],
        "exception"
    );
    let view = read_postures(&folder, &id, &json!({"topic":"Opener"})).unwrap();
    assert_eq!(view["items"][0]["scope"], "output");
    assert_eq!(view["items"][1]["scope"], "production");
    let view = read_postures(
        &store.project_folder(&sibling).unwrap(),
        &sibling,
        &json!({"history":true}),
    )
    .unwrap();
    assert_eq!(array(&view["items"]).len(), 1);
    assert!(session.call(&store, "record_posture", &exception).is_err());
    let stale = record(json!({"topic":"Intro","decision":"Start on a black screen."})).unwrap();
    change_posture(
        &folder,
        &id,
        &json!({"revision":2,"action":"add","topic":"Close","decision":"Return to the map."}),
    )
    .unwrap();
    let err = record(json!({"receipt":stale["receipt"],"resolve":"coexist"})).unwrap_err();
    assert_eq!(status(&err), 409);
}

#[test]
fn postures_edits_retirements_and_restores_keep_the_lineage() {
    let (_dir, _store, id, _, folder) = fixture();
    let change = |request| change_posture(&folder, &id, &request).unwrap();
    let added = change(
        json!({"action":"add","revision":0,"topic":" Opening ","decision":"Lead with the map.","rationale":"Show what matters."}),
    );
    let original = &added["items"][0]["id"];
    let edited = change(
        json!({"action":"edit","revision":1,"id":original,"topic":"Hook","decision":"Lead with the atlas."}),
    );
    let current = &edited["items"][0]["id"];
    change(json!({"action":"retire","revision":2,"id":current}));
    let restored = change(json!({"action":"restore","revision":3,"id":current}));
    assert!(restored["items"][0].get("lineage").is_none());
    assert_eq!(restored["items"][0]["rationale"], "Show what matters.");
    let history = read_postures(&folder, &id, &json!({"history":true,"topic":"Opening"})).unwrap();
    assert_eq!(array(&history["items"]).len(), 3);
    assert_eq!(history["items"][0]["lineage"], *original);
    assert_eq!(history["items"][0]["restoredFrom"], *current);
    assert_eq!(history["items"][1]["status"], "retired");
    assert_eq!(history["items"][2]["status"], "superseded");
}

#[test]
fn postures_learning_captures_before_commit_and_compacts_with_stale_revision_protection() {
    let (_dir, store, id, _, folder) = fixture();
    let input = |index| json!({"projectId":id,"topic":"Pacing","decision":format!("Preference {index}."),"trigger":"reasoned_reaction"});
    let capture_id = uuid();
    let err =
        learning::record_observation(&store, &input(0), &capture_id, |project, id_at_capture| {
            assert_eq!(project, id);
            assert_eq!(id_at_capture, capture_id);
            assert_eq!(
                read_postures(&folder, &id, &Value::Null).unwrap()["revision"],
                0
            );
            Err(error(400, "Turn closed"))
        })
        .unwrap_err();
    assert_eq!(err.to_string(), "Turn closed");
    for index in 0..OBSERVATION_LIMIT {
        let observation_id = uuid();
        let reply = host(
            &store,
            "record-observation",
            json!({"id":observation_id,"input":input(index)}),
        )
        .unwrap();
        assert_eq!(reply["result"], "recorded");
    }
    assert_eq!(
        host(
            &store,
            "record-observation",
            json!({"id":uuid(),"input":input(100)})
        )
        .unwrap()["result"],
        "full"
    );
    let raw = host(
        &store,
        "observations",
        json!({"folder":folder,"projectId":id}),
    )
    .unwrap();
    let active = array(&raw["items"]);
    assert_eq!(active.len(), OBSERVATION_LIMIT);
    let compact = |revision| {
        host(&store, "compact-observations", json!({"folder":folder,
        "projectId":id,"revision":revision,"covered":(1..=OBSERVATION_LIMIT).collect::<Vec<_>>(),
        "preferences":[{"topic":"Pace","decision":"Favor a consistent pace.","sources":[1,2]}]
    })).unwrap()
    };
    assert_eq!(compact(39), false);
    assert_eq!(compact(40), true);
    let raw = host(
        &store,
        "observations",
        json!({"folder":folder,"projectId":id}),
    )
    .unwrap();
    assert_eq!(
        raw["items"][0]["learning"]["sources"],
        json!([active[0]["id"], active[1]["id"]])
    );
    assert_eq!(
        array(&raw["items"])
            .iter()
            .filter(|item| item["status"] == "active")
            .count(),
        1
    );
    let view = read_postures(&folder, &id, &json!({"history":true})).unwrap();
    assert_eq!(view["items"][0]["source"], "Distilled");
    assert!(view["items"][0].get("learning").is_none());
    assert_eq!(
        posture_context(&folder, &id).unwrap()["recent"][0]["learned"],
        true
    );
}

#[test]
fn postures_rejects_replaced_or_shared_history_files() {
    let (_dir, store, id, _, folder) = fixture();
    let created = change_posture(
        &folder,
        &id,
        &json!({"revision":0,"action":"add","topic":"Color","decision":"Use bright accents."}),
    )
    .unwrap();
    assert_eq!(created["revision"], 1);
    let parent = shared_scope(&folder, &id).unwrap().0;
    let index = parent.join(".storybench-postures/index.json");
    let copy = store.root.join("linked-index.json");
    fs::hard_link(&index, &copy).unwrap();
    assert!(read_postures(&folder, &id, &Value::Null).is_err());
    assert_eq!(
        posture_context(&folder, &id).unwrap(),
        json!({"unavailable":true})
    );
    fs::remove_file(copy).unwrap();
    let mut index_value: Value = serde_json::from_slice(&fs::read(&index).unwrap()).unwrap();
    index_value["projectId"] = json!(uuid());
    fs::write(&index, index_value.to_string()).unwrap();
    let err = read_postures(&folder, &id, &Value::Null).unwrap_err();
    assert_eq!(status(&err), 409);
}

#[test]
fn postures_advertises_headroom_and_accepts_legacy_limits() {
    let (_dir, store, id, _, _) = fixture();
    let catalog: Value = serde_json::from_str(include_str!("../mcp/catalog.json")).unwrap();
    let tool = array(&catalog["tools"])
        .iter()
        .find(|tool| tool["name"] == "record_posture")
        .unwrap();
    let properties = &tool["inputSchema"]["properties"];
    for (field, advertised, actual) in [
        ("topic", 57, 64),
        ("decision", 450, 500),
        ("rationale", 450, 500),
        ("source", 162, 180),
    ] {
        assert_eq!(properties[field]["maxLength"], advertised);
        assert_eq!(properties[field]["$maxLength"], actual);
        assert_eq!(properties[field]["$trim"], true);
        assert_eq!(properties[field]["pattern"], LINE_PATTERN);
    }
    let mut input = json!({"projectId":id, "topic":"t".repeat(64), "decision":"d".repeat(500),
        "rationale":"r".repeat(500), "source":"s".repeat(180)});
    let session = PostureSession::default();
    assert_eq!(
        session.call(&store, "record_posture", &input).unwrap()["result"],
        "recorded"
    );
    for field in ["topic", "decision", "rationale", "source"] {
        let mut too_long = input.clone();
        too_long[field] = json!(format!("{}x", text(&input[field])));
        assert!(session.call(&store, "record_posture", &too_long).is_err());
    }
    input["decision"] = json!(format!(" {} ", "🌱".repeat(250)));
    assert!(fields(&input, true).is_ok());
    input["decision"] = json!(format!("{}x", "🌱".repeat(250)));
    assert!(fields(&input, true).is_err());
    let learned = json!({"projectId":id,"topic":"t".repeat(64),"decision":"l".repeat(500),"trigger":"reasoned_reaction"});
    assert_eq!(
        host(
            &store,
            "record-observation",
            json!({"input": learned, "id": uuid()})
        )
        .unwrap()["result"],
        "recorded"
    );
}
