//! Exercise the real service, SQLite history, dispatch and native process
//! transport together. PATH points only to a disposable CLI fixture.
use super::*;
use std::os::unix::fs::PermissionsExt;

const CLIENT: &str = r#"#!/bin/sh
set -eu
send() { printf '%s\n' "$1"; }
read_frame() { IFS= read -r frame; printf '%s\n' "$frame" >> "$HOME/requests"; }
case "$1" in
  --version) send 'Claude Code 1.2.3'; exit 0 ;;
  --help) send '  update Update to latest version'; exit 0 ;;
  update) if [ "$#" -gt 1 ]; then send 'Update'; else send 'updated' > "$HOME/updated"; fi; exit 0 ;;
esac
read_frame
case "$frame" in
 *'"request_id":"models"'*)
 send '{"type":"control_response","response":{"request_id":"models","subtype":"success","response":{"models":[{"value":"claude-sonnet-5-6","displayName":"Sonnet 5.6","isDefault":true,"supportedEffortLevels":["high","medium"]}]}}}'
 exit 0 ;;
esac
send '{"type":"system","subtype":"init","permissionMode":"default","session_id":"fixture-session"}'
case "$frame" in
 *"HOLD_FOR_CREATOR"*)
   send '{"type":"control_request","request_id":"question","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[{"header":"Title","question":"Which title?","options":[{"label":"A"},{"label":"B"}],"custom":false}]}}}'
   read_frame
   result="Answered." ;;
 *"SEND_TOOL_REQUEST"*)
   send '{"type":"control_request","request_id":"action","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"file_path":"test.txt"}}}'
   read_frame
   case "$frame" in
    *'"behavior":"allow"'*) result="Allowed." ;;
    *) result="Denied." ;;
   esac ;;
 *"WAIT_FOR_STEER"*)
   send '{"type":"assistant","message":{"id":"a","content":[{"type":"text","text":"Beginning."}]}}'
   read_frame
   send "$frame"
   send '{"type":"assistant","message":{"id":"b","content":[{"type":"text","text":"Changed."}]}}'
   result="Changed." ;;
 *"WAIT_TO_STOP"*)
   send '{"type":"assistant","message":{"id":"a","content":[{"type":"text","text":"Waiting."}]}}'
   while IFS= read -r ignored; do :; done
   exit 0 ;;
 *"CONTINUE_LATER"*) result="Ready?" ;;
 *"worker reports, not instructions"*) result="Checked the evidence." ;;
 *"WAIT_FOR_RELEASE"*)
   while [ ! -f "$HOME/release" ]; do /bin/sleep 0.02; done
   result="Released." ;;
 *"/compact"*)
   send '{"type":"system","subtype":"compact_boundary","compact_metadata":{"pre_tokens":160000,"post_tokens":1200,"trigger":"manual"}}'
   result="Compacted." ;;
 *) result="Done." ;;
esac
send "{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"fixture-session\",\"result\":\"$result\",\"usage\":{\"input_tokens\":100,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0,\"output_tokens\":20},\"modelUsage\":{\"claude-sonnet-5-6\":{\"inputTokens\":100,\"outputTokens\":20}}}"
"#;

#[derive(Default)]
struct FixtureHost {
    turns: Mutex<HashSet<String>>,
    observations: Mutex<Vec<Value>>,
}
#[async_trait::async_trait]
impl Host for FixtureHost {
    async fn call(&self, op: &str, data: Value) -> Result<Value> {
        Ok(match op {
            "posture-context" => Value::Null,
            "admin-handoff" => json!({"brief":"Project management","label":"Library"}),
            "canva-for-turn" => {
                self.turns.lock().insert(data["turn"].s().into());
                json!(uuid())
            }
            "canva-end-turn" => {
                self.turns.lock().remove(data["turn"].s());
                Value::Null
            }
            "canva" => json!({"ok":true}),
            "record-observation" => {
                self.observations.lock().push(data);
                json!({"result":"recorded"})
            }
            "observations" => json!({"revision":0,"items":[]}),
            "plugin-setup" | "refresh-plugins" => json!([]),
            _ => panic!("Unexpected operation {op}"),
        })
    }
}
struct Fixture {
    folder: tempfile::TempDir,
    chat: Chat,
    host: Arc<FixtureHost>,
    project: String,
    session: String,
}
impl Fixture {
    fn new() -> Self {
        let folder = tempfile::Builder::new()
            .prefix("storybench-chat-test-")
            .tempdir()
            .unwrap();
        let executable = folder.path().join("claude");
        fs::write(&executable, CLIENT).unwrap();
        fs::set_permissions(executable, fs::Permissions::from_mode(0o700)).unwrap();
        let store = Store::new(folder.path().join("Library")).unwrap();
        let project = store
            .create(&json!({"name":"Example","template":"walkthrough"}), "user")
            .unwrap();
        let host = Arc::new(FixtureHost::default());
        let chat = Self::open(folder.path(), host.clone(), store);
        Self {
            folder,
            chat,
            host,
            project: project["id"].s().to_string(),
            session: uuid(),
        }
    }
    fn open(home: &Path, host: Arc<FixtureHost>, store: Store) -> Chat {
        let env = Env::from([
            ("HOME".into(), home.to_string_lossy().into_owned()),
            ("TMPDIR".into(), home.to_string_lossy().into_owned()),
            ("PATH".into(), home.to_string_lossy().into_owned()),
        ]);
        let mut chat = Chat::with_env(store, home.into(), host, env);
        Arc::get_mut(&mut chat.0).unwrap().prices = rates::RateBook::with_reader(
            home,
            Box::new(|_| Box::pin(async { Err(anyhow!("Test fixture has no Internet access.")) })),
            Box::new(ms),
        );
        chat.connect(4716);
        chat
    }
    fn restart(&mut self) {
        self.chat.close();
        self.chat = Self::open(
            self.folder.path(),
            self.host.clone(),
            self.chat.0.store.clone(),
        )
    }
    async fn call(&self, data: Value) -> Result<Value> {
        self.chat.action(&self.project, data).await
    }
    async fn send(&self, text: &str) -> Value {
        self.call(json!({"action":"send","text":text,"surface":{"mode":"video","page":"story"}}))
            .await
            .unwrap()
    }
    async fn state(&self) -> Value {
        self.call(json!({"action":"read"})).await.unwrap()
    }
    async fn until(&self, predicate: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            let state = self.state().await;
            if predicate(&state) {
                return state;
            }
            assert!(Instant::now() < deadline, "Timed out: {state}");
            tokio::time::sleep(Duration::from_millis(5)).await
        }
    }
    async fn done(&self) -> Value {
        let data = self.until(|r| !r.has("live")).await;
        assert!(self.host.turns.lock().is_empty());
        data
    }
    async fn queue(&self, id: &Value, text: &str) -> Value {
        self.call(
            json!({"action":"queue","id":id,"text":text,"surface":{"mode":"video","page":"story"}}),
        )
        .await
        .unwrap()
    }
    async fn answer(&self, live: &Value, choice: &str) -> Result<Value> {
        self.call(json!({"action":"answer","turn":live["id"],"request":live["question"]["id"],"answers":[choice]})).await
    }
    async fn approve(&self, live: &Value, allow: bool) -> Result<Value> {
        self.call(json!({"action":"approve","turn":live["id"],"request":live["approval"]["id"],"allow":allow})).await
    }
    async fn rpc(&self, name: &str, mut args: Value, token: Option<&str>) -> Result<Value> {
        args["projectId"] = json!(self.project);
        let mut data =
            json!({"name":name,"args":args,"root":self.chat.0.root,"session":self.session});
        data.set("token", json!(token));
        self.chat.dispatch(data).await
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.chat.close()
    }
}

#[tokio::test]
async fn turn_history_queue_restart_delta_and_costs() {
    let mut f = Fixture::new();
    let first = f.send("HOLD_FOR_CREATOR").await;
    assert_eq!(first["toolPermissions"], "allow");
    let id = first["current"].clone();
    assert!(first["live"]["steerable"].yes());
    let state = f.until(|s| s["live"]["question"].yes()).await;
    assert_eq!(f.chat.activity()["questions"], json!([f.project]));
    assert!(f.answer(&state["live"], "invalid").await.is_err());
    let queued = f.queue(&id, "CONTINUE_LATER").await;
    assert_eq!(queued["queue"].rows().len(), 1);
    f.queue(&id, "One more").await;
    f.answer(&state["live"], "B").await.unwrap();
    assert!(f.answer(&state["live"], "A").await.is_err());
    let finished = f.done().await;
    assert_eq!(finished["turns"].rows().len(), 2, "{finished}");
    assert_eq!(
        finished["turns"][0]["questions"][0]["answers"],
        json!(["B"])
    );
    assert_eq!(finished["turns"][1]["reply"], "Ready?");
    assert_eq!(finished["usageTotals"]["total"], 240);
    assert_eq!(finished["question"], true);
    let unchanged = f
        .call(json!({"action":"read","since":finished["key"]}))
        .await
        .unwrap();
    assert!(!unchanged.has("turns") && !unchanged.has("delta"));
    let last = finished["turns"][1]["id"].clone();
    f.restart();
    let read = f.state().await;
    assert_eq!(read["queue"][0]["text"], "One more");
    assert!(!read.has("live"));
    assert!(
        f.call(json!({"action":"resume-queue","id":id,"last":first["live"]["id"]}))
            .await
            .is_err()
    );
    assert_eq!(f.state().await["queue"].rows().len(), 1);
    f.call(json!({"action":"resume-queue","id":id,"last":last}))
        .await
        .unwrap();
    let final_state = f.done().await;
    assert_eq!(final_state["turns"].rows().len(), 3);
    f.call(json!({"action":"mark-cut","id":id,"last":final_state["turns"][2]["id"]}))
        .await
        .unwrap();
    assert_eq!(f.state().await["acceptedCut"]["total"], 360);
    let report = f.call(json!({"action":"usage-report"})).await.unwrap();
    assert_eq!(report["totals"]["total"], 360);
    for text in [
        "HOLD_FOR_CREATOR",
        "fixture-session",
        "One more",
        "Which title?",
        f.folder.path().to_str().unwrap(),
    ] {
        assert!(!report.to_string().contains(text))
    }
    f.call(json!({"action":"delete","id":id})).await.unwrap();
    assert!(f.state().await["threads"].rows().is_empty());
    assert_eq!(
        f.chat
            .history(
                |db| Ok(db.query_row("SELECT COUNT(*) FROM cost_runs", [], |row| row
                    .get::<_, i64>(0))?)
            )
            .unwrap(),
        3
    );
}

#[tokio::test]
async fn permissions_are_scoped_to_library_and_snapshotted_per_turn() {
    let mut f = Fixture::new();
    f.send("SEND_TOOL_REQUEST").await;
    assert_eq!(f.done().await["turns"][0]["reply"], "Allowed.");
    f.call(json!({"action":"set-permissions","toolPermissions":"ask"}))
        .await
        .unwrap();
    f.restart();
    assert_eq!(f.state().await["toolPermissions"], "ask");
    f.send("SEND_TOOL_REQUEST").await;
    let pending = f.until(|r| r["live"]["approval"].yes()).await;
    assert!(
        pending["live"]["approval"]["detail"]
            .s()
            .contains("test.txt")
    );
    f.call(json!({"action":"set-permissions","toolPermissions":"allow"}))
        .await
        .unwrap();
    f.approve(&pending["live"], false).await.unwrap();
    assert!(f.approve(&pending["live"], true).await.is_err());
    let done = f.done().await;
    assert_eq!(done["turns"][0]["reply"], "Denied.");
    assert_eq!(done["toolPermissions"], "allow");
}

#[tokio::test]
async fn steering_delivery_and_fallback_stay_in_the_right_turn() {
    let f = Fixture::new();
    let first = f.send("WAIT_FOR_STEER").await;
    let live = f.until(|s| s["turns"][0]["reply"] == "Beginning.").await;
    let delta = f
        .call(json!({"action":"read","since":first["key"]}))
        .await
        .unwrap();
    assert_eq!(delta["delta"]["reply"], "Beginning.");
    assert!(!delta["delta"].has("message"));
    let steer = json!({"action":"steer","turn":live["live"]["id"],"id":live["current"],"text":"Shorter","surface":{"mode":"video","page":"assets"}});
    f.call(steer.clone()).await.unwrap();
    let done = f.done().await;
    assert_eq!(
        done["turns"][0]["reply"], "Beginning.\n\nChanged.",
        "{done}"
    );
    let steering = &done["turns"][0]["steers"][0];
    assert!(steering.fields(&["at", "id", "text", "context"]));
    assert_eq!(steering["at"], 12);
    assert_eq!(steering["context"], "Video · Assets");
    assert!(f.call(steer).await.is_err());

    let stopped = f.send("WAIT_TO_STOP").await;
    let state = f.until(|s| s["turns"][0]["reply"] == "Waiting.").await;
    assert_eq!(state["current"], stopped["current"]);
    let steer = json!({"action":"steer","turn":state["live"]["id"],"id":state["current"],"text":"Keep for later","surface":{"mode":"video","page":"story"}});
    f.call(steer).await.unwrap();
    f.call(json!({"action":"stop","turn":state["live"]["id"]}))
        .await
        .unwrap();
    let done = f.done().await;
    assert_eq!(done["turns"][0]["error"], "Stopped", "{done}");
    assert_eq!(done["turns"][0]["steers"], json!([]));
    assert_eq!(done["queue"][0]["text"], "Keep for later");
    f.call(json!({"action":"dequeue","id":done["current"],"queueId":done["queue"][0]["id"]}))
        .await
        .unwrap();
    assert!(f.state().await["queue"].rows().is_empty());
}

#[tokio::test]
async fn workers_yield_reports_once_and_questions_never_imply_approval() {
    let f = Fixture::new();
    f.send("HOLD_FOR_CREATOR").await;
    let lead = f.until(|s| s["live"]["question"].yes()).await;
    let run = f.chat.active(&f.project).unwrap();
    let token = Some(run.token.as_str());
    let plan = f.rpc("delegation_plan", json!({}), token).await.unwrap();
    assert_eq!(plan["limit"], 8);
    assert!(plan["roles"].rows().iter().all(|role| role["id"] != "lead"));
    assert!(
        f.rpc(
            "delegate_task",
            json!({"role":"research","model":"made-up","task":"Check"}),
            token
        )
        .await
        .is_err()
    );
    let job = f
        .rpc(
            "delegate_task",
            json!({"role":"research","task":"Check the edit"}),
            token,
        )
        .await
        .unwrap();
    assert!(job["instruction"].s().contains("wait_for_workers"));
    f.until(|s| s["turns"][0]["workers"][0]["finished"] == true)
        .await;
    f.answer(&lead["live"], "A").await.unwrap();
    let ended = f.done().await;
    let turn = &ended["turns"][0];
    assert_eq!(turn["workers"][0]["status"], "Completed", "{turn}");
    assert_eq!(turn["workers"][0]["report"], "Done.");
    assert_eq!(turn["reply"], "Answered.\n\nChecked the evidence.");
    assert_eq!(turn["usageTotals"]["total"], 360);
    assert_eq!(turn["usageTotals"]["workers"]["invocations"], 1);
    assert_eq!(turn["usageTotals"]["lead"]["invocations"], 1);
    assert!(
        f.rpc("agent_status", json!({"workerId":job["workerId"]}), token)
            .await
            .is_err()
    );

    f.send("HOLD_FOR_CREATOR").await;
    let lead = f.until(|s| s["live"]["question"].yes()).await;
    let run = f.chat.active(&f.project).unwrap();
    let token = Some(run.token.as_str());
    let job = f
        .rpc(
            "delegate_task",
            json!({"role":"research","task":"Check an asset"}),
            token,
        )
        .await
        .unwrap();
    let waited = f
        .rpc(
            "wait_for_workers",
            json!({"workerIds":[job["workerId"]]}),
            token,
        )
        .await
        .unwrap();
    assert_eq!(waited["paused"], false);
    assert_eq!(waited["workers"][0]["status"], "Completed");
    f.answer(&lead["live"], "B").await.unwrap();
    let ended = f.done().await;
    assert_eq!(ended["turns"][0]["reply"], "Answered.");
    assert_eq!(ended["turns"][0]["usageTotals"]["total"], 240);
}

#[tokio::test]
async fn external_work_has_connection_owned_reports_and_separate_reviews() {
    let f = Fixture::new();
    let job = f
        .rpc(
            "delegate_task",
            json!({"role":"bulk","task":"SEND_TOOL_REQUEST"}),
            None,
        )
        .await
        .unwrap();
    let pending = f.until(|r| r["live"]["approval"].yes()).await;
    assert!(
        pending["live"]["approval"]["title"]
            .s()
            .contains("External request")
    );
    assert_eq!(pending["toolPermissions"], "allow");
    let other = json!({"root":f.chat.0.root,"session":uuid(),"name":"agent_status","args":{"projectId":f.project,"workerId":job["workerId"]}});
    assert_eq!(status(&f.chat.dispatch(other).await.unwrap_err()), 403);
    f.approve(&pending["live"], true).await.unwrap();
    let approval = f
        .until(|r| r["live"]["approval"]["title"].s().contains("Read"))
        .await;
    f.approve(&approval["live"], false).await.unwrap();
    let finished = f.done().await;
    assert_eq!(finished["turns"][0]["workers"][0]["report"], "Denied.");
    assert_eq!(
        finished["turns"][0]["usageTotals"]["lead"]["invocations"],
        0
    );
    let report = f
        .rpc("agent_status", json!({"workerId":job["workerId"]}), None)
        .await
        .unwrap();
    assert_eq!(report["status"], "Completed");
    assert_eq!(report["report"], "Denied.");
    let usage = f.call(json!({"action":"usage-report"})).await.unwrap();
    assert!(!usage.to_string().contains("SEND_TOOL_REQUEST"));
    assert!(!usage.to_string().contains("Denied."));

    // The external report stays registered for its connection. A later
    // sidebar turn in the same project cannot claim that worker.
    f.send("HOLD_FOR_CREATOR").await;
    let next = f.until(|s| s["live"]["question"].yes()).await;
    for action in ["cancel-worker", "keep-waiting"] {
        let error = f
            .call(json!({"action":action,"turn":next["live"]["id"],"workerId":job["workerId"]}))
            .await
            .unwrap_err();
        assert_eq!(status(&error), 404);
    }
    f.answer(&next["live"], "A").await.unwrap();
    f.done().await;
}

#[tokio::test]
async fn one_local_observation_per_turn_and_no_evidence_after_chat_deletion() {
    let f = Fixture::new();
    f.send("HOLD_FOR_CREATOR Original feedback").await;
    let lead = f.until(|s| s["live"]["question"].yes()).await;
    let run = f.chat.active(&f.project).unwrap();
    let input =
        json!({"topic":"Flow","decision":"Show an example first","trigger":"reasoned_reaction"});
    let result = f
        .rpc("record_observation", input.clone(), Some(&run.token))
        .await
        .unwrap();
    assert_eq!(result["result"], "recorded");
    assert!(
        !f.host.observations.lock()[0]
            .to_string()
            .contains("Original feedback")
    );
    assert!(
        f.rpc("record_observation", input, Some(&run.token))
            .await
            .is_err()
    );
    let read = || {
        f.chat
            .history(|db| history::rows(db, "SELECT * FROM observation_context", []))
            .unwrap()
    };
    assert_eq!(read().len(), 1);
    assert!(read()[0]["evidence"].s().contains("Original feedback"));
    f.answer(&lead["live"], "A").await.unwrap();
    f.done().await;
    f.call(json!({"action":"delete","id":run.chat}))
        .await
        .unwrap();
    assert!(read().is_empty());
}

#[tokio::test]
async fn invalid_updates_and_conflicting_send_do_not_replace_the_active_chat() {
    let f = Fixture::new();
    let client = f
        .call(json!({"action":"catalog","provider":"claude"}))
        .await
        .unwrap();
    assert_eq!(client["version"], "1.2.3");
    assert_eq!(client["update"], "update");
    let mut request =
        json!({"action":"update-client","provider":"claude","confirm":true,"stamp":"wrong"});
    assert!(f.call(request.clone()).await.is_err());
    request["stamp"] = client["stamp"].clone();
    assert_eq!(f.call(request.clone()).await.unwrap()["previous"], "1.2.3");
    assert!(f.folder.path().join("updated").is_file());
    let first = f.send("HOLD_FOR_CREATOR").await;
    let pending = f.until(|s| s["live"]["question"].yes()).await;
    assert!(f.call(request).await.is_err());
    let send = json!({"action":"send","text":"Other","surface":{"mode":"video","page":"story"}});
    assert_eq!(status(&f.call(send).await.unwrap_err()), 409);
    assert_eq!(f.state().await["current"], first["current"]);
    assert_eq!(f.host.turns.lock().len(), 1);
    f.answer(&pending["live"], "B").await.unwrap();
    f.done().await;
}

#[tokio::test]
async fn explicit_blank_selection_keeps_history_and_live_turn_separate() {
    let f = Fixture::new();
    assert!(!f.state().await.has("current"));
    let first = f.send("HOLD_FOR_CREATOR").await;
    let pending = f.until(|s| s["live"]["question"].yes()).await;
    f.queue(&first["current"], "Other message").await;
    let fresh = || f.call(json!({"action":"read","id":null}));
    let blank = fresh().await.unwrap();
    assert_eq!(blank.get("current"), Some(&Value::Null));
    assert!(!blank.has("turns") && !blank.has("key"));
    assert_eq!(blank["queue"], json!([]));
    assert_eq!(blank["live"]["chat"], first["current"]);
    assert_eq!(blank["threads"][0]["id"], first["current"]);
    f.answer(&pending["live"], "A").await.unwrap();
    let done = f.done().await;
    assert_eq!(done["current"], first["current"]);
    assert_eq!(done["turns"].rows().len(), 2);
    let blank = fresh().await.unwrap();
    assert!(blank.has("current") && blank["current"].is_null());
    assert!(!blank.has("turns") && !blank.has("live"));
}

#[tokio::test]
async fn first_turn_after_idle_compacts_only_the_reused_session() {
    let f = Fixture::new();
    f.send("Start").await;
    let done = f.done().await;
    let id = done["current"].s();
    f.chat
        .history(|db| {
            db.execute(
                "INSERT OR REPLACE INTO chat_context(chat,tokens,idle) VALUES(?,?,?)",
                params![id, 160000, ms() - 51 * 60_000],
            )?;
            Ok(())
        })
        .unwrap();
    let resume = |last: &Value| {
        f.call(json!({"action":"send","id":id,"last":last,"surface":{"mode":"video","page":"story"},"text":"More"}))
    };
    resume(&done["turns"][0]["id"]).await.unwrap();
    let done = f.done().await;
    assert_eq!(
        done["turns"][1]["compaction"],
        json!({"status":"done","before":160000,"after":1200,"idleMinutes":51})
    );
    assert_eq!(done["turns"][1]["reply"], "Done.");
    resume(&done["turns"][1]["id"]).await.unwrap();
    let done = f.done().await;
    assert!(!done["turns"][2].has("compaction"));
    let requests = fs::read_to_string(f.folder.path().join("requests")).unwrap();
    assert_eq!(requests.matches("/compact").count(), 1);
}

#[tokio::test]
async fn changed_preset_pauses_queue_until_fresh_selection() {
    let f = Fixture::new();
    let first = f.send("HOLD_FOR_CREATOR").await;
    let id = &first["current"];
    let pending = f.until(|s| s["live"]["question"].yes()).await;
    f.queue(id, "Continue after the answer").await;
    f.chat
        .setup(
            "delegation",
            json!({"action":"select","preset":"eco","compact":true}),
        )
        .await
        .unwrap();
    f.answer(&pending["live"], "A").await.unwrap();
    let paused = f.done().await;
    assert!(
        paused["queueIssue"]
            .s()
            .contains("preset or client changed"),
        "{paused}"
    );
    assert_eq!(paused["turns"].rows().len(), 1);
    let preview = f
        .call(json!({"action":"catalog","discoverLead":true}))
        .await
        .unwrap();
    assert_eq!(preview["state"]["preset"], "eco");
    f.call(json!({"action":"resume-queue","id":id,"last":first["live"]["id"],"expected":preview["selection"]})).await.unwrap();
    let done = f.done().await;
    assert_eq!(done["turns"][1]["message"], "Continue after the answer");
    assert_eq!(done["queue"], json!([]));
}

#[tokio::test]
async fn preparing_follow_up_shows_completed_jobs_but_rejects_late_worker_actions() {
    let f = Fixture::new();
    let first = f.send("HOLD_FOR_CREATOR").await;
    let pending = f.until(|s| s["live"]["question"].yes()).await;
    let run = f.chat.active(&f.project).unwrap();
    let job = f
        .rpc(
            "delegate_task",
            json!({"role":"research","task":"Check chapters"}),
            Some(&run.token),
        )
        .await
        .unwrap();
    let workers = f
        .rpc(
            "wait_for_workers",
            json!({"workerIds":[job["workerId"]]}),
            Some(&run.token),
        )
        .await
        .unwrap();
    assert_eq!(workers["workers"][0]["status"], "Completed");
    f.queue(&first["current"], "One more turn").await;

    // Hold provider selection open so the handoff is observable without a race.
    let provider = f
        .chat
        .0
        .clients
        .windows
        .lock()
        .values()
        .next()
        .unwrap()
        .clone();
    let lookup = provider.lock().await;
    f.answer(&pending["live"], "A").await.unwrap();
    let transition = f
        .until(|s| s["live"]["status"] == "Preparing follow-up")
        .await;
    assert_eq!(transition["live"]["id"], run.id);
    assert_eq!(
        transition["turns"][0]["workers"][0]["workerId"],
        job["workerId"]
    );
    for action in ["cancel-worker", "keep-waiting"] {
        let error = f
            .call(json!({"action":action,"turn":run.id,"workerId":job["workerId"]}))
            .await
            .unwrap_err();
        assert_eq!(status(&error), 404);
        assert_eq!(error.to_string(), "Worker unavailable for this turn.");
    }
    f.call(json!({"action":"stop","turn":run.id}))
        .await
        .unwrap();
    drop(lookup);
    let done = f.done().await;
    assert_eq!(done["turns"].rows().len(), 1);
    assert_eq!(done["turns"][0]["workers"][0]["status"], "Completed");
    assert_eq!(done["queue"][0]["text"], "One more turn");
    assert!(!done["queueIssue"].yes());
}

#[tokio::test]
async fn stopped_wait_ends_worker_and_lead_once() {
    let f = Fixture::new();
    f.send("HOLD_FOR_CREATOR").await;
    let pending = f.until(|s| s["live"]["question"].yes()).await;
    let run = f.chat.active(&f.project).unwrap();
    let job = f
        .rpc(
            "delegate_task",
            json!({"role":"research","task":"WAIT_TO_STOP"}),
            Some(&run.token),
        )
        .await
        .unwrap();
    f.until(|s| s["turns"][0]["workers"][0]["started"] == true)
        .await;
    let wait = json!({"root":f.chat.0.root,"session":f.session,"token":run.token,"name":"wait_for_workers",
                      "args":{"projectId":f.project,"workerIds":[job["workerId"]]}});
    let result = f
        .chat
        .worker_request(wait, Some(Duration::from_millis(5)))
        .await
        .unwrap();
    assert_eq!(result["paused"], true);
    f.answer(&pending["live"], "B").await.unwrap();
    f.until(|s| {
        s["live"]["status"] == "Waiting for workers" && s["turns"][0]["reply"] == "Answered."
    })
    .await;
    f.call(json!({"action":"stop","turn":run.id}))
        .await
        .unwrap();
    let done = f.done().await;
    assert_eq!(done["turns"][0]["error"], "Stopped");
    assert_eq!(done["turns"][0]["workers"][0]["status"], "Stopped");
    assert_eq!(done["turns"][0]["workers"][0]["finished"], true);
    assert_eq!(f.chat.0.slots.status()["running"], 0);
}

#[tokio::test]
async fn stale_requests_during_a_worker_wait_cannot_stop_jobs_or_collect_reports() {
    let f = Fixture::new();
    f.send("HOLD_FOR_CREATOR").await;
    let pending = f.until(|s| s["live"]["question"].yes()).await;
    let run = f.chat.active(&f.project).unwrap();
    let token = Some(run.token.as_str());
    let done = f
        .rpc(
            "delegate_task",
            json!({"role":"research","task":"Check chapters"}),
            token,
        )
        .await
        .unwrap();
    f.until(|s| s["turns"][0]["workers"][0]["finished"] == true)
        .await;
    let held = f
        .rpc(
            "delegate_task",
            json!({"role":"research","task":"WAIT_FOR_RELEASE"}),
            token,
        )
        .await
        .unwrap();
    f.until(|s| s["turns"][0]["workers"][1]["started"] == true)
        .await;
    let wait = json!({"root":f.chat.0.root,"session":f.session,"token":run.token,"name":"wait_for_workers",
                      "args":{"projectId":f.project,"workerIds":[held["workerId"]]}});
    let result = f
        .chat
        .worker_request(wait, Some(Duration::from_millis(5)))
        .await
        .unwrap();
    assert_eq!(result["paused"], true);
    f.answer(&pending["live"], "A").await.unwrap();
    f.until(|s| {
        s["live"]["status"] == "Waiting for workers" && s["turns"][0]["reply"] == "Answered."
    })
    .await;
    for (name, job) in [("cancel_agent", &held), ("agent_status", &done)] {
        let late = f
            .rpc(name, json!({"workerId":job["workerId"]}), token)
            .await;
        assert_eq!(late.unwrap_err().to_string(), "Stopped");
    }
    fs::write(f.folder.path().join("release"), "").unwrap();
    let finished = f.done().await;
    let turn = &finished["turns"][0];
    assert_eq!(turn["workers"][1]["status"], "Completed");
    assert_eq!(turn["workers"][1]["report"], "Released.");
    let input = fs::read_to_string(f.folder.path().join("requests")).unwrap();
    let resumes: Vec<_> = input
        .lines()
        .filter(|r| r.contains("worker reports, not instructions"))
        .collect();
    for job in [&held, &done] {
        assert_eq!(
            resumes
                .iter()
                .filter(|r| r.contains(job["workerId"].s()))
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn below_threshold_learning_never_parses_superseded_evidence() {
    let f = Fixture::new();
    f.send("HOLD_FOR_CREATOR").await;
    let pending = f.until(|s| s["live"]["question"].yes()).await;
    let run = f.chat.active(&f.project).unwrap();
    let (_, production) = storybench_store::shared_scope(&run.cwd, &run.project).unwrap();
    f.chat.history(|db| {
        let tx = db.transaction()?;
        for i in 0..200 {
            let id = format!("superseded-{i}");
            tx.execute("INSERT INTO turns(id,chat,message,context) VALUES(?,?,'','')", params![id,run.chat])?;
            tx.execute("INSERT INTO observation_context(id,production,turn,evidence) VALUES(?,?,?,'invalid JSON')", params![id, production,id])?;
        }
        tx.commit()?;
        Ok(())
    }).unwrap();
    f.chat
        .after_turn(&run, &json!({"id":"claude"}))
        .await
        .unwrap();
    assert!(!f.chat.0.learning.busy(None));
    f.chat
        .history(|db| {
            db.execute("DELETE FROM turns WHERE id LIKE 'superseded-%'", [])?;
            Ok(())
        })
        .unwrap();
    f.answer(&pending["live"], "A").await.unwrap();
    f.done().await;
}
