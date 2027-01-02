use std::{io::ErrorKind, path::Path, time::Duration};

use anyhow::{Result, bail, ensure};
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::{net::TcpStream, time::timeout};

/// Only a refused TCP connection means the port is free. Probe the identity on
/// that very connection without sending a library path or following redirects.
pub async fn probe(root: &Path, port: u16) -> Result<&'static str> {
    match timeout(Duration::from_millis(2500), identify(root, port)).await {
        Ok(Ok(result)) => Ok(result),
        _ => bail!(
            "Port {port} is busy. Quit the other service or Storybench library and try again."
        ),
    }
}

async fn identify(root: &Path, port: u16) -> Result<&'static str> {
    let stream = match TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await {
        Ok(stream) => stream,
        Err(e) if e.kind() == ErrorKind::ConnectionRefused => return Ok("start"),
        Err(e) => return Err(e.into()),
    };
    let (mut client, connection) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    let request = Request::get("/api/identity")
        .header("Host", format!("127.0.0.1:{port}"))
        .body(Body::empty())?;
    // Drive the connection only until the response is read or the probe times out.
    let response = async move {
        let response = client.send_request(request).await?;
        ensure!(response.status() == StatusCode::OK);
        let mut bytes = Vec::new();
        let mut body = response.into_body();
        while let Some(frame) = body.frame().await {
            if let Some(data) = frame?.data_ref() {
                ensure!(bytes.len() + data.len() <= 8192 * 3);
                bytes.extend_from_slice(data);
            }
        }
        let text = std::str::from_utf8(&bytes)?;
        ensure!(text.encode_utf16().count() <= 8192);
        let identity: Value = serde_json::from_str(text)?;
        ensure!(identity["app"] == "storybench-next");
        let target = identity["root"].as_str().unwrap_or_default();
        ensure!(
            target == root.to_string_lossy() || target == root.canonicalize()?.to_string_lossy()
        );
        Ok::<_, anyhow::Error>("open")
    };
    tokio::pin!(response);
    tokio::select! {
        result = &mut response => result,
        closed = connection => { closed?; response.await }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    async fn with_identity(status: &str, body: &str) -> Result<&'static str> {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nLocation: /api/identity\r\n\r\n{body}",
            body.len()
        );
        let task = tokio::spawn(async move {
            let (mut client, _) = socket.accept().await.unwrap();
            let mut request = vec![];
            while !request.ends_with(b"\r\n\r\n") {
                request.push(client.read_u8().await.unwrap());
            }
            let request = String::from_utf8(request).unwrap();
            assert!(request.starts_with("GET /api/identity HTTP/1.1"));
            assert!(!request.contains("private"));
            client.write_all(reply.as_bytes()).await.unwrap();
        });
        let result = probe(Path::new("/private"), port).await;
        task.await.unwrap();
        result
    }

    #[tokio::test]
    async fn only_reuse_the_same_library() {
        let body = r#"{"app":"storybench-next","root":"/private"}"#;
        assert_eq!(with_identity("200 OK", body).await.unwrap(), "open");
        for (code, body) in [
            ("302 Found", body.to_owned()),
            ("200 OK", body.replace("private", "other")),
            ("200 OK", body.replace("next", "other")),
            ("200 OK", format!("{body}{}", " ".repeat(8192))),
            ("200 OK", "{".into()),
        ] {
            assert!(
                with_identity(code, &body)
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("is busy")
            );
        }
    }

    #[tokio::test]
    async fn refused_means_start() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        assert_eq!(probe(Path::new("unused"), port).await.unwrap(), "start");
    }
}
