use super::*;
use tempfile::{TempDir, tempdir};

fn launcher(folder: &TempDir) -> Launcher {
    Launcher {
        executable: folder.path().join("fake claude"),
        cwd: folder.path().to_owned(),
        env: HashMap::from([
            (
                "HOME".to_owned(),
                folder.path().to_string_lossy().into_owned(),
            ),
            (
                "USERPROFILE".to_owned(),
                folder.path().to_string_lossy().into_owned(),
            ),
            ("CLAUDE_CONFIG_DIR".to_owned(), "config".to_owned()),
            (
                "TMPDIR".to_owned(),
                folder.path().to_string_lossy().into_owned(),
            ),
        ]),
    }
}

#[test]
fn catalog_uses_only_the_matching_initialization_response() {
    let dir = tempdir().unwrap();
    let mut launcher = launcher(&dir);
    let output = r#"
debug logging
{"type":"control_response","response":{"request_id":"other","subtype":"success","response":{"models":[]}}}
{"type":"control_response","response":{"request_id":"models","subtype":"success","response":{"account":{"apiProvider":"firstParty","tokenSource":"none","name":"private"},"models":[{"value":"default","displayName":"Recommended","resolvedModel":"claude-new-7","supportedEffortLevels":["quick","Max","quick","---","x\u0000",5],"defaultEffort":"Max"},{"value":"fast","supportsEffort":false,"supportedEffortLevels":["high"]},{"value":"--invalid"},{"value":"with\uFEFFspace"}]}}}
"#;
    let catalog = config::catalog(output, &launcher).unwrap();
    assert_eq!(
        catalog,
        json!({
            "models": [
                {"id": "default", "name": "Recommended · claude-new-7", "default": true, "efforts": ["quick", "Max"], "defaultEffort": "Max"},
                {"id": "fast", "name": "fast", "efforts": []},
            ],
            "signInRequired": true
        })
    );
    launcher
        .env
        .insert("ANTHROPIC_BASE_URL".into(), "http://localhost".into());
    assert!(
        !config::catalog(output, &launcher)
            .unwrap()
            .has("signInRequired")
    );
    assert!(config::catalog(r#"{"type":"control_response","response":{"request_id":"models","subtype":"error","error":"private"}} "#, &launcher)
        .unwrap_err().to_string().contains("did not report"));
}

#[test]
fn settings_copy_only_optional_plugin_ids_and_stop_at_repository_root() {
    let dir = tempdir().unwrap();
    let mut cli = launcher(&dir);
    let repo = dir.path().join("repo");
    cli.cwd = repo.join("nested");
    fs::create_dir_all(cli.cwd.join("config/plugins")).unwrap();
    fs::create_dir_all(cli.cwd.join(".claude")).unwrap();
    fs::create_dir_all(repo.join(".claude")).unwrap();
    fs::create_dir_all(dir.path().join(".claude")).unwrap();
    fs::write(repo.join(".git"), "worktree marker").unwrap();
    fs::write(cli.cwd.join("config/plugins/installed_plugins.json"), "\u{feff}{\"plugins\":{\"first@local\":[{\"installPath\":\"private\"}],\"default@builtin\":[],\"invalid@@local\":[]}}").unwrap();
    fs::write(
        cli.cwd.join("config/settings.json"),
        r#"{"enabledPlugins":{"extra@local":false},"env":{"TOKEN":"private"}}"#,
    )
    .unwrap();
    fs::write(
        cli.cwd.join(".claude/settings.json"),
        r#"{"enabledPlugins":{"nested@work":true}}"#,
    )
    .unwrap();
    fs::write(
        repo.join(".claude/settings.local.json"),
        r#"{"enabledPlugins":{"parent@market":true,"first@local":true}}"#,
    )
    .unwrap();
    fs::write(
        dir.path().join(".claude/settings.json"),
        r#"{"enabledPlugins":{"outside@local":true}}"#,
    )
    .unwrap();
    let result = config::tool_settings(&cli);
    assert_eq!(
        result,
        json!({
            "disableClaudeAiConnectors": true,
            "syncClaudeAiSkills": false,
            "syncClaudeAiPlugins": false,
            "enabledPlugins": {"extra@local": false, "first@local": false, "nested@work": false, "parent@market": false}
        })
    );
    assert_eq!(
        result["enabledPlugins"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["extra@local", "first@local", "nested@work", "parent@market"]
    );
}

#[test]
fn usage_keeps_distinct_requests_and_cache_durations() {
    let mut meter = meter::Meter::default();
    let init = json!({"type": "system", "subtype": "init", "model": "fallback"});
    assert!(meter.update(&init).is_none());
    let first = json!({"type": "stream_event", "event": {"type": "message_start", "message": {
        "id": "one", "model": "one-model",
        "usage": {"input_tokens": 10, "cache_read_input_tokens": 20, "cache_creation_input_tokens": 5,
                  "output_tokens": 1, "cache_creation": {"ephemeral_5m_input_tokens": 2}, "speed": "fast"}
    }}});
    let opened = meter.update(&first).unwrap();
    assert_eq!(opened["output"], 0);
    assert_eq!(opened["write"], 2);
    assert_eq!(opened["write1h"], 3);
    assert_eq!(opened["speed"], "fast");
    assert!(!meter.snapshot(&Value::Null).has("output"));
    let delta = json!({"type": "stream_event", "event": {"type": "message_delta", "usage": {"output_tokens": 4, "speed": "standard"}}});
    let streamed = meter.update(&delta).unwrap();
    assert_eq!(streamed["at"], opened["at"]);
    assert_eq!(streamed["output"], 4);
    assert_eq!(streamed["speed"], "fast");
    meter.update(&json!({"type": "stream_event", "event": {"type": "message_stop"}}));
    assert!(meter.update(&delta).is_none());
    let mut replay = first["event"]["message"].clone();
    replay["usage"].drop_key("cache_creation");
    let replayed = meter
        .update(&json!({"type": "assistant", "message": replay}))
        .unwrap();
    assert_eq!(streamed, replayed);

    let second = meter
        .update(&json!({"type": "assistant", "message": {
            "id": "two", "model": "two-model", "usage": {"input_tokens": 7.0}
        }}))
        .unwrap();
    assert_eq!(second["input"], 7);
    let failed = json!({
        "type": "result", "subtype": "error_during_execution", "is_error": true,
        "usage": {"input_tokens": 3, "output_tokens": 1},
        "modelUsage": {"one-model": {"inputTokens": 999}}
    });
    let incomplete = meter.snapshot(&failed);
    assert_eq!(incomplete["directInput"], 17);
    assert_eq!(incomplete["output"], 4);
    assert_eq!(incomplete["models"], json!(["one-model", "two-model"]));
    assert_eq!(
        incomplete["partial"],
        json!([
            "input",
            "uncachedInput",
            "cachedInput",
            "cacheWrite",
            "total"
        ])
    );
    assert_eq!(incomplete["complete"], false);
    let succeeded = json!({
        "type": "result", "subtype": "success",
        "usage": {"input_tokens": 17, "cache_read_input_tokens": 20, "cache_creation_input_tokens": 5, "output_tokens": 8}
    });
    let complete = meter.snapshot(&succeeded);
    assert_eq!(complete["total"], 50);
    assert_eq!(complete["output"], 8);
    assert_eq!(complete["complete"], true);
    assert!(!complete.has("partial"));
    assert_eq!(
        meter::context_size(&json!({"input_tokens": 12, "output_tokens": 1.0})),
        Some(13)
    );
    assert_eq!(
        meter::context_size(&json!({"input_tokens": 9_007_199_254_740_991u64, "output_tokens": 1})),
        None
    );
}

#[test]
fn questionnaire_answers_preserve_labels_and_choice_order() {
    let question = json!({
        "question": "Which formats?", "custom": false, "multiSelect": true,
        "options": [{"label": "Slides"}, {"label": " Video "}]
    });
    assert_eq!(
        questionnaire_answer(&question, &json!([" Video ", "Slides"])).as_deref(),
        Some(" Video , Slides")
    );
    assert!(questionnaire_answer(&question, &json!(["Slides", "Video"])).is_none());
    assert!(questionnaire_answer(&question, &Value::Null).is_none());
    assert!(!unique_questions(
        json!([{"question": "same"}, {"question": "same"}]).rows()
    ));
}

#[cfg(unix)]
mod process {
    use super::*;
    use std::{os::unix::fs::PermissionsExt, sync::Arc};

    struct Host;
    #[async_trait::async_trait]
    impl crate::Host for Host {
        async fn call(&self, _: &str, _: Value) -> Result<Value> {
            panic!("local CLI fixtures never call the host")
        }
    }

    struct Fixture {
        dir: TempDir,
        launcher: Launcher,
    }

    impl Fixture {
        fn new(script: &str) -> Self {
            let dir = tempdir().unwrap();
            let launcher = launcher(&dir);
            // The fixture only emits local NDJSON and records stdin. It runs with
            // an empty profile and inherits no account or model configuration.
            fs::write(&launcher.executable, format!(
                "#!/bin/sh\nset -eu\nprintf '%s\\n' \"$@\" > args\nsend() {{ printf '%s\\n' \"$1\"; }}\nread_frame() {{ IFS= read -r frame; printf '%s\\n' \"$frame\" >> wire; }}\n{script}\n"
            )).unwrap();
            fs::set_permissions(&launcher.executable, fs::Permissions::from_mode(0o700)).unwrap();
            Self { dir, launcher }
        }

        fn lead(&self, allow_tools: bool) -> (Call, Arc<Run>) {
            let store = Store::new(self.dir.path().join("library")).unwrap();
            let chat = Chat::with_env(
                store,
                self.dir.path().into(),
                Arc::new(Host),
                self.launcher.env.clone(),
            );
            let mut run = Run::new(
                "turn".into(),
                "chat".into(),
                "project",
                self.launcher.cwd.clone(),
                "claude",
            );
            run.allow_tools = allow_tools;
            let run = Arc::new(run);
            let mut call = chat.lead_call(
                &run,
                &json!({
                    "executable": self.launcher.executable,
                    "cwd": self.launcher.cwd,
                    "mcp": {"command": "/fixture/storybench", "env": {"FIXTURE": "present"}}
                }),
                "--a prompt\n\"hello\"".into(),
                false,
            );
            call.launcher = self.launcher.clone();
            (call, run)
        }

        fn wire(&self) -> Vec<Value> {
            fs::read_to_string(self.dir.path().join("wire"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }

        fn args(&self) -> Vec<String> {
            fs::read_to_string(self.dir.path().join("args"))
                .unwrap()
                .lines()
                .map(str::to_owned)
                .collect()
        }
    }

    async fn execute(call: Call) -> Result<Value> {
        timeout(Duration::from_secs(5), run(call))
            .await
            .expect("fixture exceeded its deadline")
    }

    fn option<'a>(args: &'a [String], key: &str) -> Option<&'a str> {
        let i = args.iter().position(|v| v == key)?;
        args.get(i + 1).map(String::as_str)
    }

    async fn pending(run: &Run, field: &str, value: &str) -> Value {
        timeout(Duration::from_secs(4), async {
            loop {
                if let Some(item) = run
                    .live
                    .lock()
                    .pending
                    .front()
                    .filter(|p| p.item[field] == value)
                {
                    break item.item.clone();
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("fixture did not open the expected prompt")
    }

    #[tokio::test]
    async fn discovery_sends_no_user_message_and_closes_stdin() {
        let fixture = Fixture::new(
            r#"
read_frame
if IFS= read -r extra; then exit 6; fi
send 'not json'
send '{"type":"control_response","response":{"subtype":"success","request_id":"models","response":{"models":[{"value":"sonnet"}]}}}'
"#,
        );
        let catalog = models(&fixture.launcher).await.unwrap();
        assert_eq!(
            catalog["models"],
            json!([{"id": "sonnet", "name": "sonnet", "efforts": []}])
        );
        assert_eq!(fixture.args(), config::DISCOVERY_ARGS);
        assert_eq!(
            fixture.wire(),
            vec![json!({
                "type": "control_request", "request_id": "models", "request": {"subtype": "initialize", "hooks": {}}
            })]
        );

        let errored = Fixture::new(r#"send 'private account diagnostic' >&2; exit 1"#);
        assert_eq!(
            models(&errored.launcher).await.unwrap_err().to_string(),
            "Could not read the Claude Code model list."
        );
    }

    #[test]
    fn arguments_reset_resumed_model_and_keep_existing_tool_scopes() {
        let fixture = Fixture::new("");
        let (mut call, _) = fixture.lead(true);
        call.session_id = "sid".into();
        call.effort = Some("extreme".into());
        let args = config::arguments(&call).unwrap();
        assert_eq!(option(&args, "--model"), Some("default"));
        assert_eq!(option(&args, "--resume"), Some("sid"));
        assert_eq!(option(&args, "--effort"), Some("extreme"));
        assert_eq!(option(&args, "--permission-mode"), Some("manual"));
        assert_eq!(
            option(&args, "--tools"),
            Some("Read,Write,Edit,Glob,Grep,Bash,ToolSearch,AskUserQuestion")
        );
        call.stage = "research".into();
        assert_eq!(
            option(&config::arguments(&call).unwrap(), "--tools"),
            Some("AskUserQuestion")
        );
        call.mcp["env"]["STORYBENCH_ARC"] = json!("research");
        assert_eq!(
            option(&config::arguments(&call).unwrap(), "--tools"),
            Some("")
        );
        call.effort = Some("--permission-mode".into());
        assert!(
            config::arguments(&call)
                .unwrap_err()
                .to_string()
                .contains("effort")
        );
        call.effort = None;
        call.mcp = Value::Null;
        call.stage = "distill".into();
        let args = config::arguments(&call).unwrap();
        for flag in [
            "--safe-mode",
            "--no-session-persistence",
            "--strict-mcp-config",
        ] {
            assert!(args.iter().any(|arg| arg == flag));
        }
        assert_eq!(option(&args, "--tools"), Some(""));
        assert_eq!(option(&args, "--mcp-config"), None);
    }

    #[tokio::test]
    async fn steering_acknowledgment_survives_a_result_race_without_duplicate_usage() {
        let fixture = Fixture::new(
            r#"
read_frame
send '{"type":"system","subtype":"init","permissionMode":"default","session_id":"sid"}'
send '{"type":"stream_event","event":{"type":"message_start"}}'
send '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Working."}}}'
send '{"type":"assistant","message":{"id":"a","content":[{"type":"text","text":"Working."}]}}'
send '{"type":"assistant","parent_tool_use_id":"delegated","message":{"content":[{"type":"text","text":"private"}]}}'
send '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"Read"}}}'
read_frame
send '{"type":"result","subtype":"success","session_id":"sid","usage":{"input_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":5}}'
send '{"type":"user","uuid":"steer","isReplay":true}'
send '{"type":"stream_event","event":{"type":"message_start"}}'
send '{"type":"assistant","message":{"id":"b","usage":{"input_tokens":20,"output_tokens":1},"content":[{"type":"text","text":"Changed."}]}}'
send '{"type":"result","subtype":"success","session_id":"sid","usage":{"input_tokens":20,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":5},"modelUsage":{"old":{"inputTokens":1000}}}'
"#,
        );
        let (call, lead) = fixture.lead(true);
        lead.live
            .lock()
            .steers
            .push(json!({"id": "steer", "prompt": "Use the short cut"}));
        assert_eq!(execute(call).await.unwrap(), Value::Null);
        let state = lead.live.lock();
        assert_eq!(state.session, "sid");
        assert_eq!(state.reply, "Working.\n\nChanged.");
        assert_eq!(state.status, "Using Read");
        assert_eq!(state.steers[0]["at"], 10);
        assert_eq!(state.usage["input"], 30);
        assert_eq!(state.usage["output"], 10);
        assert_eq!(state.context, Some(21));
        let wire = fixture.wire();
        assert_eq!(wire.len(), 2);
        assert_eq!(wire[0]["message"]["content"], "--a prompt\n\"hello\"");
        assert_eq!(wire[1]["message"]["content"], "Use the short cut");
        assert_eq!(wire[1]["session_id"], "sid");
        assert_eq!(wire[1]["uuid"], "steer");
    }

    #[tokio::test]
    async fn allow_all_replies_with_only_the_reviewed_input() {
        let fixture = Fixture::new(
            r#"
read_frame
send '{"type":"control_request","request_id":"first","parent_tool_use_id":"delegate","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo hello"},"permission_suggestions":[{"type":"setMode","mode":"acceptEdits"}]}}'
read_frame
send '{"type":"control_request","request_id":"unknown","request":{"subtype":"unsupported"}}'
read_frame
send '{"type":"result","subtype":"success","result":"Finished."}'
"#,
        );
        let (call, lead) = fixture.lead(true);
        execute(call).await.unwrap();
        let wire = fixture.wire();
        assert_eq!(
            wire[1],
            control_frame(
                "first",
                json!({
                    "behavior": "allow", "updatedInput": {"command": "echo hello"}
                })
            )
        );
        assert_eq!(wire[2]["response"]["subtype"], "error");
        assert_eq!(lead.live.lock().reply, "Finished.");
        assert!(lead.live.lock().pending.is_empty());
    }

    #[tokio::test]
    async fn malformed_and_oversized_actions_keep_the_existing_protocol_denials() {
        let fixture = Fixture::new("");
        let (call, lead) = fixture.lead(true);
        for request in [
            json!({"tool_name": "Bash", "input": ["echo hello"]}),
            json!({"tool_name": "invalid tool", "input": {}}),
        ] {
            let reply = permission(&call, &request).await;
            assert_eq!(
                reply,
                deny("Storybench cannot answer this kind of request.")
            );
        }
        let request = json!({"tool_name": "Bash", "input": {"command": "🧪".repeat(12_000)}});
        assert_eq!(
            permission(&call, &request).await,
            deny("This action is too large to review. Break it into smaller steps.")
        );
        assert!(lead.live.lock().pending.is_empty());
    }

    #[tokio::test]
    async fn withdrawing_one_permission_removes_its_prompt_and_ignores_its_reply() {
        let fixture = Fixture::new(
            r#"
read_frame
send '{"type":"control_request","request_id":"old","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"file_path":"old"}}}'
while [ ! -f withdraw ]; do /bin/sleep 0.01; done
send '{"type":"control_cancel_request","request_id":"old"}'
send '{"type":"control_request","request_id":"new","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"file_path":"new"}}}'
read_frame
send '{"type":"result","subtype":"success"}'
"#,
        );
        let (call, lead) = fixture.lead(false);
        let reviewer = async {
            let title = "Allow Claude to use Read?";
            let old = pending(&lead, "title", title).await;
            assert_eq!(
                serde_json::from_str::<Value>(old["detail"].s()).unwrap()["file_path"],
                "old"
            );
            fs::write(fixture.dir.path().join("withdraw"), "").unwrap();
            let new = timeout(Duration::from_secs(4), async {
                loop {
                    let item = pending(&lead, "title", title).await;
                    if item["id"] != old["id"] {
                        break item;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
            assert!(lead.answer(&json!({"action": "approve", "turn": "turn", "request": old["id"], "allow": true})).is_err());
            lead.answer(
                &json!({"action": "approve", "turn": "turn", "request": new["id"], "allow": false}),
            )
            .unwrap();
        };
        let (result, ()) = tokio::join!(execute(call), reviewer);
        result.unwrap();
        let wire = fixture.wire();
        assert_eq!(wire.len(), 2);
        assert_eq!(wire[1]["response"]["request_id"], "new");
        assert_eq!(wire[1]["response"]["response"]["behavior"], "deny");
    }

    #[tokio::test]
    async fn native_questions_are_sequential_and_a_skipped_answer_denies_the_request() {
        let fixture = Fixture::new(
            r#"
read_frame
send '{"type":"control_request","request_id":"ask","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[{"header":"Output","question":"Which formats?","options":[{"label":"Slides"},{"label":"Video"}],"multiSelect":true},{"header":"Heading","question":"What title?","options":[]}]}}}'
read_frame
send '{"type":"control_request","request_id":"skip","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":{"questions":[{"question":"Skip this?", "options":[]}]}}}'
read_frame
send '{"type":"result","subtype":"success"}'
"#,
        );
        let (call, lead) = fixture.lead(true);
        let creator = async {
            for (prompt, values) in [
                ("Which formats?", json!(["Slides", "Video"])),
                ("What title?", json!(["Title"])),
                ("Skip this?", Value::Null),
            ] {
                let question = pending(&lead, "prompt", prompt).await;
                lead.answer(&json!({"action": "answer", "turn": "turn", "request": question["id"], "answers": values})).unwrap();
            }
        };
        let (result, ()) = tokio::join!(execute(call), creator);
        result.unwrap();
        let wire = fixture.wire();
        assert_eq!(
            wire[1]["response"]["response"]["updatedInput"]["answers"],
            json!({"Which formats?": "Slides, Video", "What title?": "Title"})
        );
        assert_eq!(wire[2]["response"]["response"]["behavior"], "deny");
    }

    #[tokio::test]
    async fn stop_interrupts_an_unanswered_permission_and_closes_the_child() {
        let fixture = Fixture::new(
            r#"
trap 'printf stopped > stopped; exit 0' INT
read_frame
send '{"type":"control_request","request_id":"pending","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"file_path":"waiting"}}}'
while :; do /bin/sleep 0.05; done
"#,
        );
        let (call, lead) = fixture.lead(false);
        let cancel = call.cancel.clone();
        let stopper = async {
            pending(&lead, "title", "Allow Claude to use Read?").await;
            cancel.cancel();
        };
        let (result, ()) = tokio::join!(execute(call), stopper);
        assert_eq!(result.unwrap_err().to_string(), "Stopped");
        assert_eq!(
            fs::read_to_string(fixture.dir.path().join("stopped")).unwrap(),
            "stopped"
        );
        assert_eq!(fixture.wire().len(), 1);
        assert!(lead.live.lock().pending.is_empty());

        let never = Fixture::new("exit 7");
        let (call, _) = never.lead(true);
        call.cancel.cancel();
        assert_eq!(execute(call).await.unwrap_err().to_string(), "Stopped");
        assert!(!never.dir.path().join("args").exists());
    }

    #[tokio::test]
    async fn stop_terminates_a_cli_that_ignores_interrupt() {
        let fixture = Fixture::new(
            r#"
trap '' INT
read_frame
send '{"type":"control_request","request_id":"pending","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"file_path":"waiting"}}}'
printf '%s\n' "$$" > child_pid
exec /bin/sleep 30
"#,
        );
        let (call, lead) = fixture.lead(false);
        let cancel = call.cancel.clone();
        let stopper = async {
            pending(&lead, "title", "Allow Claude to use Read?").await;
            cancel.cancel();
        };
        let (result, ()) = tokio::join!(execute(call), stopper);
        assert_eq!(result.unwrap_err().to_string(), "Stopped");
        let pid = fs::read_to_string(fixture.dir.path().join("child_pid")).unwrap();
        let probing = std::process::Command::new("/bin/kill")
            .args(["-s", "0", "--", pid.trim()])
            .output()
            .unwrap();
        assert!(!probing.status.success());
        assert!(lead.live.lock().pending.is_empty());
    }

    #[tokio::test]
    async fn manual_compaction_preserves_isolation_and_requires_a_boundary() {
        let fixture = Fixture::new(
            r#"
printf '%s\n' "$CLAUDE_CODE_AUTO_COMPACT_WINDOW" "${DISABLE_COMPACT-unset}" "${DISABLE_AUTO_COMPACT-unset}" > compact_env
read_frame
send '{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"manual","pre_tokens":212000,"post_tokens":18000}}'
send '{"type":"result","subtype":"success","result":"summary","session_id":"sid"}'
"#,
        );
        let (mut call, lead) = fixture.lead(true);
        call.compact = true;
        call.session_id = "sid".into();
        call.launcher
            .env
            .insert("DISABLE_COMPACT".into(), "1".into());
        call.launcher
            .env
            .insert("DISABLE_AUTO_COMPACT".into(), "1".into());
        assert_eq!(
            execute(call).await.unwrap(),
            json!({"before": 212000, "after": 18000, "trigger": "manual"})
        );
        let args = fixture.args();
        assert_eq!(option(&args, "--tools"), Some(""));
        assert_eq!(option(&args, "--mcp-config"), None);
        assert_eq!(option(&args, "--disable-slash-commands"), None);
        assert!(option(&args, "--settings").is_some());
        assert_eq!(option(&args, "--resume"), Some("sid"));
        assert_eq!(fixture.wire()[0]["message"]["content"], "/compact");
        assert_eq!(
            fs::read_to_string(fixture.dir.path().join("compact_env")).unwrap(),
            "400000\nunset\nunset\n"
        );
        assert!(lead.live.lock().reply.is_empty());

        let missing = Fixture::new(r#"read_frame; send '{"type":"result","subtype":"success"}'"#);
        let (mut call, _) = missing.lead(true);
        call.compact = true;
        call.session_id = "sid".into();
        assert!(
            execute(call)
                .await
                .unwrap_err()
                .to_string()
                .contains("did not compact")
        );
    }

    #[tokio::test]
    async fn fails_on_bad_framing_session_or_permission_mode_and_reports_native_diagnostics() {
        let cases = [
            ("printf 'not json\\n'", "Invalid Claude Code stream."),
            (
                r#"send '{"type":"result","subtype":"success","session_id":"wrong"}'"#,
                "unexpected session",
            ),
            (
                r#"send '{"type":"system","subtype":"init","permissionMode":"acceptEdits"}'"#,
                "manual approval mode",
            ),
            (
                r#"send '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Sign in first"]}'"#,
                "Claude Code: Sign in first",
            ),
            (
                r#"send '{"type":"result","subtype":"success"}'; printf 'diagnostic\n' >&2; exit 7"#,
                "Claude Code: diagnostic",
            ),
            ("exit 0", "Claude Code: No final response."),
            (
                r#"send '{"type":"control_request","request_id":"dup","request":{"subtype":"unsupported"}}'; send '{"type":"control_request","request_id":"dup","request":{"subtype":"unsupported"}}'"#,
                "Invalid Claude Code permission request.",
            ),
        ];
        for (script, expected) in cases {
            let fixture = Fixture::new(&format!("read_frame\n{script}"));
            let (mut call, _) = fixture.lead(true);
            call.session_id = "sid".into();
            let actual = execute(call).await.unwrap_err().to_string();
            assert!(
                actual.contains(expected),
                "{actual:?} should contain {expected:?}"
            );
        }
    }
}
