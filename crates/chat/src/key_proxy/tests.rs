use super::*;
use serde_json::json;
use std::time::Duration;
use tokio::{net::TcpStream, time::timeout};

const KEY: &str = "dummy-upstream-credential";
const WAIT: Duration = Duration::from_secs(5);

fn client() -> Client {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(WAIT)
        .build()
        .unwrap()
}

fn save(home: &Path, provider: &str, target: &TcpListener, key: &str) {
    vault::action(
        home,
        json!({
            "provider":provider,
            "baseUrl":format!("http://{}/tenant/v1/", target.local_addr().unwrap()),
            "key":key, "models":["demo"]
        }),
    )
    .unwrap();
}

async fn listener() -> TcpListener {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap()
}

#[tokio::test]
async fn empty_home_is_untouched() {
    let home = tempfile::tempdir().unwrap();
    assert!(start(home.path()).await.unwrap().is_none());
    assert_eq!(home.path().read_dir().unwrap().count(), 0);
}

#[tokio::test]
async fn scoped_by_launch_provider_and_route() {
    let home = tempfile::tempdir().unwrap();
    let target = listener().await;
    save(home.path(), "ollama-cloud", &target, KEY);
    save(home.path(), "other", &target, "other-dummy-key");
    let proxy = start(home.path()).await.unwrap().unwrap();
    let second = start(home.path()).await.unwrap().unwrap();
    let [first, other] = proxy.overlays() else {
        panic!("Expected two providers")
    };
    assert_eq!(first.provider, "ollama-cloud");
    assert_eq!(other.provider, "other");
    assert_eq!(first.models, ["demo"]);
    assert!(first.base_url.starts_with("http://127.0.0.1:"));
    assert!(!first.base_url.contains(&first.token));
    assert!(first.token != KEY && first.token.len() == 47);
    let client = client();
    let url = format!("{}/models", first.base_url);
    for token in [&other.token, &second.overlays()[0].token] {
        assert!(first.token != *token);
        let reply = client.get(&url).bearer_auth(token).send().await.unwrap();
        assert_eq!(reply.status(), StatusCode::UNAUTHORIZED);
        let body = reply.text().await.unwrap();
        assert!(!body.contains(token) && !body.contains(KEY));
    }
    let get = || client.get(&url).bearer_auth(&first.token);
    for attempt in [
        client.get(&url),
        get().header(header::AUTHORIZATION, "Bearer extra"),
        get().header(header::HOST, "other.invalid"),
        get().header(header::ORIGIN, "http://other.invalid"),
        get().query(&[("target", "other")]),
        client.post(&url).bearer_auth(&first.token),
        client
            .get(format!("{}/models%2fother", first.base_url))
            .bearer_auth(&first.token),
    ] {
        assert!(attempt.send().await.unwrap().status().is_client_error());
    }
    assert!(
        timeout(Duration::from_millis(50), target.accept())
            .await
            .is_err()
    );
}

#[test]
fn holds_only_a_partial_credential_between_chunks() {
    let secrets: &[&[u8]] = &[b"dummy-key", b"stand-in"];
    let event = b"data: []\n\n";
    assert_eq!(safe_prefix(event, secrets), Some(event.len()));
    for secret in secrets {
        for split in 1..secret.len() {
            let first = [event.as_slice(), &secret[..split]].concat();
            assert_eq!(safe_prefix(&first, secrets), Some(event.len()));
            let second = [&first[event.len()..], &secret[split..]].concat();
            assert_eq!(safe_prefix(&second, secrets), None);
        }
    }
}

// Serve exactly one synthetic HTTP exchange. Returning only after the
// connection ends also lets tests observe upstream cancellation.
async fn serve(target: &TcpListener, reply: Response<Body>, check: impl FnOnce(Request<Bytes>)) {
    let (socket, _) = target.accept().await.unwrap();
    let exchange = parking_lot::Mutex::new(Some((reply, check)));
    let service = service_fn(|request: Request<Incoming>| {
        let (reply, check) = exchange.lock().take().unwrap();
        async move {
            let (parts, body) = request.into_parts();
            check(Request::from_parts(
                parts,
                body.collect().await.unwrap().to_bytes(),
            ));
            Ok::<_, Infallible>(reply)
        }
    });
    let _ = http1::Builder::new()
        .keep_alive(false)
        .serve_connection(TokioIo::new(socket), service)
        .await;
    assert!(exchange.lock().is_none());
}

#[tokio::test]
async fn forwards_exact_bytes_and_resolves_current_binding() {
    let home = tempfile::tempdir().unwrap();
    let target = listener().await;
    save(home.path(), "custom", &target, KEY);
    let proxy = start(home.path()).await.unwrap().unwrap();
    let overlay = &proxy.overlays()[0];
    let client = client();
    let base = &overlay.base_url;
    let token = &overlay.token;
    let raw = " { \"model\" : \"demo\", \"stream\": true }\n";
    let upstream = serve(&target, Response::new(Body::from("ok")), |request| {
        assert_eq!(request.uri(), "/tenant/v1/chat/completions");
        assert_eq!(request.method(), Method::POST);
        assert!(request.body().as_ref() == raw.as_bytes());
        let headers = request.headers();
        assert!(headers[header::AUTHORIZATION] == format!("Bearer {KEY}"));
        assert_eq!(headers[header::ACCEPT], "text/event-stream");
        assert_eq!(headers[header::CONTENT_TYPE], "application/json");
        assert_eq!(headers[header::CONTENT_LENGTH], raw.len().to_string());
        assert!(!headers.contains_key("x-api-key"));
        assert!(!headers.contains_key(header::COOKIE));
        assert!(
            headers
                .values()
                .all(|v| !v.to_str().unwrap().contains(token))
        );
    });
    let send = client
        .post(format!("{base}/chat/completions"))
        .bearer_auth(token)
        .header(header::ACCEPT, "text/event-stream")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::COOKIE, "ignored")
        .header("x-api-key", "ignored")
        .body(raw)
        .send();
    let ((), reply) = timeout(WAIT, async { tokio::join!(upstream, send) })
        .await
        .unwrap();
    assert_eq!(reply.unwrap().text().await.unwrap(), "ok");

    save(home.path(), "custom", &target, "rotated-dummy-key");
    let models = || {
        client
            .get(format!("{base}/models"))
            .bearer_auth(token)
            .send()
    };
    let catalog = r#"{"data":[{"id":"demo"}]}"#;
    let upstream = serve(&target, Response::new(Body::from(catalog)), |request| {
        assert_eq!(request.uri(), "/tenant/v1/models");
        assert_eq!(request.method(), Method::GET);
        assert!(request.headers()[header::AUTHORIZATION] == "Bearer rotated-dummy-key");
        assert!(request.body().is_empty());
    });
    let ((), reply) = timeout(WAIT, async { tokio::join!(upstream, models()) })
        .await
        .unwrap();
    assert_eq!(reply.unwrap().text().await.unwrap(), catalog);

    let new_target = listener().await;
    save(home.path(), "custom", &new_target, "replacement-dummy-key");
    assert_eq!(
        models().await.unwrap().status(),
        StatusCode::FAILED_DEPENDENCY
    );
    vault::action(home.path(), json!({"provider":"custom","remove":true})).unwrap();
    assert_eq!(
        models().await.unwrap().status(),
        StatusCode::FAILED_DEPENDENCY
    );
}

#[tokio::test]
async fn no_redirects_or_provider_diagnostics() {
    let home = tempfile::tempdir().unwrap();
    let target = listener().await;
    let redirect = listener().await;
    save(home.path(), "custom", &target, KEY);
    let proxy = start(home.path()).await.unwrap().unwrap();
    let overlay = &proxy.overlays()[0];
    let client = client();
    for (status, expected) in [(307, 502), (401, 401), (429, 429), (503, 503), (201, 201)] {
        let reflected = format!("{KEY}-{}", overlay.token);
        let reply = Response::builder()
            .status(status)
            .header(
                header::LOCATION,
                format!("http://{}/", redirect.local_addr().unwrap()),
            )
            .header(header::SET_COOKIE, &reflected)
            .header(header::CONTENT_TYPE, format!("application/json; key={KEY}"))
            .header(
                header::RETRY_AFTER,
                if status == 429 { "12" } else { &overlay.token },
            )
            .body(Body::from(if status == 201 {
                "ok".to_owned()
            } else {
                reflected
            }))
            .unwrap();
        let send = client
            .post(format!("{}/responses", overlay.base_url))
            .bearer_auth(&overlay.token)
            .body("{}")
            .send();
        let upstream = serve(&target, reply, |request| {
            assert_eq!(request.uri(), "/tenant/v1/responses")
        });
        let ((), reply) = timeout(WAIT, async { tokio::join!(upstream, send) })
            .await
            .unwrap();
        let reply = reply.unwrap();
        assert_eq!(reply.status(), expected);
        let headers = reply.headers();
        assert!(!headers.contains_key(header::LOCATION));
        assert!(!headers.contains_key(header::SET_COOKIE));
        assert_eq!(
            single(headers, header::RETRY_AFTER),
            (status == 429).then_some("12")
        );
        for value in headers.values() {
            let value = value.to_str().unwrap();
            assert!(!value.contains(KEY) && !value.contains(&overlay.token));
        }
        let text = reply.text().await.unwrap();
        assert!(!text.contains(KEY) && !text.contains(&overlay.token));
    }
    assert!(
        timeout(Duration::from_millis(50), redirect.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn live_sse_cancels_on_disconnect_and_on_proxy_drop() {
    use futures_util::StreamExt;
    let home = tempfile::tempdir().unwrap();
    let target = listener().await;
    save(home.path(), "ollama-cloud", &target, KEY);
    for drop_proxy in [false, true] {
        let proxy = start(home.path()).await.unwrap().unwrap();
        let overlay = &proxy.overlays()[0];
        let address = url::Url::parse(&overlay.base_url).unwrap().port().unwrap();
        let send = client()
            .post(format!("{}/chat/completions", overlay.base_url))
            .bearer_auth(&overlay.token)
            .body("{}")
            .send();
        let event = "data: {\"id\":1}\n\n";
        let stream = stream::iter([Ok::<_, io::Error>(event)]).chain(stream::pending());
        let reply = Response::builder()
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(Body::wrap_stream(stream))
            .unwrap();
        let upstream = serve(&target, reply, |_| {});
        let consume = async move {
            let mut reply = send.await.unwrap();
            assert_eq!(reply.headers()[header::CONTENT_TYPE], "text/event-stream");
            assert_eq!(reply.chunk().await.unwrap().unwrap(), event);
            if drop_proxy {
                drop(proxy);
                assert!(reply.chunk().await.is_err());
            } else {
                drop(reply);
                // Keep the proxy alive while waiting for the upstream to close.
                return Some(proxy);
            }
            None
        };
        let ((), active) = timeout(WAIT, async { tokio::join!(upstream, consume) })
            .await
            .unwrap();
        if drop_proxy {
            assert!(
                TcpStream::connect((Ipv4Addr::LOCALHOST, address))
                    .await
                    .is_err()
            );
        } else {
            assert!(active.is_some());
        }
    }
}

#[tokio::test]
async fn streamed_success_never_releases_a_reflected_credential() {
    use futures_util::StreamExt;
    let home = tempfile::tempdir().unwrap();
    let target = listener().await;
    save(home.path(), "custom", &target, KEY);
    let proxy = start(home.path()).await.unwrap().unwrap();
    let overlay = &proxy.overlays()[0];
    for secret in [KEY, &overlay.token] {
        let (resume, next) = tokio::sync::oneshot::channel();
        let event = "data: {}\n\n";
        let first = format!("{event}{}", &secret[..5]);
        let rest = secret[5..].to_string();
        let stream = stream::iter([Ok::<_, io::Error>(first)]).chain(stream::once(async move {
            next.await.unwrap();
            Ok(rest)
        }));
        let reply = Response::builder()
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(Body::wrap_stream(stream))
            .unwrap();
        let upstream = serve(&target, reply, |request| {
            assert!(request.body().as_ref() == b"{\"stream\":true}");
        });
        let consume = async {
            let chunks = stream::iter([Ok::<_, io::Error>("{\"stream\":"), Ok("true}")]);
            let mut response = client()
                .post(format!("{}/chat/completions", overlay.base_url))
                .bearer_auth(&overlay.token)
                .body(Body::wrap_stream(chunks))
                .send()
                .await
                .unwrap();
            assert!(response.chunk().await.unwrap().unwrap() == event);
            resume.send(()).unwrap();
            assert!(response.chunk().await.is_err());
        };
        timeout(WAIT, async { tokio::join!(upstream, consume) })
            .await
            .unwrap();
    }
}
