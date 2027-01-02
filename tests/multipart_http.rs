//! Use a disposable desktop home, as in server_http. Windows uses known folders.
#![cfg(unix)]

use std::{process::Stdio, time::Duration};

use anyhow::{Context, Result};
use axum::{body::Body, http::Request};
use futures_util::{StreamExt, stream};
use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpStream,
    process::Command,
    sync::oneshot,
    time::{sleep, timeout},
};

const FORM: &str = "multipart/form-data; boundary=z";
const FILE: &str = "--z\r\nContent-Disposition: form-data; name=\"files\"; filename=\"Map #1/index.htm\"\r\n\r\n<h1>Tour</h1>\r\n--z--\r\n";

async fn upload(
    url: &str,
    path: &str,
    origin: &str,
    kind: &str,
    body: &'static str,
    chunked: bool,
    status: u16,
) -> Result<Value> {
    let host = url.strip_prefix("http://").context("missing host")?;
    let socket = TcpStream::connect(host).await?;
    let (mut client, connection) =
        hyper::client::conn::http1::handshake(TokioIo::new(socket)).await?;
    let connection = tokio::spawn(connection);

    // Wait for the rejection before sending data so the handler has already
    // returned when the client writes, even on a busy machine.
    let (start, ready) = oneshot::channel();
    let chunks = stream::once(async move {
        if status != 200 {
            let _ = ready.await;
        }
        stream::iter(body.as_bytes().chunks(8))
    })
    .flatten()
    .then(|part| async move {
        sleep(Duration::from_millis(2)).await;
        Ok::<_, std::io::Error>(part)
    });
    let mut request = Request::post(format!("/api/{path}"))
        .header("Host", host)
        .header("Origin", origin)
        .header("X-Storybench", "1")
        .header("Content-Type", kind);
    if !chunked {
        request = request.header("Content-Length", body.len());
    }
    let response = client
        .send_request(request.body(Body::from_stream(chunks))?)
        .await?;
    assert_eq!(response.status(), status);
    if status != 200 {
        start.send(()).expect("connection closed before upload");
    }
    let result = response.into_body().collect().await?.to_bytes();

    // No reconnection or retry. Hyper can send the next request only once
    // the previous form has finished streaming on this same connection.
    client.ready().await?;
    let next = Request::get("/api/identity")
        .header("Host", host)
        .header("Connection", "close")
        .body(Body::empty())?;
    let response = client.send_request(next).await?;
    assert_eq!(response.status(), 200);
    let identity = response.into_body().collect().await?.to_bytes();
    assert_eq!(
        serde_json::from_slice::<Value>(&identity)?["app"],
        "storybench-next"
    );
    connection.await??;
    Ok(serde_json::from_slice(&result)?)
}

#[tokio::test]
async fn delayed_form_writes_survive_early_errors_and_keep_alive() -> Result<()> {
    let home = tempfile::tempdir()?;
    let mut server = Command::new(env!("CARGO_BIN_EXE_storybench"))
        .env_clear()
        .env("HOME", home.path())
        .env("TMPDIR", home.path())
        .env("PATH", home.path().join("empty-bin"))
        .current_dir(home.path())
        .args([
            "serve",
            "--port",
            "0",
            "--shutdown-on-stdin-close",
            "--root",
            "Library",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut output = BufReader::new(server.stdout.take().unwrap()).lines();
    let first = timeout(Duration::from_secs(20), output.next_line())
        .await??
        .context("no startup URL")?;
    let url = first
        .strip_prefix("Storybench • ")
        .context("unexpected startup message")?;
    timeout(Duration::from_secs(10), async {
        let project = reqwest::Client::builder()
            .no_proxy()
            .build()?
            .post(format!("{url}/api/create"))
            .header("Origin", url)
            .header("X-Storybench", "1")
            .json(&json!({"name":"Tour","template":"walkthrough"}))
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        let path = format!(
            "html-folder/{}",
            project["id"].as_str().context("missing id")?
        );
        assert_eq!(
            upload(url, &path, "null", FORM, FILE, false, 403).await?,
            json!({"error":"Local use only"})
        );
        assert_eq!(
            upload(url, &path, "", FORM, FILE, false, 403).await?,
            json!({"error":"Open the local Storybench window."})
        );
        assert_eq!(
            upload(url, &path, url, "text/plain", "index.html", false, 400).await?,
            json!({"error":"Choose an HTML folder."})
        );
        assert_eq!(
            upload(url, &path, url, FORM, FILE, true, 413).await?,
            json!({"error":"For large folders, copy the folder into Assets on disk and choose Refresh."})
        );
        assert_eq!(
            upload(url, "style-profile", url, FORM, FILE, true, 413).await?,
            json!({"error":"Save fewer screenshots at once."})
        );
        let result = upload(url, &path, url, FORM, FILE, false, 200).await?;
        assert_eq!(result["folder"], "Assets/Map #1");
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    drop(server.stdin.take());
    assert!(
        timeout(Duration::from_secs(5), server.wait())
            .await??
            .success()
    );
    Ok(())
}
