//! Exercise the actual CLI and loopback HTTP stack with an empty desktop home.
//! The Windows profile override has a separate process test in `server`.
#![cfg(unix)]

use std::{path::Path, process::Stdio, time::Duration};

use anyhow::{Context, Result};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    time::timeout,
};

fn cli(home: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_storybench"));
    command
        .env_clear()
        .env("HOME", home)
        .env("TMPDIR", home)
        .env("PATH", home.join("empty-bin"))
        .current_dir(home)
        .kill_on_drop(true);
    command
}

#[tokio::test]
async fn cli_validates_before_opening_a_library() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path();
    let output = cli(home)
        .args(["--root=Test library", "-h"])
        .output()
        .await?;
    assert!(output.status.success());
    assert!(String::from_utf8(output.stdout)?.contains("Test library"));
    for args in [
        vec!["frame"],
        vec!["serve", "--port", "65536"],
        vec!["mcp", "--surface", "!"],
        vec!["unknown"],
    ] {
        assert!(!cli(home).args(args).output().await?.status.success());
    }
    assert!(!home.join("Storybench").exists());
    assert!(!home.join("Test library").exists());
    Ok(())
}

#[tokio::test]
async fn desktop_lifecycle_upload_and_delivery() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path().canonicalize()?;
    let root = home.join("Library 🎞");
    let mut child = cli(&home)
        .args([
            "serve",
            "--port",
            "0",
            "--shutdown-on-stdin-close",
            "--root",
        ])
        .arg(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let first = timeout(Duration::from_secs(20), output.next_line())
        .await??
        .context("no startup URL")?;
    let url = first
        .strip_prefix("Storybench • ")
        .context("unexpected startup message")?;
    let port = url
        .strip_prefix("http://127.0.0.1:")
        .context("wrong interface")?;
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()?;
    let api = |path: &str| format!("{url}/api/{path}");
    let post = |path: &str| {
        client
            .post(api(path))
            .header("Origin", url)
            .header("X-Storybench", "1")
    };

    let response = client
        .get(api("identity"))
        .send()
        .await?
        .error_for_status()?;
    assert_eq!(response.headers()["x-content-type-options"], "nosniff");
    assert_eq!(response.headers()["cache-control"], "no-store");
    let policy = response.headers()["content-security-policy"].to_str()?;
    let frames: Vec<_> = policy
        .split("frame-src ")
        .nth(1)
        .context("no frame origins")?
        .split_whitespace()
        .collect();
    assert_eq!(frames.len(), 2);
    assert_ne!(frames[0], frames[1]);
    for origin in frames {
        assert_ne!(origin, url);
    }
    assert_eq!(
        response.json::<Value>().await?,
        json!({"app":"storybench-next","root":root})
    );
    for (library, ok) in [(&root, true), (&home, false)] {
        let probe = cli(&home)
            .args(["probe", "--port", port, "--root"])
            .arg(library)
            .output()
            .await?;
        assert_eq!(probe.status.success(), ok);
        if ok {
            assert_eq!(String::from_utf8(probe.stdout)?.trim(), "open");
        }
    }
    for path in [
        "/",
        "/templates.js",
        "/arc-choice.js",
        "/lucide.js",
        "/inter.woff2",
        "/manrope.woff2",
    ] {
        let response = client
            .get(format!("{url}{path}"))
            .send()
            .await?
            .error_for_status()?;
        assert!(!response.bytes().await?.is_empty(), "{path}");
    }
    for request in [
        client.get(api("state")).header("Host", "wrong.invalid"),
        client
            .get(api("state"))
            .header("Sec-Fetch-Site", "cross-site"),
        client.post(api("create")).header("Origin", url),
        client.post(api("updates")).header("X-Storybench", "1"),
        post("worker"),
    ] {
        let response = request.send().await?;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(response.json::<Value>().await?["error"].is_string());
    }
    assert_eq!(client.delete(api("state")).send().await?.status(), 405);
    assert_eq!(post("create").body("{").send().await?.status(), 400);
    assert_eq!(
        post("create")
            .body(vec![b' '; 4 * 1024 * 1024 + 1])
            .send()
            .await?
            .status(),
        413
    );

    let project = post("create")
        .json(&json!({"name":"Launch","template":"walkthrough"}))
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    let id = project["id"].as_str().context("missing project ID")?;
    let chat = post(&format!("chat/{id}"))
        .json(&json!({"action":"read"}))
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(chat["toolPermissions"], "allow");
    let state = client
        .get(api(&format!("state?project={id}")))
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(state["projects"][0]["id"], id);
    assert!(state["disk"]["total"].as_u64().unwrap() > 0);
    assert_eq!(state["running"], json!([]));
    let forged = post(&format!("import-source/{id}"))
        .json(&json!({"paths":[home],"token":"no-selection"}))
        .send()
        .await?;
    assert_eq!(forged.status(), StatusCode::NOT_FOUND);
    let save = |brief: &str| {
        post(&format!("update/{id}"))
            .json(&json!({"revision":project["revision"],"patch":{"brief":brief}}))
            .send()
    };
    let (a, b) = tokio::try_join!(save("East"), save("West"))?;
    let mut statuses = [a.status().as_u16(), b.status().as_u16()];
    statuses.sort();
    assert_eq!(statuses, [200, 409]);

    let chunks =
        futures_util::stream::iter((0..6).map(|i| Ok::<_, std::io::Error>(vec![i; 1024 * 1024])));
    let file = post(&format!(
        "add/{id}?kind=draft&mode=video&name=Launch%20%231.mp4"
    ))
    .body(reqwest::Body::wrap_stream(chunks))
    .send()
    .await?
    .error_for_status()?
    .json::<Value>()
    .await?;
    let file_id = file["id"].as_str().context("missing file ID")?;
    let media = format!("{url}/media/{id}/{file_id}");
    let head = client.head(&media).send().await?.error_for_status()?;
    assert_eq!(head.headers()["content-length"], "6291456");
    assert!(
        head.headers()["content-security-policy"]
            .to_str()?
            .contains("sandbox")
    );
    let partial = client
        .get(&media)
        .header("Range", "bytes=-3")
        .send()
        .await?;
    assert_eq!(partial.status(), 206);
    assert_eq!(partial.bytes().await?.as_ref(), [5; 3]);
    let zip = client
        .get(api(&format!("zip/{id}?id={file_id}")))
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip))?;
    assert_eq!(archive.len(), 1);
    let entry = archive.by_index(0)?;
    assert_eq!(entry.name()?.as_ref(), file["path"].as_str().unwrap());
    assert_eq!(entry.size(), 6 * 1024 * 1024);

    let form = "--B\r\nContent-Disposition: form-data; name=\"files\"; filename=\"Map #1/index.htm\"\r\nContent-Type: text/html\r\n\r\n<h1>Map</h1>\r\n--B--\r\n";
    let folder = post(&format!("html-folder/{id}"))
        .header("Content-Type", "multipart/form-data; boundary=B")
        .body(form)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(folder["folder"], "Assets/Map #1");
    let changes = client
        .get(api(&format!("changes?project={id}")))
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(changes["projects"][0]["id"], id);
    assert!(changes.get("proposalId").is_none());

    drop(child.stdin.take());
    assert!(
        timeout(Duration::from_secs(10), child.wait())
            .await??
            .success()
    );
    let probe = cli(&home)
        .args(["probe", "--port", port, "--root"])
        .arg(&root)
        .output()
        .await?;
    assert_eq!(String::from_utf8(probe.stdout)?.trim(), "start");
    Ok(())
}
