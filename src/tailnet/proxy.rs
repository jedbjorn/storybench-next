//! Translate only the desktop's own loopback references. In particular never
//! search/replace URLs in uploaded HTML, a project manifest or a media body.
use anyhow::Result;
use axum::{
    body::{Body, to_bytes},
    http::{HeaderMap, Method, Request, StatusCode, header},
    response::{IntoResponse, Response},
};
use hyper::{body::Incoming, client::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use std::{convert::Infallible, sync::Arc};
use tokio::{io::AsyncWriteExt, net::TcpStream, sync::Mutex};

use super::{DECK, Destination, HTML, LOCAL, Ports, UI, origin};

struct Proxy {
    client: Ports,
    server: Ports,
    index: usize,
    upstream: Mutex<http1::SendRequest<Incoming>>,
}

pub(super) async fn serve(
    stream: TcpStream,
    destination: Destination,
    client: Ports,
    index: usize,
) -> Result<()> {
    stream.set_nodelay(true)?;
    let (mut remote, server) = destination.connect(index).await?;
    if index == UI {
        remote.write_u16(client[UI]).await?;
    }
    let (sender, connection) = http1::handshake(TokioIo::new(remote)).await?;
    let proxy = Arc::new(Proxy {
        client,
        server,
        index,
        upstream: Mutex::new(sender),
    });
    let service = service_fn(move |request| {
        let proxy = proxy.clone();
        async move {
            let response = proxy.forward(request).await.unwrap_or_else(|_| {
                (
                    StatusCode::BAD_GATEWAY,
                    axum::Json(serde_json::json!({"error":"Storybench server unavailable."})),
                )
                    .into_response()
            });
            Ok::<_, Infallible>(response)
        }
    });
    let browser = hyper::server::conn::http1::Builder::new()
        .max_buf_size(65536)
        .serve_connection(TokioIo::new(stream), service);
    tokio::pin!(browser);
    tokio::select! {
        result = &mut browser => result?,
        _ = connection => {
            browser.as_mut().graceful_shutdown();
            browser.await?;
        }
    }
    Ok(())
}

impl Proxy {
    // Match the desktop's single Host/Origin checks *before* translation.
    // Leaving an arbitrary Origin unchanged could make a different browser
    // port accidentally match the server's own UI port.
    fn translate(&self, headers: &mut HeaderMap, callback: bool) -> bool {
        let mut hosts = headers.get_all(header::HOST).iter();
        let host = format!("{LOCAL}:{}", self.client[self.index]);
        if !hosts.next().is_some_and(|h| h == host.as_str()) || hosts.next().is_some() {
            return false;
        }
        if self.index == UI && !callback {
            let mut origins = headers.get_all(header::ORIGIN).iter();
            if let Some(value) = origins.next() {
                if origins.next().is_some() {
                    return false;
                }
                if !value.is_empty() {
                    if value != origin(self.client[UI]).as_str() {
                        return false;
                    }
                    headers.insert(header::ORIGIN, origin(self.server[UI]).parse().unwrap());
                }
            }
        }
        headers.insert(
            header::HOST,
            format!("{LOCAL}:{}", self.server[self.index])
                .parse()
                .unwrap(),
        );
        true
    }

    async fn forward(&self, mut req: Request<Incoming>) -> Result<Response> {
        let get = req.method() == Method::GET;
        let path = req.uri().path();
        let callback = get && path == "/oauth/callback";
        let preview = get
            && self.index == UI
            && (path.starts_with("/api/deck/") || path.starts_with("/api/html/"));
        let bridge = get && self.index == DECK && path.ends_with("/storybench-bridge.js");
        if !self.translate(req.headers_mut(), callback) {
            return Ok((
                StatusCode::FORBIDDEN,
                axum::Json(serde_json::json!({"error":"Local use only"})),
            )
                .into_response());
        }
        let response = self.upstream.lock().await.send_request(req).await?;
        let (mut parts, body) = response.into_parts();
        for key in [header::CONTENT_SECURITY_POLICY, header::LOCATION] {
            if let Some(value) = parts.headers.get_mut(key) {
                *value = rewrite(value.to_str()?, self.server, self.client).parse()?;
            }
        }
        let body = if (bridge || preview) && parts.status == StatusCode::OK {
            // The preview API returns just {"url":...}. The other generated
            // body is the bundled deck bridge with its parent postMessage origin.
            let bytes = to_bytes(Body::new(body), usize::MAX).await?;
            let text = rewrite(std::str::from_utf8(&bytes)?, self.server, self.client);
            parts.headers.remove(header::TRANSFER_ENCODING);
            parts
                .headers
                .insert(header::CONTENT_LENGTH, text.len().into());
            Body::from(text)
        } else {
            Body::new(body)
        };
        Ok(Response::from_parts(parts, body))
    }
}

// One pass, even if a client port coincides with another server origin.
// Preserve session paths, escapes and the rest of each CSP verbatim.
fn rewrite(mut text: &str, server: Ports, client: Ports) -> String {
    const PREFIX: &str = "http://127.0.0.1:";
    let mut out = String::with_capacity(text.len());
    while let Some((before, rest)) = text.split_once(PREFIX) {
        out.push_str(before);
        out.push_str(PREFIX);
        let end = rest.bytes().take_while(u8::is_ascii_digit).count();
        let (port, after) = rest.split_at(end);
        if let Ok(value) = port.parse::<u16>()
            && let Some(index) = [UI, DECK, HTML]
                .into_iter()
                .find(|&index| server[index] == value)
        {
            out.push_str(&client[index].to_string());
        } else {
            out.push_str(port);
        }
        text = after;
    }
    out.push_str(text);
    out
}
