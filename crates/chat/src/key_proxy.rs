//! One private HTTP listener per OpenCode child. The settings overlay contains
//! only a loopback URL and a per-provider bearer token. Only this process opens
//! the stored key, against the same provider and base URL, on every request.
use crate::vault::{self, Entry, Secret};
use anyhow::{Result, anyhow};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::stream;
use http_body_util::BodyExt;
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Body as _, Bytes, Incoming},
    header::{self, HeaderMap, HeaderName, HeaderValue},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use reqwest::{Body, Client};
use ring::rand::{SecureRandom, SystemRandom};
use sha2::{Digest, Sha256};
use std::{
    convert::Infallible,
    io,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{net::TcpListener, task::JoinSet};
use tokio_util::sync::{CancellationToken, DropGuard};
use zeroize::{Zeroize, Zeroizing};

#[cfg(test)]
mod tests;

pub(crate) struct Overlay {
    pub provider: String,
    pub base_url: String,
    pub token: String,
    pub models: Vec<String>,
}

impl Drop for Overlay {
    fn drop(&mut self) {
        self.token.zeroize();
    }
}

pub(crate) struct Proxy {
    _stop: DropGuard,
    overlays: Vec<Overlay>,
}

impl Proxy {
    pub(crate) fn overlays(&self) -> &[Overlay] {
        &self.overlays
    }
}

struct Route {
    entry: Entry,
    digest: [u8; 32],
}

struct Bridge {
    home: PathBuf,
    authority: String,
    routes: Vec<Route>,
    client: Client,
}

pub(crate) async fn start(home: &Path) -> Result<Option<Proxy>> {
    let path = home.to_owned();
    let Ok(Ok(entries)) = tokio::task::spawn_blocking(move || vault::entries(&path)).await else {
        return Err(anyhow!("Could not read managed OpenCode providers."));
    };
    if entries.is_empty() {
        return Ok(None);
    }

    let unavailable = || anyhow!("Could not start the OpenCode key proxy.");
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .referer(false)
        .build()
        .map_err(|_| unavailable())?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| unavailable())?;
    let authority = listener
        .local_addr()
        .map_err(|_| unavailable())?
        .to_string();
    let mut overlays = Vec::new();
    let mut routes = Vec::new();
    let random = SystemRandom::new();
    for (index, entry) in entries.into_iter().enumerate() {
        let mut bytes = Zeroizing::new([0u8; 32]);
        random.fill(&mut *bytes).map_err(|_| unavailable())?;
        let mut token = String::with_capacity(47);
        token.push_str("sbp_");
        URL_SAFE_NO_PAD.encode_string(bytes.as_slice(), &mut token);
        let digest = Sha256::digest(token.as_bytes()).into();
        overlays.push(Overlay {
            provider: entry.provider.clone(),
            base_url: format!("http://{authority}/{index}"),
            token,
            models: entry.models.clone(),
        });
        routes.push(Route { entry, digest });
    }

    let bridge = Arc::new(Bridge {
        home: home.to_owned(),
        authority,
        routes,
        client,
    });
    let stop = CancellationToken::new();
    tokio::spawn(bridge.listen(listener, stop.clone()));
    Ok(Some(Proxy {
        _stop: stop.drop_guard(),
        overlays,
    }))
}

impl Bridge {
    async fn listen(self: Arc<Self>, listener: TcpListener, stop: CancellationToken) {
        // The JoinSet owns every connection, including pending sends and SSE
        // response bodies. Dropping it aborts them instead of draining streams.
        let mut connections = JoinSet::new();
        loop {
            let socket = tokio::select! {
                biased;
                _ = stop.cancelled() => return,
                Some(_) = connections.join_next(), if !connections.is_empty() => continue,
                accepted = listener.accept() => match accepted {
                    Ok((socket, _)) => socket,
                    Err(e) if matches!(e.kind(), io::ErrorKind::ConnectionAborted
                        | io::ErrorKind::ConnectionReset | io::ErrorKind::Interrupted) => continue,
                    Err(_) => return,
                },
            };
            let bridge = self.clone();
            let stop = stop.clone();
            connections.spawn(async move {
                let service = service_fn(move |request| {
                    let bridge = bridge.clone();
                    async move { Ok::<_, Infallible>(bridge.handle(request).await) }
                });
                tokio::select! {
                    biased;
                    _ = stop.cancelled() => (),
                    _ = http1::Builder::new().serve_connection(TokioIo::new(socket), service) => (),
                }
            });
        }
    }

    async fn handle(&self, request: Request<Incoming>) -> Response<Body> {
        let (parts, body) = request.into_parts();
        let headers = &parts.headers;
        if single(headers, header::HOST) != Some(&self.authority)
            || parts.uri.authority().is_some()
            || parts.uri.query().is_some()
            || headers.contains_key(header::ORIGIN)
            || headers.contains_key(header::UPGRADE)
        {
            return failure(StatusCode::FORBIDDEN);
        }

        let Some((route, suffix)) = self.route(&parts.method, parts.uri.path()) else {
            return failure(StatusCode::NOT_FOUND);
        };
        let Some(token) = single(headers, header::AUTHORIZATION)
            .and_then(|value| value.strip_prefix("Bearer "))
            .filter(|value| Sha256::digest(value.as_bytes()).as_slice() == route.digest)
        else {
            return failure(StatusCode::UNAUTHORIZED);
        };

        let home = self.home.clone();
        let entry = route.entry.clone();
        let Ok(Ok(key)) = tokio::task::spawn_blocking(move || vault::resolve(&home, &entry)).await
        else {
            return failure(StatusCode::FAILED_DEPENDENCY);
        };
        let mut auth =
            match HeaderValue::from_str(&Zeroizing::new(format!("Bearer {}", key.expose()))) {
                Ok(value) if !key.expose().is_empty() => value,
                _ => return failure(StatusCode::FAILED_DEPENDENCY),
            };
        auth.set_sensitive(true);

        // Only append a literal SDK path. Never join a client URI onto the
        // saved URL, or copy local credentials, cookies, trailers or Host.
        let url = format!("{}/{suffix}", route.entry.base_url.trim_end_matches('/'));
        let mut send = self
            .client
            .request(parts.method, url)
            .header(header::AUTHORIZATION, auth)
            .header(header::ACCEPT_ENCODING, "identity");
        for name in [
            header::ACCEPT,
            header::CONTENT_TYPE,
            header::CONTENT_ENCODING,
        ] {
            if let Some(value) = single(headers, name.clone()).filter(|v| !v.contains(token)) {
                send = send.header(name, value);
            }
        }
        if let Some(length) = body.size_hint().exact() {
            send = send.header(header::CONTENT_LENGTH, length);
        }
        let Ok(upstream) = send
            .body(Body::wrap_stream(body.into_data_stream()))
            .send()
            .await
        else {
            return failure(StatusCode::BAD_GATEWAY);
        };
        response(upstream, key, token)
    }

    fn route(&self, method: &Method, path: &str) -> Option<(&Route, &'static str)> {
        let (index, path) = path.strip_prefix('/')?.split_once('/')?;
        let suffix = match (method, path) {
            (&Method::GET, "models") => "models",
            (&Method::POST, "chat/completions") => "chat/completions",
            (&Method::POST, "responses") => "responses",
            _ => return None,
        };
        let id = index.parse::<usize>().ok()?;
        if index != id.to_string() {
            return None;
        }
        Some((self.routes.get(id)?, suffix))
    }
}

fn single(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(first)
}

fn failure(status: StatusCode) -> Response<Body> {
    let mut response = Response::new(Body::from(
        r#"{"error":{"message":"OpenCode provider request failed."}}"#,
    ));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn response(upstream: reqwest::Response, key: Secret, token: &str) -> Response<Body> {
    let status = upstream.status();
    // Never return provider diagnostics, reason phrases, redirects or cookies.
    let mut reply = if status.is_success() {
        Response::new(Body::default())
    } else if status.is_client_error() || status.is_server_error() {
        failure(status)
    } else {
        return failure(StatusCode::BAD_GATEWAY);
    };
    let safe = |name| {
        single(upstream.headers(), name)
            .filter(|v| !v.contains(key.expose()) && !v.contains(token))
            .and_then(|v| HeaderValue::from_str(v).ok())
    };
    if let Some(value) = safe(header::RETRY_AFTER) {
        reply.headers_mut().insert(header::RETRY_AFTER, value);
    }
    if status.is_success() {
        if upstream.headers().contains_key(header::CONTENT_ENCODING)
            && single(upstream.headers(), header::CONTENT_ENCODING) != Some("identity")
        {
            return failure(StatusCode::BAD_GATEWAY);
        }
        *reply.status_mut() = status;
        if let Some(value) = safe(header::CONTENT_TYPE) {
            reply.headers_mut().insert(header::CONTENT_TYPE, value);
        }
        *reply.body_mut() = relay(upstream, key, token);
    }
    reply
}

// A provider can reflect authorization even inside a 200 model catalog or
// SSE error event. Withhold only an unfinished credential prefix across reads,
// so complete events reach OpenCode immediately. Fail closed on reflection.
fn relay(upstream: reqwest::Response, key: Secret, token: &str) -> Body {
    let token = Zeroizing::new(token.to_owned());
    let state = Some((upstream, key, token, Bytes::new()));
    Body::wrap_stream(stream::try_unfold(state, |state| async move {
        let Some((mut upstream, key, token, mut pending)) = state else {
            return Ok::<_, io::Error>(None);
        };
        let interrupted = || io::Error::other("Provider stream interrupted.");
        loop {
            let Some(chunk) = upstream.chunk().await.map_err(|_| interrupted())? else {
                return Ok((!pending.is_empty()).then_some((pending, None)));
            };
            pending = if pending.is_empty() {
                chunk
            } else {
                Bytes::from([pending.as_ref(), chunk.as_ref()].concat())
            };
            let safe = safe_prefix(&pending, &[key.expose().as_bytes(), token.as_bytes()])
                .ok_or_else(interrupted)?;
            if safe > 0 {
                let bytes = pending.split_to(safe);
                return Ok(Some((bytes, Some((upstream, key, token, pending)))));
            }
        }
    }))
}

fn safe_prefix(data: &[u8], secrets: &[&[u8]]) -> Option<usize> {
    let mut safe = data.len();
    for secret in secrets {
        for (index, &byte) in data.iter().enumerate() {
            if byte == secret[0] {
                let rest = &data[index..];
                if rest.starts_with(secret) {
                    return None;
                }
                if secret.starts_with(rest) {
                    safe = safe.min(index);
                    break;
                }
            }
        }
    }
    Some(safe)
}
