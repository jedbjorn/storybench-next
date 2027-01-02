//! Exercise the installed protocol through the native binary. Each child has
//! a private library, an isolated home, and no provider environment.
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use storybench_store::Store;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

const DEADLINE: Duration = Duration::from_secs(15);
struct Client {
    child: Child,
    output: Lines<BufReader<ChildStdout>>,
    seq: u32,
}

impl Client {
    fn start(root: &Path, id: &str, env: &[(&str, &str)], surface: Option<Value>) -> Result<Self> {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_storybench"));
        cmd.env_clear()
            .env("HOME", root)
            .env("USERPROFILE", root)
            .env("TMPDIR", root)
            .env("TEMP", root)
            .env("TMP", root)
            .env("PATH", root.join("empty-bin"))
            .env("TOKIO_WORKER_THREADS", "2")
            .current_dir(root)
            .args(["mcp", "--root"])
            .arg(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        if let Some(system) = std::env::var_os("SystemRoot") {
            cmd.env("SystemRoot", system);
        }
        if !id.is_empty() {
            cmd.args(["--project", id]);
        }
        for (k, v) in env {
            cmd.env(format!("STORYBENCH_{k}"), v);
        }
        if let Some(frame) = surface {
            cmd.arg("--surface")
                .arg(URL_SAFE_NO_PAD.encode(frame.to_string()));
        }
        let mut child = cmd.spawn()?;
        let output = BufReader::new(child.stdout.take().unwrap()).lines();
        Ok(Self {
            child,
            output,
            seq: 0,
        })
    }
    async fn send(&mut self, mut message: Value) -> Result<()> {
        message["jsonrpc"] = json!("2.0");
        self.child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(format!("{message}\r\n").as_bytes())
            .await?;
        Ok(())
    }
    async fn receive(&mut self) -> Result<Value> {
        let line = timeout(DEADLINE, self.output.next_line())
            .await??
            .context("MCP process closed stdout")?;
        Ok(serde_json::from_str(&line)?)
    }
    async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.seq += 1;
        self.send(json!({"method":method,"id":self.seq,"params":params}))
            .await?;
        let answer = self.receive().await?;
        ensure!(
            answer["id"] == self.seq && answer["jsonrpc"] == "2.0",
            "{answer}"
        );
        Ok(answer)
    }
    async fn initialize(&mut self, version: &str) -> Result<Value> {
        let init=self.request("initialize",json!({"protocolVersion":version,"capabilities":{},"clientInfo":{"name":"native-tests","version":"1"}})).await?;
        let result = &init["result"];
        assert_eq!(
            result["serverInfo"],
            json!({"name":"storybench","version":env!("CARGO_PKG_VERSION")})
        );
        assert_eq!(
            result["capabilities"],
            json!({"tools":{"listChanged":true}})
        );
        self.send(json!({"method":"notifications/initialized"}))
            .await?;
        Ok(result.clone())
    }
    async fn tool(&mut self, name: &str, args: Value) -> Result<Value> {
        let reply = self
            .request("tools/call", json!({"name":name,"arguments":args}))
            .await?;
        ensure!(reply["result"].is_object(), "{reply}");
        Ok(reply["result"].clone())
    }
    async fn call(&mut self, name: &str, args: Value) -> Result<Value> {
        let result = self.tool(name, args).await?;
        ensure!(result["isError"] != true, "{result}");
        Ok(serde_json::from_str(
            result["content"][0]["text"]
                .as_str()
                .context("missing text")?,
        )?)
    }
    async fn error(&mut self, name: &str, args: Value) -> Result<String> {
        let result = self.tool(name, args).await?;
        assert_eq!(result["isError"], true, "{result}");
        Ok(result["content"][0]["text"].as_str().unwrap().to_owned())
    }
    async fn close(mut self) -> Result<()> {
        drop(self.child.stdin.take());
        ensure!(timeout(DEADLINE, self.child.wait()).await??.success());
        assert!(
            self.output.next_line().await?.is_none(),
            "unexpected extra reply"
        );
        Ok(())
    }
}

#[tokio::test]
async fn handshake_catalog_and_protocol_errors() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut c = Client::start(dir.path(), "", &[], None)?;
    let init = c.initialize("future-version").await?;
    assert_eq!(init["protocolVersion"], "2025-11-25");
    let list = c.request("tools/list", json!({})).await?;
    let mut tools = list["result"]["tools"].clone();
    assert_eq!(tools.as_array().unwrap().len(), 34);
    // Frozen SDK catalog with the immediate import description and instructions.
    let import = tools
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "import_source")
        .unwrap();
    let description = import["description"].as_str().unwrap();
    assert!(description.contains("immediately"));
    let instructions = init["instructions"].as_str().unwrap();
    assert!(!instructions.contains("approves the move"));
    if cfg!(windows) {
        let t = tools
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|t| t["name"] == "project_context")
            .unwrap();
        t["description"] = json!(
            t["description"]
                .as_str()
                .unwrap()
                .replace("Run the command in PowerShell. ", "")
        );
    }
    let snapshot = json!({"tools":tools,"instructions":init["instructions"]});
    assert_eq!(
        storybench_core::sha256(snapshot.to_string()),
        "5977bf548bdb438c517b454ffce4d4d47b50f773d1e553a16cc68c966c90d627"
    );
    assert_eq!(c.request("ping", json!({})).await?["result"], json!({}));
    assert_eq!(
        c.request("unknown", json!({})).await?["error"]["code"],
        -32601
    );
    assert_eq!(
        c.error("no_such_tool", json!({})).await?,
        "MCP error -32602: Tool no_such_tool not found"
    );
    assert_eq!(
        c.error(
            "create_project",
            json!({"name":"   ","template":"blank","unknown":1})
        )
        .await?,
        "MCP error -32602: Input validation error: Invalid arguments for tool create_project: Too small: expected string to have >=1 characters at name\nUnrecognized key: \"unknown\""
    );
    c.close().await
}

#[tokio::test]
async fn project_lifecycle_and_bound_manual_operations() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut c = Client::start(dir.path(), "", &[], None)?;
    assert_eq!(
        c.initialize("2024-11-05").await?["protocolVersion"],
        "2024-11-05"
    );
    let state = c.call("workspace_overview", json!({})).await?;
    assert_eq!(state["total"], 0);
    let global = json!({"globalVersion":state["globalVersion"],"style":{"voice":" Direct "}});
    c.call("update_global_style", global.clone()).await?;
    assert!(
        c.error("update_global_style", global)
            .await?
            .contains("style changed")
    );
    let p = c
        .call(
            "create_project",
            json!({"template":"walkthrough","name":" Demo α "}),
        )
        .await?;
    assert_eq!(p["name"], "Demo α");
    let id = p["id"].as_str().unwrap();
    let style = c
        .call("project_context", json!({"projectId":id,"scope":"style"}))
        .await?;
    assert_eq!(style["global"]["voice"], "Direct");
    let story = c
        .call(
            "project_context",
            json!({"projectId":id,"scope":"story","limit":1}),
        )
        .await?;
    assert_eq!(story["nextOffset"], 1);
    let next = c
        .call(
            "update_project",
            json!({"projectId":id,"revision":p["revision"],"shortBeats":[{"title":"Vertical"}]}),
        )
        .await?;
    assert_eq!(next["beats"].as_u64(), p["beats"].as_u64().map(|n| n + 1));
    let folder = dir.path().join(p["folder"].as_str().unwrap());
    std::fs::write(folder.join("Assets/proof.png"), b"proof")?;
    let proof = c
        .call(
            "register_artifact",
            json!({"projectId":id,"path":"Assets/proof.png","option":{"title":" Design "}}),
        )
        .await?;
    let options = c
        .call("project_context", json!({"projectId":id,"scope":"options"}))
        .await?;
    assert_eq!(
        options["items"][0],
        json!({"fileId":proof["fileId"],"path":"Assets/proof.png","title":"Design","source":"local"})
    );
    c.close().await?;

    let mut c = Client::start(
        dir.path(),
        id,
        &[
            ("CHAT_MODE", "video"),
            ("TURN", "fixture"),
            ("STORY_FORMAT", "short"),
        ],
        None,
    )?;
    c.initialize("2025-06-18").await?;
    let story = c
        .call("project_context", json!({"projectId":id,"scope":"story"}))
        .await?;
    assert_eq!(story["items"][0]["title"], "Vertical");
    assert!(
        c.error("video_timeline", json!({}))
            .await?
            .contains("not found")
    );
    let mut operation = json!({"projectId":id,"operation":"video_timeline"});
    let schema = c.call("manual_video", operation.clone()).await?;
    assert!(
        schema["inputSchema"]["properties"]
            .get("projectId")
            .is_none()
    );
    operation["parameters"] = json!({"timeline":"sample","projectId":"another"});
    assert!(
        c.error("manual_video", operation.clone())
            .await?
            .contains("Unrecognized key")
    );
    operation["parameters"] = json!({"timeline":"sample","change":{"op":"create","source":"Source/recording.mp4","segments":[{"src":[2,1]}]}});
    assert!(
        c.error("manual_video", operation.clone())
            .await?
            .contains("change.segments.0.src End must be after start")
    );
    operation["projectId"] = json!("other");
    assert_eq!(
        c.error("manual_video", operation.clone()).await?,
        "This chat is bound to one production."
    );
    operation["projectId"] = json!(id);
    operation["parameters"]["change"]["segments"][0]["src"] = json!([0, 1]);
    std::fs::write(folder.join("Source/recording.mp4"), b"timeline fixture")?;
    assert_eq!(c.call("manual_video", operation).await?["revision"], 1);
    c.close().await
}

#[tokio::test]
async fn pinned_arc_research_rejects_replaced_transcript() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::new(dir.path())?;
    let project = store.create(&json!({"name":"Arc","template":"walkthrough"}), "agent")?;
    let id = project["id"].as_str().unwrap();
    let folder = store.project_folder(id)?;
    let transcript = "Work/transcript.json";
    let path = folder.join(transcript);
    std::fs::write(
        &path,
        json!({"duration":2,"segments":[{"start":0.1,"end":1.5,"text":"Original."}]}).to_string(),
    )?;
    let input = storybench_video::capture_video_input(&folder, transcript, "json")?;
    let mut c = Client::start(
        dir.path(),
        id,
        &[
            ("WORKER", "1"),
            ("ITERATION_STAGE", "research"),
            ("ARC", "research"),
            ("ARC_BRIEF", "interview"),
            ("ARC_TRANSCRIPT_REF", &input.to_string()),
        ],
        None,
    )?;
    c.initialize("2025-11-25").await?;
    let args = json!({"projectId":id,"transcript":transcript});
    assert_eq!(
        c.call("video_transcript", args.clone()).await?["items"][0]["text"],
        "Original."
    );
    assert!(
        c.error(
            "video_transcript",
            json!({"projectId":id,"transcript":"Work/other.json"})
        )
        .await?
        .contains("expected \"Work/transcript.json\"")
    );
    std::fs::write(path, b"replaced")?;
    assert!(
        c.error("video_transcript", args)
            .await?
            .contains("Video input changed")
    );
    assert!(
        c.error("video_brief", json!({"projectId":id,"brief":"interview"}))
            .await?
            .contains("Video input changed")
    );
    c.close().await
}

#[tokio::test]
async fn loopback_worker_envelope_and_cancellation() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let identity = json!({"app":"storybench-next","root":root});
    let router = Router::new()
        .route("/api/identity", get(move || async move { Json(identity) }))
        .route(
            "/api/worker",
            post(
                move |headers: axum::http::HeaderMap, Json(data): Json<Value>| {
                    let tx = tx.clone();
                    async move {
                        assert_eq!(headers["x-storybench"], "1");
                        tx.send(data.clone()).unwrap();
                        if data["name"] == "ask_creator" {
                            std::future::pending::<()>().await;
                        }
                        Json(json!({"requested":data["name"]}))
                    }
                },
            ),
        );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = socket.local_addr()?.port();
    let server = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
    let mut c = Client::start(
        &root,
        "fixture",
        &[
            ("TURN", "test-only"),
            ("PORT", &port.to_string()),
            ("CHAT_MODE", "video"),
            ("CANVA", "1"),
        ],
        None,
    )?;
    c.initialize("2025-06-18").await?;
    c.send(json!({"method":"tools/call","id":"pending","params":{"name":"ask_creator","arguments":{"projectId":"fixture","prompt":"  Test?  "}}})).await?;
    let first = timeout(DEADLINE, rx.recv()).await?.unwrap();
    assert_eq!(first["args"]["prompt"], "Test?");
    assert_eq!(first["token"], "test-only");
    assert_eq!(first["root"], json!(root));
    c.send(json!({"method":"notifications/cancelled","params":{"requestId":"pending"}}))
        .await?;
    let result = c.call("canva", json!({"projectId":"fixture"})).await?;
    assert_eq!(result, json!({"requested":"canva"}));
    let next = timeout(DEADLINE, rx.recv()).await?.unwrap();
    assert_eq!(next["session"], first["session"]);
    c.close().await?;
    server.abort();
    Ok(())
}

#[tokio::test]
async fn admin_discovery_posture_reference_and_import() -> Result<()> {
    let dir = tempfile::Builder::new()
        .prefix("storybench-mcp-")
        .tempdir()?;
    let root = dir.path().join("Library");
    std::fs::create_dir(&root)?;
    let mut admin = Client::start(&root, "library", &[("CHAT_MODE", "library")], None)?;
    admin.initialize("2025-03-26").await?;
    let list = admin.request("tools/list", json!({})).await?;
    let tools = list["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "workspace_admin");
    let ops = tools[0]["inputSchema"]["properties"]["operation"]["enum"]
        .as_array()
        .unwrap();
    for op in ops {
        let schema = admin
            .call("workspace_admin", json!({"operation":op}))
            .await?;
        assert_eq!(schema["inputSchema"]["type"], "object");
    }
    let owner=admin.call("workspace_admin",json!({"operation":"create_project","parameters":{"name":"Garden","brief":"For beginners"}})).await?;
    admin.close().await?;
    let mut c = Client::start(&root, "", &[], None)?;
    c.initialize("2025-11-25").await?;
    let parents = c
        .call(
            "workspace_overview",
            json!({"projectsOnly":true,"search":"arden"}),
        )
        .await?;
    assert_eq!(parents["items"][0]["parentId"], owner["projectId"]);
    let p = c
        .call(
            "create_production",
            json!({"parentId":owner["projectId"],"name":"Spring","mode":"video"}),
        )
        .await?;
    let id = &p["id"];
    let recorded = c
        .call(
            "record_posture",
            json!({"projectId":id,"topic":"x".repeat(64),"decision":"Always use a short intro."}),
        )
        .await?;
    assert_eq!(recorded["result"], "recorded");
    let state = c
        .call(
            "project_context",
            json!({"projectId":id,"scope":"postures"}),
        )
        .await?;
    assert_eq!(state["total"], 1);
    let link=c.call("add_style_reference",json!({"projectId":null,"title":"Spacing","role":"example","url":"https://example.invalid/brand"})).await?;
    assert_eq!(link["status"], "new");
    let evidence = c
        .call(
            "style_references",
            json!({"projectId":null,"id":link["id"]}),
        )
        .await?;
    assert!(evidence["items"][0].get("url").is_none());
    let original = dir.path().join("Take 1.mp4");
    std::fs::write(&original, b"take one")?;
    let request = json!({"projectId":id,"paths":[original],"folder":"recordings"});
    // The local CI cache may itself be hidden. The same import rule applies
    // to ancestors of a recording as to the filename.
    if original
        .components()
        .any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
    {
        assert!(
            c.error("import_source", request)
                .await?
                .contains("Refusing hidden path")
        );
        assert_eq!(std::fs::read(original)?, b"take one");
    } else {
        let receipt = c.call("import_source", request).await?;
        assert_eq!(receipt["files"][0]["path"], "Source/recordings/Take 1.mp4");
        assert_eq!(receipt["files"][0]["originalRemoved"], true);
        assert_eq!(receipt["bytes"], 8);
        assert!(!original.exists());
        let destination = root
            .join(p["folder"].as_str().unwrap())
            .join("Source/recordings/Take 1.mp4");
        assert_eq!(std::fs::read(destination)?, b"take one");
    }
    c.close().await
}

// This local Linux media check uses only synthetic frames and the system
// FFmpeg pair. No provider, API credentials or installed plugins are needed.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn render_progress_review_and_selected_frame() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let bin = root.join("empty-bin");
    std::fs::create_dir(&bin)?;
    for program in ["ffprobe", "ffmpeg"] {
        let path = Path::new("/usr/bin").join(program);
        if !path.is_file() {
            eprintln!("Skipping local media check without {}", path.display());
            return Ok(());
        }
        std::os::unix::fs::symlink(path, bin.join(program))?;
    }
    let store = Store::new(root)?;
    let p = store.create(&json!({"name":"Media","template":"walkthrough"}), "agent")?;
    let id = p["id"].as_str().unwrap();
    let source = "Source/fixture.mp4";
    let file = store.project_folder(id)?.join(source);
    let status = Command::new(bin.join("ffmpeg"))
        .env_clear()
        .env("HOME", root)
        .env("TMPDIR", root)
        .args([
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=64x64:r=25:d=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=2",
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-c:a",
            "aac",
        ])
        .arg(&file)
        .status()
        .await?;
    ensure!(status.success());
    let mut c = Client::start(root, id, &[], None)?;
    c.initialize("2025-11-25").await?;
    let timeline = json!({"projectId":id,"timeline":"sample","change":{
        "op":"create","source":source,"segments":[{"id":"one","src":[0,1]}]
    }});
    c.call("video_timeline", timeline).await?;
    let render = json!({"projectId":id,"name":"sample","timeline":"sample","revision":1,"width":64,"height":64,"fps":25});
    c.send(json!({"id":"render","method":"tools/call","params":{
        "name":"render_video","arguments":render,"_meta":{"progressToken":0}
    }}))
    .await?;
    let mut events = vec![];
    loop {
        let message = c.receive().await?;
        if message["id"] == "render" {
            ensure!(message["result"]["isError"] != true, "{message}");
            break;
        }
        assert_eq!(message["method"], "notifications/progress");
        assert_eq!(message["params"]["progressToken"], 0);
        events.push(message["params"].clone());
    }
    let last = events.last().context("missing render progress")?;
    assert_eq!(last["progress"], last["total"]);
    c.call(
        "register_artifact",
        json!({"projectId":id,"path":"Drafts/Video/sample.mp4"}),
    )
    .await?;
    let review = c
        .tool(
            "video_review",
            json!({"projectId":id,"name":"sample","times":[0.2]}),
        )
        .await?;
    assert_eq!(review["content"][1]["mimeType"], "image/png", "{review}");
    let files = c
        .call(
            "project_context",
            json!({"projectId":id,"scope":"files","kind":"draft"}),
        )
        .await?;
    c.close().await?;
    let file = &files["items"][0];
    let frame = json!({"fileId":file["id"],"changedAt":file.get("changedAt").unwrap_or(&file["createdAt"]),"time":0.2});
    let mut bound = Client::start(root, id, &[], Some(frame))?;
    bound.initialize("2025-11-25").await?;
    let still = bound.tool("surface_frame", json!({})).await?;
    assert_eq!(still["content"][0]["mimeType"], "image/png", "{still}");
    bound.close().await
}
