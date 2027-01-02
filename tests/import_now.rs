//! Exercise real MCP processes without a running desktop or a model client.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

async fn call(home: &Path, bound: bool, name: &str, args: Value) -> Result<Value> {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_storybench"));
    cmd.env_clear()
        .current_dir(home)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("PATH", home.join("empty-bin"))
        .env("TMPDIR", home)
        .env("TEMP", home)
        .env("TMP", home)
        .env("TOKIO_WORKER_THREADS", "2")
        .args(["mcp", "--root"])
        .arg(home.join("Library"));
    #[cfg(windows)]
    if let Some(system) = std::env::var_os("SystemRoot") {
        cmd.env("SystemRoot", system);
    }
    if bound {
        cmd.arg("--project")
            .arg(args["projectId"].as_str().unwrap())
            .env("STORYBENCH_CHAT_MODE", "video")
            .env("STORYBENCH_TURN", "local-fixture");
    }
    let mut child = cmd
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let request = json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
        "params":{"name":name,"arguments":args}});
    child
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{request}\n").as_bytes())
        .await?;
    let out = timeout(Duration::from_secs(15), child.wait_with_output()).await??;
    ensure!(out.status.success(), "MCP exited with {}", out.status);
    let response: Value = serde_json::from_slice(&out.stdout)?;
    let result = &response["result"];
    let text = result["content"][0]["text"]
        .as_str()
        .context("missing MCP result")?;
    ensure!(result["isError"] != true, "{text}");
    Ok(serde_json::from_str(text)?)
}

#[tokio::test]
async fn single_agent_call_publishes_files_and_returns_final_paths() -> Result<()> {
    let trial = tempfile::Builder::new()
        .prefix("storybench-import-")
        .tempdir()?;
    let home = trial.path();
    let project = call(
        home,
        false,
        "create_project",
        json!({"name":"Rushes","template":"walkthrough"}),
    )
    .await?;
    let id = &project["id"];
    let setup = call(
        home,
        true,
        "pipeline_skill",
        json!({"projectId":id,"mode":"video","step":"setup"}),
    )
    .await?;
    assert!(
        setup["handoff"]
            .to_string()
            .contains("import_source call moves recordings into Source immediately")
    );
    let root = home.join("Library");
    let production = root.join(project["folder"].as_str().unwrap());
    // CI can put TMPDIR under .cache. Use a visible name for just the
    // disposable inputs, as the normal importer rejects hidden paths.
    #[cfg(unix)]
    let visible = tempfile::Builder::new()
        .prefix("storybench-input-")
        .tempdir_in("/tmp")?;
    #[cfg(unix)]
    let camera = {
        let alias = visible.path().join("input");
        fs::create_dir(home.join("input"))?;
        std::os::unix::fs::symlink(home.join("input"), &alias)?;
        alias.join("Camera")
    };
    #[cfg(not(unix))]
    let camera = home.join("Camera");
    let day = camera.join("Day one");
    fs::create_dir_all(&day)?;
    let take = day.join("Clip.mov");
    let hidden = camera.join(".metadata");
    fs::write(&take, b"take one")?;
    fs::write(&hidden, b"leave me")?;
    let folder = "recordings/raw";
    let args = json!({"projectId":id,"paths":[camera,take],"folder":folder});
    let receipt = call(home, false, "import_source", args.clone()).await?;
    let file = &receipt["files"][0];
    assert_eq!(receipt.as_object().unwrap().len(), 4);
    assert_eq!(receipt["files"].as_array().unwrap().len(), 1);
    assert_eq!(receipt["bytes"], 8);
    assert_eq!(
        receipt["skipped"],
        json!([{"from":hidden,"reason":"hidden"}])
    );
    // The receipt uses a native absolute `from` and a slash-separated library `path`.
    assert_eq!(file["from"], json!(take));
    assert_eq!(file["kind"], "source");
    assert_eq!(file["originalRemoved"], true);
    assert_eq!(
        file["path"],
        "Source/recordings/raw/Camera/Day one/Clip.mov"
    );
    assert!(file["id"].is_string() && file.get("stamp").is_none());
    let target = production.join(file["path"].as_str().unwrap());
    assert_eq!(fs::read(&target)?, b"take one");
    assert!(!take.exists());
    assert_eq!(fs::read(&hidden)?, b"leave me");

    // A bound chat lead uses the same operation. Failed batches leave the
    // valid selection untouched, and a later collision preserves both takes.
    fs::create_dir_all(take.parent().unwrap())?;
    fs::write(&take, b"take two")?;
    let bad = json!({"projectId":id,"paths":[take, camera.join("missing.mov")]});
    let err = call(home, true, "import_source", bad).await.unwrap_err();
    assert!(err.to_string().contains("Not found"), "{err}");
    assert_eq!(fs::read(&take)?, b"take two");
    let second = call(home, true, "import_source", args).await?;
    let file = &second["files"][0];
    let path = "Source/recordings/raw/Camera/Day one/Clip (2).mov";
    assert_eq!(file["from"], json!(take));
    assert_eq!(file["path"], path);
    assert_eq!(fs::read(production.join(path))?, b"take two");
    assert_eq!(fs::read(target)?, b"take one");
    assert!(!take.exists());
    assert!(!root.join(".storybench/import-requests").exists());
    let manifest: Value = serde_json::from_slice(&fs::read(production.join(".storybench.json"))?)?;
    assert_eq!(manifest["revision"], second["revision"]);
    assert_eq!(
        manifest["history"].as_array().unwrap().last().unwrap()["actor"],
        "agent"
    );
    assert_eq!(
        second["revision"],
        receipt["revision"].as_u64().unwrap() + 1
    );
    Ok(())
}
