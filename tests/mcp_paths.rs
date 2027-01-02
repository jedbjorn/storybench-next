//! Wire regressions for task envelopes and the distinction between the selected
//! library path and the canonical identity used by the local worker.
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use storybench_store::Store;
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

fn mcp(root: &Path) -> Command {
    let home = root.parent().unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_storybench"));
    command
        .env_clear()
        .current_dir(home)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("TMPDIR", home)
        .env("TEMP", home)
        .env("TMP", home)
        .env("PATH", home.join("empty-bin"))
        .env("TOKIO_WORKER_THREADS", "2")
        .args(["mcp", "--root"])
        .arg(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    if let Some(system) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", system);
    }
    command
}

async fn exchange(command: &mut Command, input: &str) -> Result<Value> {
    let mut child = command.spawn()?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .await?;
    let output = timeout(Duration::from_secs(15), child.wait_with_output()).await??;
    ensure!(output.status.success());
    let reply: Value = serde_json::from_slice(&output.stdout)?;
    ensure!(
        reply["jsonrpc"] == "2.0" && reply["id"] == "test",
        "{reply}"
    );
    Ok(reply)
}

async fn request(command: &mut Command, method: &str, params: Value) -> Result<Value> {
    let message = json!({"jsonrpc":"2.0","id":"test","method":method,"params":params});
    exchange(command, &format!("{message}\n")).await
}

async fn call(command: &mut Command, name: &str, args: Value) -> Result<Value> {
    let reply = request(command, "tools/call", json!({"name":name,"arguments":args})).await?;
    ensure!(
        reply["result"]["isError"] != true && reply.get("error").is_none(),
        "{reply}"
    );
    Ok(serde_json::from_str(
        reply["result"]["content"][0]["text"]
            .as_str()
            .context("missing text")?,
    )?)
}

#[tokio::test]
async fn invalid_stdio_envelopes_are_skipped_before_dispatch() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("Library");
    let create = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
        "name":"create_project","arguments":{"name":"Sample","template":"walkthrough"}
    }});
    let mut misplaced = create.clone();
    misplaced["task"] = json!({"ttl":"invalid"});
    let mut input = format!("invalid JSON\n{misplaced}\n");
    for meta in [
        json!({"io.modelcontextprotocol/related-task":{"taskId":false}}),
        json!({"progressToken":[]}),
        json!(null),
    ] {
        let mut message = create.clone();
        message["params"]["_meta"] = meta;
        input.push_str(&format!("{message}\n"));
    }
    // The transport drops malformed envelopes and continues on the next line.
    let ping = json!({"jsonrpc":"2.0","id":"test","method":"ping","params":{"_meta":{
        "io.modelcontextprotocol/related-task":{"taskId":"example"},"progressToken":0,"other":true
    }}});
    let reply = exchange(&mut mcp(&root), &format!("{input}{ping}\n")).await?;
    assert_eq!(reply["result"], json!({}));
    assert_eq!(Store::new(&root)?.catalog("")?["projects"], json!([]));
    Ok(())
}

#[tokio::test]
async fn invalid_tasks_never_create_a_project() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("Library");
    let mut cmd = mcp(&root);
    let args = json!({"name":"Sample","template":"walkthrough"});
    let create = |task: Value| json!({"name":"create_project","arguments":args,"task":task});
    for (task, expected, received, path) in [
        (
            json!({"ttl":"invalid"}),
            "number",
            "string",
            json!(["params", "task", "ttl"]),
        ),
        (
            json!({"ttl":null}),
            "number",
            "null",
            json!(["params", "task", "ttl"]),
        ),
        (json!(null), "object", "null", json!(["params", "task"])),
        (json!([]), "object", "array", json!(["params", "task"])),
        (json!(false), "object", "boolean", json!(["params", "task"])),
    ] {
        let reply = request(&mut cmd, "tools/call", create(task)).await?;
        assert_eq!(Store::new(&root)?.catalog("")?["projects"], json!([]));
        let issues = json!([{"expected":expected,"code":"invalid_type","path":path,
            "message":format!("Invalid input: expected {expected}, received {received}")}]);
        assert_eq!(
            reply["error"],
            json!({"code":-32603,"message":serde_json::to_string_pretty(&issues)?})
        );
    }
    for task in [json!({}), json!({"ttl":-0.5,"extra":true})] {
        let reply = request(&mut cmd, "tools/call", create(task)).await?;
        assert_eq!(
            reply["error"],
            json!({"code":-32603,
            "message":"Server does not support task creation (required for tools/call)"})
        );
    }
    // Ping has no task field in its request schema.
    let ping = request(&mut cmd, "ping", json!({"task":{"ttl":"invalid"}})).await?;
    assert_eq!(ping["result"], json!({}));
    assert_eq!(
        call(&mut cmd, "workspace_overview", json!({})).await?["total"],
        0
    );
    assert_eq!(
        call(&mut cmd, "create_project", args).await?["name"],
        "Sample"
    );
    Ok(())
}

#[tokio::test]
async fn selected_library_paths_and_canonical_worker_identity() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("Library");
    let alias = dir.path().join("Selected library");
    std::fs::create_dir(&root)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&root, &alias)?;
    #[cfg(windows)]
    ensure!(
        Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&alias)
            .arg(&root)
            .status()
            .await?
            .success()
    );
    let mut cmd = mcp(&alias);
    assert_eq!(
        call(&mut cmd, "workspace_overview", json!({})).await?["root"],
        json!(alias)
    );
    let project = call(
        &mut cmd,
        "create_project",
        json!({"name":"Sample","template":"walkthrough"}),
    )
    .await?;
    let id = &project["id"];
    let folder = alias.join(project["folder"].as_str().unwrap());
    assert!(folder.is_dir());
    let summary = call(
        &mut cmd,
        "project_context",
        json!({"projectId":id,"scope":"summary"}),
    )
    .await?;
    assert_eq!(summary["folder"], json!(folder));
    let feedback = call(
        &mut cmd,
        "project_context",
        json!({"projectId":id,"scope":"feedback"}),
    )
    .await?;
    assert_eq!(feedback["folder"], json!(folder));
    assert!(
        feedback["frameCommand"]
            .as_str()
            .unwrap()
            .contains(&format!("'--root' '{}' '--project'", alias.display()))
    );
    let admin = call(
        &mut cmd,
        "workspace_admin",
        json!({"operation":"production",
        "parameters":{"productionId":id,"scope":"feedback"}}),
    )
    .await?;
    assert_eq!(admin, feedback);
    let guide = call(
        &mut cmd,
        "pipeline_skill",
        json!({"projectId":id,"mode":"slides","step":"build"}),
    )
    .await?;
    let workspace = folder.join("Pipeline").join("Slides");
    assert_eq!(guide["project"], json!(folder));
    assert_eq!(guide["workspace"], json!(workspace));
    assert_eq!(
        guide["profile"],
        json!(workspace.join("presentations.json"))
    );
    assert!(
        guide["init"]
            .as_str()
            .unwrap()
            .ends_with(&format!("'{}'", workspace.display()))
    );

    let canonical = root.canonicalize()?;
    let identity = json!({"app":"storybench-next","root":canonical});
    let router = Router::new()
        .route("/api/identity", get(move || async move { Json(identity) }))
        .route(
            "/api/worker",
            post(|Json(body): Json<Value>| async move { Json(body) }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    cmd.env("STORYBENCH_PORT", listener.local_addr()?.port().to_string());
    let server = tokio::spawn(async move { axum::serve(listener, router).await });
    let receipt = call(
        &mut cmd,
        "agent_status",
        json!({"projectId":id,"workerId":"00000000-0000-0000-0000-000000000000"}),
    )
    .await?;
    server.abort();
    assert_eq!(receipt["root"], json!(canonical));
    Ok(())
}
