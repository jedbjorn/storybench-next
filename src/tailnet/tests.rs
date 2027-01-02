use super::*;
use axum::{
    Router,
    body::Body,
    extract::Request,
    http::{StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use tokio::sync::watch;

type Tags = watch::Sender<HashSet<Ipv4Addr>>;

struct Fixture {
    ports: Ports,
    local: Ports,
    destination: Destination,
    http: reqwest::Client,
    clients: Tags,
    servers: Tags,
    _servers: JoinSet<()>,
    _server: Server,
    _browser: JoinSet<Result<()>>,
}

impl Fixture {
    async fn desktop(home: &std::path::Path, store: &storybench_store::Store) -> Result<Self> {
        let socket = TcpListener::bind((LOCAL, 0)).await?;
        let ui = socket.local_addr()?.port();
        let hosts =
            storybench_video::frame::PreviewHosts::start(store.clone(), &origin(ui)).await?;
        let ports = [
            ui,
            local_port(&hosts.deck_origin)?,
            local_port(&hosts.html_origin)?,
        ];
        let router =
            crate::server::tailnet_test_router(store.clone(), home.to_owned(), hosts, origin(ui));
        let mut tasks = JoinSet::new();
        let local = router.clone();
        tasks.spawn(async move { axum::serve(socket, local).await.unwrap() });
        Self::connect(ports, tasks, router).await
    }

    async fn start() -> Result<Self> {
        let sockets = [
            TcpListener::bind((LOCAL, 0)).await?,
            TcpListener::bind((LOCAL, 0)).await?,
            TcpListener::bind((LOCAL, 0)).await?,
        ];
        let ports = sockets.each_ref().map(|s| s.local_addr().unwrap().port());
        let mut tasks = JoinSet::new();
        let routes = |index| Router::new().fallback(move |req| respond(index, ports, req));
        for (index, socket) in sockets.into_iter().enumerate() {
            let router = routes(index);
            tasks.spawn(async move { axum::serve(socket, router).await.unwrap() });
        }
        Self::connect(ports, tasks, routes(UI)).await
    }

    async fn connect(ports: Ports, tasks: JoinSet<()>, router: Router) -> Result<Self> {
        let socket = TcpListener::bind((LOCAL, 0)).await?;
        let destination = Destination {
            source: LOCAL,
            server: SocketAddrV4::new(LOCAL, socket.local_addr()?.port()),
        };
        let (clients, peers) = watch::channel(HashSet::from([LOCAL]));
        let server = Server::start(socket, peers, ports, router);
        let (servers, peers) = watch::channel(HashSet::from([LOCAL]));
        let (local, tunnels) = browser(destination, peers, 0).await?;
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(3))
            .build()?;
        Ok(Self {
            ports,
            local,
            destination,
            http,
            clients,
            servers,
            _servers: tasks,
            _server: server,
            _browser: tunnels,
        })
    }

    fn url(&self, index: usize, path: &str) -> String {
        origin(self.local[index]) + path
    }
}

#[tokio::test]
async fn only_the_local_desktop_can_be_reused_for_an_identical_library_path() -> Result<()> {
    let home = tempfile::tempdir()?;
    let store = storybench_store::Store::new(home.path().join("Library"))?;
    let f = Fixture::desktop(home.path(), &store).await?;
    for (port, name) in [
        (f.ports[UI], "storybench-next"),
        (f.local[UI], "storybench-next-client"),
    ] {
        let identity = f
            .http
            .get(origin(port) + "/api/identity")
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        assert_eq!(identity, json!({"app":name,"root":store.root}));
    }
    assert_eq!(
        crate::server::probe(&store.root, f.ports[UI]).await?,
        "open"
    );
    let conflict = crate::server::probe(&store.root, f.local[UI])
        .await
        .unwrap_err();
    assert!(conflict.to_string().contains("is busy"));
    store.close();
    Ok(())
}

#[tokio::test]
async fn canva_uses_each_browser_origin_and_accepts_the_first_callback_state() -> Result<()> {
    let home = tempfile::tempdir()?;
    let store = storybench_store::Store::new(home.path().join("Library"))?;
    let f = Fixture::desktop(home.path(), &store).await?;
    assert_ne!(f.local[UI], f.ports[UI]);
    for ui in [origin(f.local[UI]), origin(f.ports[UI])] {
        let post = || {
            f.http
                .post(format!("{ui}/api/canva"))
                .header("x-storybench", "1")
                .header("x-forwarded-host", "127.0.0.1:1234")
                .header(header::ORIGIN, &ui)
        };
        let status = post()
            .json(&json!({"action":"status"}))
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        let redirect = format!("{ui}/oauth/callback");
        assert_eq!(status["redirectUrl"], redirect);

        // Developer credentials build the real authorization URL without
        // contacting a provider. Simulate a denial to keep the callback offline.
        let setup = post()
            .json(&json!({
                "action":"connect",
                "credentials":{"client_id":"fixture","client_secret":"fixture"}
            }))
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        let auth = url::Url::parse(setup["authorizationUrl"].as_str().context("missing URL")?)?;
        let query: std::collections::HashMap<_, _> = auth.query_pairs().into_owned().collect();
        assert_eq!(query["redirect_uri"], redirect);
        let callback = || {
            f.http
                .get(&redirect)
                .header("sec-fetch-site", "cross-site")
                .query(&[
                    ("state", query["state"].as_str()),
                    ("state", "wrong"),
                    ("error", ""),
                ])
        };
        let response = callback().send().await?.error_for_status()?;
        assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        assert!(response.text().await?.contains("/#agents/setup"));
        assert_eq!(callback().send().await?.status(), StatusCode::FORBIDDEN);
    }
    store.close();
    Ok(())
}

async fn respond(index: usize, ports: Ports, req: Request) -> Response {
    let [ui, deck, html] = ports.map(origin);
    let response = Response::builder();
    if req.headers()[header::HOST] != format!("{LOCAL}:{}", ports[index]) {
        return response.status(403).body(Body::empty()).unwrap();
    }
    let response = response.header(header::CACHE_CONTROL, "no-store");
    let path = req.uri().path();
    let response = if index == UI {
        response.header(
            header::CONTENT_SECURITY_POLICY,
            format!("frame-src {deck} {html}"),
        )
    } else {
        response
    };
    match (index, path) {
        (UI, "/api/deck/p/f") => response.body(Body::from(
            json!({"url":format!("{deck}/s/index.html")}).to_string(),
        )),
        (UI, "/api/html/p/f") if req.uri().query() == Some("open") => response
            .status(302)
            .header(header::LOCATION, format!("{html}/s/a%20b.html"))
            .body(Body::empty()),
        (UI, "/api/html/p/f") => response.body(Body::from(
            json!({"url":format!("{html}/s/a%20b.html")}).to_string(),
        )),
        (DECK, "/s/index.html") => response
            .header(
                header::CONTENT_SECURITY_POLICY,
                format!("frame-ancestors {ui}"),
            )
            .body(Body::from("deck")),
        (DECK, "/s/storybench-bridge.js") => {
            response.body(Body::from(format!("const origin = \"{ui}\"")))
        }
        (HTML, "/s/a%20b.html") => response
            .header(
                header::CONTENT_SECURITY_POLICY,
                format!("sandbox allow-scripts; script-src {html}/s/; frame-ancestors {ui}"),
            )
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "null")
            .body(Body::from(ui)),
        (UI, "/api/worker")
            if !req.headers().contains_key(header::ORIGIN)
                && req.headers()["x-storybench"] == "1" =>
        {
            response.body(req.into_body())
        }
        (UI, "/api/upload")
            if req.headers()[header::ORIGIN] == ui
                && req.headers()["x-storybench"] == "1"
                && req.headers()["sec-fetch-site"] == "same-origin" =>
        {
            response
                .header(
                    header::CONTENT_TYPE,
                    req.headers()[header::CONTENT_TYPE].clone(),
                )
                .header(
                    "x-upload-size",
                    req.headers()[header::CONTENT_LENGTH].clone(),
                )
                .body(req.into_body())
        }
        (UI, "/media/p/f")
            if req
                .headers()
                .get(header::RANGE)
                .is_some_and(|s| s == "bytes=2-5") =>
        {
            response
                .status(206)
                .header(header::CONTENT_RANGE, "bytes 2-5/12")
                .header(header::ACCEPT_RANGES, "bytes")
                .body(Body::from("2345"))
        }
        (UI, "/media/p/f") if req.method() == "HEAD" => response
            .header(header::CONTENT_LENGTH, "12")
            .body(Body::empty()),
        (UI, "/media/p/f") => response
            .status(416)
            .header(header::CONTENT_RANGE, "bytes */12")
            .body(Body::empty()),
        _ => response.status(404).body(Body::empty()),
    }
    .unwrap()
}

#[tokio::test]
async fn separate_origins_keep_csp_redirects_and_deck_messages() -> Result<()> {
    let f = Fixture::start().await?;
    let [ui, deck, html] = f.local.map(origin);
    let response = f.http.get(f.url(UI, "/api/deck/p/f")).send().await?;
    assert_eq!(
        response.headers()[header::CONTENT_SECURITY_POLICY],
        format!("frame-src {deck} {html}")
    );
    let url = response.json::<Value>().await?["url"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(url, format!("{deck}/s/index.html"));
    let page = f.http.get(url).send().await?;
    assert_eq!(
        page.headers()[header::CONTENT_SECURITY_POLICY],
        format!("frame-ancestors {ui}")
    );
    assert_eq!(page.text().await?, "deck");
    let bridge = f
        .http
        .get(f.url(DECK, "/s/storybench-bridge.js"))
        .send()
        .await?
        .text()
        .await?;
    assert_eq!(bridge, format!("const origin = \"{ui}\""));

    let url = f
        .http
        .get(f.url(UI, "/api/html/p/f"))
        .send()
        .await?
        .json::<Value>()
        .await?["url"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(url, format!("{html}/s/a%20b.html"));
    let redirect = f.http.get(f.url(UI, "/api/html/p/f?open")).send().await?;
    assert_eq!(redirect.status(), 302);
    assert_eq!(redirect.headers()[header::LOCATION], url);
    let page = f.http.get(url).send().await?;
    assert_eq!(
        page.headers()[header::CONTENT_SECURITY_POLICY],
        format!("sandbox allow-scripts; script-src {html}/s/; frame-ancestors {ui}")
    );
    assert_eq!(page.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "null");
    // Literal text inside a user's HTML is never changed.
    assert_eq!(page.text().await?, origin(f.ports[UI]));
    assert_eq!(
        f.http
            .get(f.url(HTML, "/s/index.html"))
            .send()
            .await?
            .status(),
        404
    );
    Ok(())
}

#[tokio::test]
async fn preserves_worker_requests_ranges_and_browser_origin_rules() -> Result<()> {
    let f = Fixture::start().await?;
    let url = f.url(UI, "/media/p/f");
    let response = f.http.head(&url).send().await?;
    assert_eq!(response.headers()[header::CONTENT_LENGTH], "12");
    let response = f
        .http
        .get(&url)
        .header(header::RANGE, "bytes=2-5")
        .send()
        .await?;
    assert_eq!(response.status(), 206);
    assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 2-5/12");
    assert_eq!(response.headers()[header::ACCEPT_RANGES], "bytes");
    assert_eq!(response.text().await?, "2345");
    let response = f
        .http
        .get(&url)
        .header(header::RANGE, "bytes=50-")
        .send()
        .await?;
    assert_eq!(response.status(), 416);
    assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes */12");

    for (header, value) in [
        (header::HOST, "wrong.test".into()),
        (header::ORIGIN, origin(f.ports[UI])),
        (header::ORIGIN, origin(f.local[HTML])),
    ] {
        assert_eq!(
            f.http
                .get(&url)
                .header(header, value)
                .send()
                .await?
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    let data = json!({"worker":"fixture","message":origin(f.ports[DECK])});
    let response = f
        .http
        .post(f.url(UI, "/api/worker"))
        .header("x-storybench", "1")
        .json(&data)
        .send()
        .await?;
    assert_eq!(response.json::<Value>().await?, data);
    Ok(())
}

#[tokio::test]
async fn request_and_response_stream_before_eof() -> Result<()> {
    let f = Fixture::start().await?;
    let mut stream = TcpStream::connect((LOCAL, f.local[UI])).await?;
    let first = vec![b'x'; 8192];
    let last = vec![b'y'; 8192];
    let kind = "multipart/form-data; boundary=example";
    let size = first.len() + last.len();
    let headers = format!(
        "POST /api/upload HTTP/1.1\r\nHost: {LOCAL}:{}\r\nOrigin: {}\r\nX-Storybench: 1\r\nSec-Fetch-Site: same-origin\r\nContent-Type: {kind}\r\nContent-Length: {size}\r\n\r\n",
        f.local[UI],
        origin(f.local[UI])
    );
    timeout(Duration::from_secs(3), async {
        stream.write_all(headers.as_bytes()).await?;
        stream.write_all(&first).await?;
        let mut reply = Vec::new();
        while !reply.ends_with(b"\r\n\r\n") {
            reply.push(stream.read_u8().await?);
        }
        let reply = String::from_utf8(reply)?;
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        assert!(reply.contains(&format!("x-upload-size: {size}")));
        assert!(reply.contains(kind));
        let mut echoed = vec![0; first.len()];
        stream.read_exact(&mut echoed).await?;
        assert_eq!(echoed, first);
        stream.write_all(&last).await?;
        stream.read_exact(&mut echoed).await?;
        assert_eq!(echoed, last);
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    Ok(())
}

#[tokio::test]
async fn only_current_tagged_peers_reach_the_three_listeners() -> Result<()> {
    let f = Fixture::start().await?;
    assert!(f.destination.connect(3).await.is_err());
    let (mut stream, ports) = f.destination.connect(UI).await?;
    assert_eq!(ports, f.ports);
    f.clients.send(HashSet::new())?;
    assert!(
        timeout(Duration::from_secs(2), stream.read_u8())
            .await?
            .is_err()
    );
    assert!(f.destination.connect(UI).await.is_err());
    f.clients.send(HashSet::from([LOCAL]))?;
    let url = f.url(UI, "/api/deck/p/f");
    assert_eq!(f.http.get(&url).send().await?.status(), 200);
    f.servers.send(HashSet::new())?;
    assert!(f.http.get(&url).send().await.is_err());
    assert!(local_port("http://0.0.0.0:4716").is_err());
    assert!(local_port("http://192.168.10.2:4716").is_err());
    assert_eq!(local_port(&url[..url.find("/api").unwrap()])?, f.local[UI]);
    Ok(())
}

#[tokio::test]
async fn chunked_body_and_connection_close_reach_the_browser() -> Result<()> {
    let f = Fixture::start().await?;
    let mut stream = TcpStream::connect((LOCAL, f.local[UI])).await?;
    let request = format!(
        "POST /api/worker HTTP/1.1\r\nHost: {LOCAL}:{}\r\nX-Storybench: 1\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
        f.local[UI]
    );
    stream.write_all(request.as_bytes()).await?;
    let mut response = String::new();
    timeout(Duration::from_secs(3), stream.read_to_string(&mut response)).await??;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(
        response.ends_with("\r\n5\r\nhello\r\n0\r\n\r\n"),
        "{response}"
    );
    Ok(())
}

#[tokio::test]
async fn real_sample_deck_and_html_bundle_through_the_tunnel() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = storybench_store::Store::new(dir.path().join("Library"))?;
    let sample = store.create_sample()?;
    let id = sample["id"].as_str().context("missing sample project")?;
    let bundle = store.project_folder(id)?.join("Assets/Map");
    std::fs::create_dir_all(&bundle)?;
    std::fs::write(
        bundle.join("Scene #1.html"),
        "<video src='clip.webm'></video>",
    )?;
    std::fs::write(bundle.join("clip.webm"), b"0123456789")?;
    let project = store.get(id)?;
    let file_id = |path: &str| -> Result<&str> {
        let file = project["files"]
            .as_array()
            .context("no project files")?
            .iter()
            .find(|row| row["path"] == path)
            .with_context(|| format!("missing {path}"))?;
        file["id"].as_str().context("missing file id")
    };
    let f = Fixture::desktop(dir.path(), &store).await?;
    for (index, kind, file) in [
        (DECK, "deck", "Drafts/Slides/First journey/index.html"),
        (HTML, "html", "Assets/Map/Scene #1.html"),
    ] {
        let path = format!("/api/{kind}/{id}/{}", file_id(file)?);
        let data = f
            .http
            .get(f.url(UI, &path))
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        let url = reqwest::Url::parse(data["url"].as_str().unwrap())?;
        assert_eq!(url.port(), Some(f.local[index]));
        let response = f.http.get(url.clone()).send().await?.error_for_status()?;
        assert!(
            response.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()?
                .contains(&origin(f.local[UI]))
        );
        if index == DECK {
            assert!(response.text().await?.contains("storybench-bridge.js"));
            let js = f
                .http
                .get(url.join("storybench-bridge.js")?)
                .send()
                .await?
                .error_for_status()?
                .text()
                .await?;
            assert!(js.contains(&origin(f.local[UI])));
        } else {
            assert!(response.text().await?.contains("clip.webm"));
            let media = f
                .http
                .get(url.join("clip.webm")?)
                .header(header::RANGE, "bytes=4-6")
                .send()
                .await?;
            assert_eq!(media.status(), 206);
            assert_eq!(media.bytes().await?.as_ref(), b"456");
        }
    }
    store.close();
    Ok(())
}
