use super::*;

#[test]
fn effective_mcp_servers_are_disabled_and_replaced_under_an_unused_name() {
    let config = json!({"mcp_servers":{
        "storybench":{"url":"http://example.test","env":{"PRIVATE":"secret"}},
        "storybench_sidebar":{"tool_allowlist":["old_tool"]},
        "storybench_sidebar1":{"command":"old-command"}
    }});
    let cwd = Path::new("/production");
    let mcp = json!({"command":"storybench","args":["mcp"],"env":{"STORYBENCH_WORKER":"1"}});
    assert_eq!(
        thread_tools(&config, &mcp, cwd),
        json!({"mcp_servers":{
            "storybench":{"enabled":false},"storybench_sidebar":{"enabled":false},"storybench_sidebar1":{"enabled":false},
            "storybench_sidebar2":{"enabled":true,"required":true,"tool_timeout_sec":3600,"cwd":cwd,"command":"storybench","args":["mcp"],"env":{"STORYBENCH_WORKER":"1"}}
        }})
    );
    assert!(
        !thread_tools(&config, &Value::Null, cwd)
            .to_string()
            .contains("PRIVATE")
    );
    assert!(overrides(false, "distill", false, false).contains(&"features.shell_tool=false"));
    assert!(
        overrides(false, "", true, true)
            .contains(&"features.default_mode_request_user_input=false")
    );
    assert!(!overrides(false, "bulk", false, false).contains(&"features.shell_tool=false"));
}

#[test]
fn workspace_override_follows_native_configuration_and_requirements() {
    let root = std::env::current_dir().unwrap().join("producer");
    let cwd = root.join("unused/../draft");
    let plain = json!({"sandbox_mode":null});
    assert!(use_workspace(&plain, &cwd));
    for (field, value) in [
        ("sandbox_mode", json!("read-only")),
        ("profile", json!("default")),
        ("default_permissions", json!("limited")),
        ("permissions", json!({})),
        ("approval_policy", json!("never")),
        ("sandbox_workspace_write", json!({"network_access":false})),
    ] {
        let mut config = plain.clone();
        config[field] = value;
        assert!(!use_workspace(&config, &cwd), "{field}");
    }
    let mut untrusted = plain.clone();
    untrusted["projects"] =
        json!({(root.to_string_lossy().to_string()):{"trust_level":"untrusted"}});
    assert!(!use_workspace(&untrusted, &cwd));
    assert!(use_workspace(
        &untrusted,
        &root.with_file_name("producer-other")
    ));
    assert!(workspace_allowed(&json!({"requirements":null})));
    assert!(workspace_allowed(
        &json!({"requirements":{"allowedSandboxModes":["workspace-write"]}})
    ));
    assert!(!workspace_allowed(
        &json!({"requirements":{"allowedSandboxModes":["read-only"]}})
    ));
    assert!(!workspace_allowed(
        &json!({"requirements":{"allowedPermissionProfiles":[]}})
    ));
    assert!(!workspace_allowed(&json!({})));
}

#[test]
fn canva_identity_checks_both_metadata_spellings() {
    let mut tool = json!({"name":"canva.read-design","_meta":{"connectorId":CANVA}});
    assert!(canva_tool("canva.read-design", &tool));
    assert!(!canva_tool("canva.other", &tool));
    tool["_meta"]["connector_id"] = json!("other");
    assert!(!canva_tool("canva.read-design", &tool));
    tool["_meta"] = json!({"connector_id":CANVA,"connectorId":"other"});
    assert!(!canva_tool("canva.read-design", &tool));
    tool["name"] = json!("canva.read.design");
    tool["_meta"] = json!({"connector_id":CANVA});
    assert!(!canva_tool("canva.read.design", &tool));
}

#[cfg(unix)]
mod subprocess {
    use super::*;
    use crate::Run;

    const FIXTURE: &str = r#"#!/bin/sh
printf '%s\n' "app-server $*" >> args
reply() { printf '{"id":%s,"result":%s}\n' "$id" "$1"; }
fail() { printf '{"id":%s,"error":{"code":-1,"message":"private-config-value"}}\n' "$id"; }
notice() { printf '{"method":"%s","params":%s}\n' "$1" "$2"; }
completed() { notice turn/completed '{"threadId":"thread","turn":{"id":"turn","status":"completed"}}'; }
while IFS= read -r line; do
    printf '%s\n' "$line" >> requests
    id=${line#*'"id":'}
    id=${id%%,*}
    case "$line" in
        *'"method":"initialize"'*) reply '{}' ;;
        *'"method":"account/read"'*)
            case "$SCENARIO" in
                legacy) fail ;;
                signed-out|stalled) reply '{"requiresOpenaiAuth":true,"account":null}' ;;
                *) reply '{"requiresOpenaiAuth":true,"account":{"email":"private@example.test"}}' ;;
            esac ;;
        *'"method":"account/rateLimits/read"'*) reply '{"rateLimits":{"primary":{"usedPercent":77}}}' ;;
        *'"method":"config/read"'*)
            case "$SCENARIO" in
                private) fail ;;
                stalled) : ;;
                invalid) printf 'private-config-value\n' ;;
                alias) reply '{"config":{"model":"custom-alias[1m]","model_provider":"account","model_reasoning_effort":"high","sandbox_mode":null,"mcp_servers":{"external":{"env":{"PRIVATE":"private-config-value"}}}}}' ;;
                *) reply '{"config":{"model_provider":"account","sandbox_mode":null,"mcp_servers":{"external":{"env":{"PRIVATE":"private-config-value"}}}}}' ;;
            esac ;;
        *'"method":"configRequirements/read"'*) reply '{"requirements":null}' ;;
        *'"method":"model/list"'*'"cursor":null'*) reply '{"data":[{"model":"new-model","id":"display-id","isDefault":true,"displayName":"New model","supportedReasoningEfforts":[{"reasoningEffort":"low"},"persistent","low"],"defaultReasoningEffort":"low"},{"id":"hidden","hidden":true}],"nextCursor":"more"}' ;;
        *'"method":"model/list"'*'"cursor":"more"'*)
            if [ "$SCENARIO" = repeat ]; then
                reply '{"data":[],"nextCursor":"more"}'
            else
                reply '{"data":[{"id":"other"}],"nextCursor":null}'
            fi ;;
        *'"method":"thread/resume"'*|*'"method":"thread/start"'*)
            if [ "$SCENARIO" = canva ] || [ "$SCENARIO" = unavailable ]; then
                printf '%s\n' '{"id":"server-ask","method":"mcpServer/elicitation/request"}'
            fi
            reply '{"thread":{"id":"thread"}}' ;;
        *'"method":"turn/start"'*)
            notice item/agentMessage/delta '{"threadId":"elsewhere","turnId":"turn","itemId":"msg","delta":"Other"}'
            notice item/agentMessage/delta '{"threadId":"thread","turnId":"old","itemId":"msg","delta":"Old"}'
            notice item/agentMessage/delta '{"threadId":"thread","turnId":"turn","itemId":"msg","delta":"Hello"}'
            reply '{"turn":{"id":"turn"}}'
            case "$SCENARIO" in
                stopped|steer|steer-unread|steer-refused) ;;
                stopped-approval|approve)
                    notice item/started '{"threadId":"thread","turnId":"turn","item":{"id":"cmd","type":"commandExecution","command":"echo sample"}}'
                    if [ "$SCENARIO" = approve ]; then
                        printf '%s\n' '{"id":"stale","method":"item/commandExecution/requestApproval","params":{"threadId":"thread","turnId":"old","itemId":"cmd"}}'
                    fi
                    printf '%s\n' '{"id":"approval","method":"item/commandExecution/requestApproval","params":{"threadId":"thread","turnId":"turn","itemId":"cmd"}}' ;;
                question)
                    printf '%s\n' '{"id":"ask","method":"item/tool/requestUserInput","params":{"threadId":"thread","turnId":"turn","questions":[{"id":"one","question":"Which pace?","options":[{"label":"Short"}]},{"id":"secret","isSecret":true,"question":"Password?"},{"id":"one","question":"Duplicate?"}]}}' ;;
                exit) printf 'local failure\n' >&2; exit 17 ;;
                *)
                    notice item/reasoning/textDelta '{"threadId":"thread","turnId":"turn","delta":"Private thought"}'
                    notice item/completed '{"threadId":"thread","turnId":"turn","item":{"id":"msg","type":"agentMessage","text":"Hello!"}}'
                    notice turn/completed '{"threadId":"thread","turn":{"id":"turn","status":"completed","items":[{"id":"msg","type":"agentMessage","text":"Hello!"}]}}' ;;
            esac ;;
        *'"method":"turn/steer"'*)
            if [ "$SCENARIO" = steer-refused ]; then
                fail
            else
                reply '{"turnId":"turn"}'
                if [ "$SCENARIO" = steer ]; then
                    notice item/started '{"threadId":"thread","turnId":"turn","item":{"id":"echo","type":"userMessage","clientId":"creator"}}'
                    notice item/agentMessage/delta '{"threadId":"thread","turnId":"turn","itemId":"second","delta":"Changed"}'
                fi
            fi
            completed ;;
        *'"method":"turn/interrupt"'*)
            notice turn/completed '{"threadId":"thread","turn":{"id":"turn","status":"interrupted"}}' ;;
        *'"method":"thread/compact/start"'*)
            notice turn/started '{"threadId":"elsewhere","turn":{"id":"skip"}}'
            notice turn/started '{"threadId":"thread","turn":{"id":"compaction"}}'
            reply '{}'
            if [ "$SCENARIO" != compact-none ]; then
                notice item/completed '{"threadId":"thread","turnId":"compaction","item":{"id":"compact","type":"contextCompaction"}}'
            fi
            notice turn/completed '{"threadId":"thread","turn":{"id":"compaction","status":"completed"}}' ;;
        *'"method":"app/installed"'*)
            if [ "$SCENARIO" = unavailable ]; then
                reply '{"apps":[{"id":"connector_68df33b1a2d081918778431a9cfca8ba","enabled":true,"callable":false}]}'
            else
                reply '{"apps":[{"id":"connector_68df33b1a2d081918778431a9cfca8ba","enabled":true,"callable":true}]}'
            fi ;;
        *'"method":"mcpServerStatus/list"'*) reply '{"data":[{"name":"codex_apps","tools":{"canva.read-design":{"name":"canva.read-design","description":"Read","inputSchema":{"type":"object"},"_meta":{"connector_id":"connector_68df33b1a2d081918778431a9cfca8ba"}},"canva.other":{"name":"canva.other","_meta":{"connector_id":"other"}}}}]}' ;;
        *'"method":"mcpServer/tool/call"'*) reply '{"content":[{"type":"text","text":"Design"}],"_meta":{"private":"value"}}' ;;
        *'"id":"approval","result"'*|*'"id":"ask","result"'*) completed ;;
    esac
done
printf '%s\n' closed >> shutdown
"#;

    struct Fixture {
        _directory: tempfile::TempDir,
        launcher: Launcher,
    }

    impl Fixture {
        fn new(scenario: &str) -> Self {
            let directory = tempfile::Builder::new()
                .prefix("storybench-codex-")
                .tempdir()
                .unwrap();
            let cwd = directory.path().join("Story project");
            fs::create_dir(&cwd).unwrap();
            // The first argument to the shell is the fixture. The executable
            // stays immutable across parallel process launches.
            let executable = PathBuf::from("/bin/sh");
            fs::write(cwd.join("app-server"), FIXTURE).unwrap();
            let env = HashMap::from([
                ("SCENARIO".into(), scenario.into()),
                (
                    "HOME".into(),
                    directory.path().to_string_lossy().into_owned(),
                ),
                (
                    "TMPDIR".into(),
                    directory.path().to_string_lossy().into_owned(),
                ),
                (
                    "CODEX_HOME".into(),
                    directory.path().to_string_lossy().into_owned(),
                ),
            ]);
            Self {
                _directory: directory,
                launcher: Launcher {
                    executable,
                    cwd,
                    env,
                },
            }
        }

        fn log(&self) -> Vec<Value> {
            fs::read_to_string(self.launcher.cwd.join("requests"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }

        fn args(&self) -> String {
            fs::read_to_string(self.launcher.cwd.join("args")).unwrap()
        }

        async fn canva(&self, input: Value) -> Result<Value> {
            let l = &self.launcher;
            codex_canva(&l.executable, &l.env, &l.cwd, &input).await
        }

        fn chat(&self) -> Chat {
            struct NoHost;
            #[async_trait::async_trait]
            impl Host for NoHost {
                async fn call(&self, _op: &str, _data: Value) -> Result<Value> {
                    panic!("the Codex fixture contacted the desktop host")
                }
            }
            let store = Store::new(self._directory.path().join("library")).unwrap();
            Chat::with_env(
                store,
                self._directory.path().into(),
                Arc::new(NoHost),
                self.launcher.env.clone(),
            )
        }

        fn call(&self, model: &str) -> (Call, Arc<Mutex<String>>) {
            let reply = Arc::new(Mutex::new(String::new()));
            let call = self.chat().distill_call(
                "codex",
                &json!({
                    "cwd": self.launcher.cwd, "executable": self.launcher.executable,
                    "model": model, "stage": "distill", "prompt": "Review the draft"
                }),
                CancellationToken::new(),
                reply.clone(),
            );
            (call, reply)
        }

        fn lead(&self, allow_tools: bool) -> (Call, Arc<Run>) {
            let chat = self.chat();
            chat.history(|db| {
                db.execute(
                    "INSERT INTO chats(id,library,project,folder,provider,model,title,updated) VALUES('chat','library','project',?1,'codex','','Fixture',0)",
                    [self.launcher.cwd.to_string_lossy().as_ref()],
                )?;
                db.execute("INSERT INTO turns(id,chat,message,context) VALUES('turn','chat','Review','{}')", [])?;
                Ok(())
            }).unwrap();
            let mut run = Run::new(
                "turn".into(),
                "chat".into(),
                "project",
                self.launcher.cwd.clone(),
                "codex",
            );
            run.allow_tools = allow_tools;
            let run = Arc::new(run);
            let call = chat.lead_call(
                &run,
                &json!({"cwd":self.launcher.cwd,"executable":self.launcher.executable}),
                "Review the draft".into(),
                false,
            );
            (call, run)
        }
    }

    async fn pending(run: &Run) -> Value {
        timeout(Duration::from_secs(5), async {
            loop {
                if let Some(item) = run
                    .live
                    .lock()
                    .pending
                    .front()
                    .map(|pending| pending.item.clone())
                {
                    return item;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("Codex fixture did not open a pending request")
    }

    #[tokio::test]
    async fn allow_all_accepts_supported_tools_and_stop_retires_pending_approvals() {
        let automatic = Fixture::new("approve");
        let (call, state) = automatic.lead(true);
        timeout(Duration::from_secs(5), run(call))
            .await
            .unwrap()
            .unwrap();
        let messages = automatic.log();
        let start = messages
            .iter()
            .find(|msg| msg["method"] == "thread/start")
            .unwrap();
        assert_eq!(start["params"]["sandbox"], "workspace-write");
        let answer = messages.iter().find(|msg| msg["id"] == "approval").unwrap();
        assert_eq!(answer["result"], json!({"decision":"accept"}));
        let stale = messages.iter().find(|msg| msg["id"] == "stale").unwrap();
        assert_eq!(stale["result"], json!({"decision":"decline"}));
        assert!(state.live.lock().pending.is_empty());

        let manual = Fixture::new("stopped-approval");
        let (call, state) = manual.lead(false);
        let cancel = call.cancel.clone();
        let waiting = async {
            let item = pending(&state).await;
            assert_eq!(item["title"], "Run this command once?");
            assert_eq!(item["detail"], "echo sample");
            cancel.cancel();
        };
        let (result, ()) = tokio::join!(run(call), waiting);
        assert_eq!(result.unwrap_err().to_string(), "Codex stopped.");
        assert!(state.live.lock().pending.is_empty());
        let messages = manual.log();
        assert!(!messages.iter().any(|message| message["id"] == "approval"));
        assert_eq!(
            messages.last().unwrap()["params"],
            json!({"threadId":"thread","turnId":"turn"})
        );
        assert_eq!(messages.last().unwrap()["method"], "turn/interrupt");
    }

    #[tokio::test]
    async fn native_questions_accept_creator_input_and_skip_secret_and_duplicate_ids() {
        let fixture = Fixture::new("question");
        let (call, state) = fixture.lead(true);
        let answer = async {
            let item = pending(&state).await;
            assert_eq!(item["prompt"], "Which pace?");
            assert_eq!(item["choices"], json!([{"label":"Short"}]));
            state.answer(&json!({"action":"answer","turn":state.id,"request":item["id"],"answers":["Use a longer cut."]})).unwrap();
        };
        let (result, ()) = timeout(Duration::from_secs(6), async {
            tokio::join!(run(call), answer)
        })
        .await
        .unwrap();
        result.unwrap();
        let messages = fixture.log();
        let reply = messages
            .iter()
            .find(|message| message["id"] == "ask")
            .unwrap();
        let answers = &reply["result"]["answers"];
        assert_eq!(answers["one"]["answers"], json!(["Use a longer cut."]));
        assert!(
            answers["secret"]["answers"][0]
                .s()
                .contains("Do not ask for secrets")
        );
        assert_eq!(state.live.lock().questions.len(), 1);
    }

    #[tokio::test]
    async fn steering_uses_the_native_echo_and_leaves_unread_or_refused_entries_pending() {
        for scenario in ["steer", "steer-unread", "steer-refused"] {
            let fixture = Fixture::new(scenario);
            let (call, state) = fixture.lead(true);
            state
                .live
                .lock()
                .steers
                .push(json!({"id":"creator","prompt":"Use the short cut","text":"Short cut"}));
            tokio::spawn(async move { timeout(Duration::from_secs(5), run(call)).await })
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let log = fixture.log();
            let steer = log
                .iter()
                .find(|message| message["method"] == "turn/steer")
                .unwrap();
            assert_eq!(
                steer["params"],
                json!({
                    "threadId":"thread","expectedTurnId":"turn","clientUserMessageId":"creator",
                    "input":[{"type":"text","text":"Use the short cut","text_elements":[]}]
                })
            );
            let live = state.live.lock();
            assert_eq!(live.steers[0].has("at"), scenario == "steer");
            assert_eq!(live.reply.contains("Changed"), scenario == "steer");
        }
    }

    #[tokio::test]
    async fn catalog_pages_and_aliases_expose_only_model_settings() {
        let fixture = Fixture::new("alias");
        let catalog = models(&fixture.launcher, &mut false).await.unwrap();
        assert_eq!(
            catalog,
            json!({"models":[
                {"id":"new-model","name":"New model","efforts":["low","persistent"],"defaultEffort":"low"},
                {"id":"other","name":"other","efforts":[]},
                {"id":"custom-alias[1m]","name":"custom-alias[1m]","efforts":[],"default":true,"defaultEffort":"high"}
            ]})
        );
        assert_eq!(fixture.args().trim(), "app-server --stdio");
        let messages = fixture.log();
        let methods: Vec<_> = messages
            .iter()
            .map(|message| message["method"].s())
            .collect();
        assert_eq!(
            methods,
            [
                "initialize",
                "initialized",
                "account/read",
                "config/read",
                "model/list",
                "model/list"
            ]
        );
        assert_eq!(messages[2]["params"], json!({"refreshToken":false}));
        assert_eq!(messages[4]["params"]["modelProvider"], "account");
        assert_eq!(messages[5]["params"]["cursor"], "more");
        assert!(fixture.launcher.cwd.join("shutdown").is_file());
        assert_eq!(
            models(&Fixture::new("signed-out").launcher, &mut false)
                .await
                .unwrap()["signInRequired"],
            true
        );
        assert!(
            models(&Fixture::new("legacy").launcher, &mut false)
                .await
                .unwrap()
                .get("signInRequired")
                .is_none()
        );
        for (scenario, expected) in [
            ("repeat", "repeated"),
            ("private", "model settings"),
            ("invalid", "Invalid response"),
        ] {
            let error = models(&Fixture::new(scenario).launcher, &mut false)
                .await
                .unwrap_err()
                .to_string();
            assert!(error.contains(expected), "{error}");
            assert!(!error.contains("private-config-value"));
        }
    }

    #[tokio::test]
    async fn sign_out_survives_stalled_catalog_discovery() {
        let fixture = Fixture::new("stalled");
        let catalog = fixture
            .launcher
            .catalog("codex", Duration::from_secs(1))
            .await;
        assert_eq!(catalog["signInRequired"], true);
        assert!(catalog["models"].rows().is_empty());
        assert_eq!(fixture.log().last().unwrap()["method"], "config/read");
    }

    #[tokio::test]
    async fn quota_uses_the_account_limits_rpc_without_opening_a_thread() {
        let fixture = Fixture::new("quota");
        let limits = limits(&fixture.launcher).await.unwrap();
        assert_eq!(limits["rateLimits"]["primary"]["usedPercent"], 77);
        assert_eq!(
            fixture.log().last().unwrap()["method"],
            "account/rateLimits/read"
        );
        assert_eq!(fixture.log().len(), 3);
    }

    #[tokio::test]
    async fn canva_discovery_inspection_and_call_share_only_an_ephemeral_connector_thread() {
        let fixture = Fixture::new("canva");
        assert_eq!(
            fixture.canva(json!({})).await.unwrap(),
            json!(["read-design"])
        );
        assert_eq!(
            fixture
                .canva(json!({"operation":"read-design"}))
                .await
                .unwrap(),
            json!({"description":"Read","inputSchema":{"type":"object"}})
        );
        assert!(
            fixture
                .canva(json!({"operation":"other","parameters":{}}))
                .await
                .unwrap()["error"]
                .s()
                .contains("Unknown Canva operation")
        );
        assert_eq!(
            fixture
                .canva(json!({"operation":"read-design","parameters":{"design_id":"d"}}))
                .await
                .unwrap(),
            json!({"content":[{"type":"text","text":"Design"}]})
        );
        let messages = fixture.log();
        let thread = messages
            .iter()
            .find(|msg| msg["method"] == "thread/start")
            .unwrap();
        assert_eq!(thread["params"]["ephemeral"], true);
        assert_eq!(thread["params"]["sandbox"], "read-only");
        assert_eq!(thread["params"]["approvalPolicy"], "never");
        assert_eq!(
            thread["params"]["config"],
            json!({"mcp_servers":{"external":{"enabled":false}}})
        );
        assert!(
            !messages
                .iter()
                .any(|message| message["method"] == "turn/start")
        );
        assert_eq!(
            messages
                .iter()
                .find(|message| message["id"] == "server-ask")
                .unwrap()["error"]["code"],
            -32601
        );
        let calls: Vec<_> = messages
            .iter()
            .filter(|message| message["method"] == "mcpServer/tool/call")
            .collect();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0]["params"],
            json!({"threadId":"thread","server":"codex_apps","tool":"canva.read-design","arguments":{"design_id":"d"}})
        );
        assert!(!fixture.args().contains("features.apps=false"));
        let unavailable = Fixture::new("unavailable");
        assert_eq!(
            unavailable.canva(json!({})).await.unwrap_err().to_string(),
            CANVA_ERROR
        );
        assert!(
            !unavailable
                .log()
                .iter()
                .any(|message| message["method"] == "mcpServerStatus/list")
        );
        assert_eq!(
            Fixture::new("private")
                .canva(json!({}))
                .await
                .unwrap_err()
                .to_string(),
            CANVA_ERROR
        );
    }

    #[tokio::test]
    async fn chat_replays_only_the_current_turn_and_waits_for_child_shutdown() {
        let fixture = Fixture::new("chat");
        let (call, reply) = fixture.call("new-model");
        assert_eq!(run(call).await.unwrap(), Value::Null);
        assert_eq!(&*reply.lock(), "Hello!");
        assert!(fixture.launcher.cwd.join("shutdown").is_file());
        let log = fixture.log();
        let start = log
            .iter()
            .find(|entry| entry["method"] == "thread/start")
            .unwrap();
        assert_eq!(start["params"]["sandbox"], "read-only");
        assert_eq!(start["params"]["ephemeral"], true);
        assert_eq!(
            start["params"]["config"],
            json!({"mcp_servers":{"external":{"enabled":false}}})
        );
        let turn = log
            .iter()
            .find(|entry| entry["method"] == "turn/start")
            .unwrap();
        assert!(!turn["params"].has("effort"));
        assert!(!log.iter().any(|entry| entry["method"] == "model/list"));
        assert_eq!(turn["params"]["model"], "new-model");
        assert!(fixture.args().contains("features.shell_tool=false"));
        let alias = Fixture::new("alias");
        let (mut call, _) = alias.call("");
        call.effort = Some(String::new());
        call.session_id = "thread".into();
        run(call).await.unwrap();
        let log = alias.log();
        let turn = log
            .iter()
            .find(|entry| entry["method"] == "turn/start")
            .unwrap();
        assert_eq!(turn["params"]["model"], "custom-alias[1m]");
        assert_eq!(turn["params"]["effort"], "high");
        let exiting = Fixture::new("exit");
        let (call, _) = exiting.call("");
        let error = run(call).await.unwrap_err().to_string();
        assert!(
            error.contains("exited before the turn completed (17)"),
            "{error}"
        );
        assert!(error.contains("local failure"), "{error}");
    }

    #[tokio::test]
    async fn stop_interrupts_the_current_turn_and_pre_cancel_skips_launch() {
        let fixture = Fixture::new("stopped");
        let (call, reply) = fixture.call("");
        let cancel = call.cancel.clone();
        let waiting = async {
            timeout(Duration::from_secs(5), async {
                while reply.lock().is_empty() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
            cancel.cancel();
        };
        let (result, ()) = tokio::join!(run(call), waiting);
        assert_eq!(result.unwrap_err().to_string(), "Codex stopped.");
        let messages = fixture.log();
        let last = messages.last().unwrap();
        assert_eq!(last["method"], "turn/interrupt");
        assert_eq!(last["params"], json!({"threadId":"thread","turnId":"turn"}));
        assert!(fixture.launcher.cwd.join("shutdown").is_file());
        let fresh = Fixture::new("stopped");
        let (call, _) = fresh.call("");
        call.cancel.cancel();
        assert_eq!(run(call).await.unwrap_err().to_string(), "Codex stopped.");
        assert!(!fresh.launcher.cwd.join("requests").exists());
    }

    #[tokio::test]
    async fn compaction_requires_a_matching_thread_and_compaction_receipt() {
        let fixture = Fixture::new("compact");
        let (mut call, _) = fixture.call("ignored-model");
        call.session_id = "thread".into();
        call.mcp = json!({"command":"ignored"});
        call.compact = true;
        assert_eq!(run(call).await.unwrap(), json!({}));
        let messages = fixture.log();
        let resume = messages
            .iter()
            .find(|msg| msg["method"] == "thread/resume")
            .unwrap();
        assert_eq!(
            resume["params"],
            json!({
                "threadId":"thread","cwd":fixture.launcher.cwd,"config":{"mcp_servers":{"external":{"enabled":false}}}
            })
        );
        assert!(
            !messages
                .iter()
                .any(|message| message["method"] == "turn/start")
        );
        let missing = Fixture::new("compact-none");
        let (mut call, _) = missing.call("");
        call.compact = true;
        call.session_id = "thread".into();
        assert!(
            run(call.clone())
                .await
                .unwrap_err()
                .to_string()
                .contains("did not compact")
        );
        call.session_id = "wrong".into();
        assert!(
            run(call.clone())
                .await
                .unwrap_err()
                .to_string()
                .contains("requested thread")
        );
        call.session_id.clear();
        assert!(
            run(call)
                .await
                .unwrap_err()
                .to_string()
                .contains("no thread")
        );
    }
}
