use std::{collections::BTreeMap, future, io::Cursor};

use axum::http::Response as HttpResponse;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{FutureExt, stream};
use reqwest::{Body, Request, Response, Url};
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::sync::Notify;

use super::*;

const ORIGIN: &str = "http://127.0.0.1:4716";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const PREVIEW: &str = "https://media.canva.com/page.png?sig=private";
const UPLOAD: &str = "https://www.canva.com/fixture-artwork?sig=one-use";

#[derive(Default)]
struct Fixture {
    requests: Vec<RecordedRequest>,
    calls: Vec<Value>,
    result: Option<Value>,
    artwork_result: Option<Value>,
    output_schema: Option<Value>,
    pages: HashMap<String, Download>,
    registration_blocked: bool,
    token_expired: bool,
    empty_tools: bool,
    streaming: bool,
    disconnect_tool_stream: bool,
    block_tools: Option<Arc<Notify>>,
    block_preview: Option<Arc<Notify>>,
    block_refresh: Option<Arc<Notify>>,
}

enum Download {
    Redirect(&'static str),
    Bytes(&'static [u8]),
    OversizedHeader,
    OversizedStream,
}

struct RecordedRequest {
    url: Url,
    authorization: String,
    session: String,
    protocol: String,
    resume_id: String,
    content_type: String,
    body: Vec<u8>,
}

impl RecordedRequest {
    fn new(request: &Request) -> Self {
        let header = |name| {
            request
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned()
        };
        Self {
            url: request.url().clone(),
            authorization: header("authorization"),
            session: header("mcp-session-id"),
            protocol: header("mcp-protocol-version"),
            resume_id: header("last-event-id"),
            content_type: header("content-type"),
            body: request
                .body()
                .and_then(Body::as_bytes)
                .unwrap_or_default()
                .to_vec(),
        }
    }

    fn form(&self) -> BTreeMap<String, String> {
        url::form_urlencoded::parse(&self.body)
            .into_owned()
            .collect()
    }
}

fn http_for(fixture: &Arc<Mutex<Fixture>>) -> Http {
    let fixture = fixture.clone();
    Http::fixture(Arc::new(move |request| {
        let fixture = fixture.clone();
        async move {
            let recorded = RecordedRequest::new(&request);
            let block = {
                let mut fixture = fixture.lock();
                let block = if recorded.url.path().ends_with("/token")
                    && recorded.form().contains_key("refresh_token")
                {
                    fixture.block_refresh.clone()
                } else if recorded.url.as_str() == PREVIEW {
                    fixture.block_preview.clone()
                } else if serde_json::from_slice::<Value>(&recorded.body)
                    .is_ok_and(|value| value["method"] == "tools/call")
                {
                    fixture.block_tools.clone()
                } else {
                    None
                };
                if block.is_none() {
                    let result = fixture.respond(&request, &recorded);
                    fixture.requests.push(recorded);
                    return result;
                }
                fixture.requests.push(recorded);
                block.unwrap()
            };
            block.notify_one();
            future::pending::<Result<Response>>().await
        }
        .boxed()
    }))
}

impl Fixture {
    fn respond(&mut self, request: &Request, recorded: &RecordedRequest) -> Result<Response> {
        let url = &recorded.url;
        match url.path() {
            "/register" => {
                if self.registration_blocked {
                    return Ok(response(400, Body::from("invalid_redirect_uri")));
                }
                let mut registration: Value = serde_json::from_slice(&recorded.body)?;
                registration["client_id"] = json!("fixture");
                return Ok(json_response(registration));
            }
            "/token" | "/auth/v1/oauth/token" => {
                let token = if recorded.form().contains_key("refresh_token") {
                    return Ok(json_response(
                        json!({ "access_token": "renewed", "token_type": "Bearer" }),
                    ));
                } else {
                    "private-token"
                };
                return Ok(json_response(json!({
                    "access_token": token, "token_type": "Bearer", "refresh_token": "private-refresh"
                })));
            }
            "/fixture-artwork" => return Ok(json_response(json!({ "mediaId": "Media" }))),
            "/mcp" | "/connect/v1/mcp" => {}
            _ if matches!(
                url.host_str(),
                Some("media.canva.com" | "export-download.canva.com" | "download.canva.com")
            ) =>
            {
                return Ok(match self.pages.get(url.as_str()) {
                    Some(Download::Redirect(location)) => HttpResponse::builder()
                        .status(302)
                        .header("location", *location)
                        .body(Body::from(""))
                        .unwrap()
                        .into(),
                    Some(Download::Bytes(bytes)) => response(200, Body::from(*bytes)),
                    Some(Download::OversizedHeader) => HttpResponse::builder()
                        .status(200)
                        .header("content-length", "20971521")
                        .body(Body::from(PNG))
                        .unwrap()
                        .into(),
                    Some(Download::OversizedStream) => {
                        let chunk = axum::body::Bytes::from(vec![0_u8; 1024 * 1024]);
                        response(
                            200,
                            Body::wrap_stream(stream::iter(
                                (0..21).map(move |_| Ok::<_, io::Error>(chunk.clone())),
                            )),
                        )
                    }
                    None => response(200, Body::from(PNG)),
                });
            }
            _ => panic!("Fixture received an unexpected endpoint {}", url.path()),
        }
        if request.method() == reqwest::Method::GET {
            return Ok(match recorded.resume_id.as_str() {
                "tools-2" => sse(json!({ "jsonrpc": "2.0", "id": 2, "result": self.tools() })),
                "unconfirmed" => response(401, Body::from("private authorization message")),
                _ => response(405, Body::from("")),
            });
        }
        if self.token_expired && recorded.authorization != "Bearer renewed" {
            return Ok(response(401, Body::from("private authorization message")));
        }
        let message: Value = serde_json::from_slice(&recorded.body)?;
        let reply = |result| {
            json_response(json!({ "jsonrpc": "2.0", "id": message["id"], "result": result }))
        };
        Ok(match text(&message["method"]) {
            "initialize" => {
                let result = json!({
                    "jsonrpc": "2.0",
                    "id": message["id"],
                    "result": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "fixture", "version": "1" }
                    }
                });
                HttpResponse::builder()
                    .status(200)
                    .header("content-type", "application/json")
                    .header("mcp-session-id", "fixture-session")
                    .body(Body::from(result.to_string()))
                    .unwrap()
                    .into()
            }
            "notifications/initialized" => response(202, Body::from("")),
            "tools/list" if self.streaming && message["params"]["cursor"].is_null() => {
                sse(json!({ "jsonrpc": "2.0", "id": message["id"], "result": {
                    "nextCursor": "cursor-2", "tools": [self.search_tool()]
                }}))
            }
            "tools/list" if self.streaming => HttpResponse::builder()
                .status(200)
                .header("content-type", "text/event-stream")
                .body(Body::from("retry: 0\r\nid: tools-2\r\n\r\n"))
                .unwrap()
                .into(),
            "tools/list" => reply(self.tools()),
            "tools/call" => {
                let params = &message["params"];
                self.calls.push(params.clone());
                if self.disconnect_tool_stream {
                    return Ok(HttpResponse::builder()
                        .status(200)
                        .header("content-type", "text/event-stream")
                        .body(Body::from("retry: 0\nid: unconfirmed\n\n"))
                        .unwrap()
                        .into());
                }
                let result = if params["name"] == "create-upload-url" {
                    self.artwork_result.clone().unwrap_or_else(|| {
                        json!({
                            "content": [],
                            "structuredContent": { "uploadUrl": UPLOAD, "httpMethod": "POST" }
                        })
                    })
                } else {
                    self.result.clone().unwrap_or_else(|| {
                        json!({
                            "content": [{ "type": "text", "text": "Studio tour" }]
                        })
                    })
                };
                reply(result)
            }
            other => panic!("Unexpected fixture RPC method {other}"),
        })
    }

    fn tools(&self) -> Value {
        if self.empty_tools {
            return json!({ "tools": [] });
        }
        let mut tools = vec![
            tool("upload-asset-from-url"),
            tool("create-design"),
            tool("generate-image"),
            tool("create-upload-url"),
            tool("read-design"),
            tool("import-design-from-url"),
        ];
        if !self.streaming {
            tools.insert(0, self.search_tool());
        }
        json!({ "tools": tools })
    }

    fn search_tool(&self) -> Value {
        let mut tool = tool("search-designs");
        if let Some(schema) = &self.output_schema {
            tool["outputSchema"] = schema.clone();
        }
        tool
    }
}

fn tool(name: &str) -> Value {
    json!({ "name": name, "inputSchema": { "type": "object" }, "description": "Fixture tool" })
}

fn json_response(body: Value) -> Response {
    HttpResponse::builder()
        .status(200)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
        .into()
}

fn response(status: u16, body: Body) -> Response {
    HttpResponse::builder()
        .status(status)
        .body(body)
        .unwrap()
        .into()
}

fn sse(body: Value) -> Response {
    // Split a multibyte character, both line delimiters and the JSON payload.
    let bytes = format!("\u{feff}: cafè\r\nevent: message\r\ndata: {body}\r\n\r\n");
    let chunks = bytes
        .into_bytes()
        .into_iter()
        .map(|byte| Ok::<_, io::Error>(vec![byte]))
        .collect::<Vec<_>>();
    HttpResponse::builder()
        .status(200)
        .header("content-type", "text/event-stream; charset=utf-8")
        .body(Body::wrap_stream(stream::iter(chunks)))
        .unwrap()
        .into()
}

struct Harness {
    store: Store,
    canva: Canva,
    fixture: Arc<Mutex<Fixture>>,
    root: TempDir,
}

impl Harness {
    fn new() -> Result<Self> {
        let root = tempfile::Builder::new()
            .prefix("storybench-canva-")
            .tempdir()?;
        let store = Store::new(root.path().join("Library"))?;
        let fixture = Arc::new(Mutex::new(Fixture::default()));
        let canva = Canva::build(
            store.clone(),
            Some(root.path().to_owned()),
            HashMap::new(),
            http_for(&fixture),
        );
        Ok(Self {
            root,
            store,
            fixture,
            canva,
        })
    }

    fn restart(&self) -> Canva {
        Canva::build(
            self.store.clone(),
            Some(self.root.path().to_owned()),
            HashMap::new(),
            http_for(&self.fixture),
        )
    }

    fn new_project(&self) -> Result<String> {
        let project = self.store.create(
            &json!({ "name": "Film", "template": "walkthrough" }),
            "user",
        )?;
        Ok(text(&project["id"]).to_owned())
    }

    async fn action(&self, action: &str) -> Result<Value> {
        self.canva.action(json!({ "action": action }), ORIGIN).await
    }

    async fn begin(&self, credentials: Option<Value>) -> Result<Url> {
        let mut input = json!({ "action": "connect" });
        if let Some(value) = credentials {
            input["credentials"] = value;
        }
        Ok(Url::parse(text(
            &self.canva.action(input, ORIGIN).await?["authorizationUrl"],
        ))?)
    }

    async fn connect(&self) -> Result<()> {
        let authorization = self.begin(None).await?;
        self.canva.callback(&callback(&authorization)).await
    }

    async fn turn(&self, project: &str, id: &str) -> Result<Lead> {
        let connection = self
            .canva
            .host(
                "canva-for-turn",
                json!({
                    "projectId": project, "turn": id
                }),
            )
            .await?;
        assert!(connection.is_string());
        Ok(Lead {
            canva: self.canva.clone(),
            project: project.to_owned(),
            id: id.to_owned(),
            connection,
        })
    }
}

struct Lead {
    canva: Canva,
    project: String,
    id: String,
    connection: Value,
}

impl Lead {
    fn envelope(&self, operation: &str, parameters: Option<Value>) -> Value {
        let mut input = json!({ "projectId": self.project });
        if !operation.is_empty() {
            input["operation"] = json!(operation);
        }
        if let Some(parameters) = parameters {
            input["parameters"] = parameters;
        }
        json!({ "turn": self.id, "connection": self.connection, "input": input })
    }

    async fn call(&self, operation: &str, parameters: Option<Value>) -> Result<Value> {
        self.canva
            .host("canva", self.envelope(operation, parameters))
            .await
    }

    async fn end(&self) -> Result<()> {
        self.canva
            .host(
                "canva-end-turn",
                json!({ "turn": self.id, "connection": self.connection }),
            )
            .await?;
        Ok(())
    }
}

fn callback(url: &Url) -> Value {
    let queries: BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    json!({ "state": queries["state"], "code": "granted" })
}

fn assert_sealed(file: &Path, credentials: &[&str]) -> Result<Vec<u8>> {
    let bytes = fs::read(file)?;
    let data: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(data.as_object().unwrap().len(), 3);
    assert_eq!(data["sealed"], 1);
    assert!(data["nonce"].is_string());
    assert!(data["ciphertext"].is_string());
    for credential in credentials {
        assert!(
            !bytes
                .windows(credential.len())
                .any(|bytes| bytes == credential.as_bytes()),
            "saved connection contains a raw credential"
        );
    }
    Ok(bytes)
}

#[tokio::test]
async fn oauth_registration_callback_scope_refresh_and_storage() -> Result<()> {
    let h = Harness::new()?;
    assert_eq!(h.action("status").await?["connected"], false);
    assert!(h.fixture.lock().requests.is_empty());
    assert!(
        h.canva
            .action(
                json!({ "action": "connect", "url": "https://outside.invalid" }),
                ORIGIN
            )
            .await
            .is_err()
    );
    let authorization = h.begin(None).await?;
    let query: BTreeMap<_, _> = authorization.query_pairs().into_owned().collect();
    assert_eq!(
        authorization.origin().ascii_serialization(),
        "https://mcp.canva.com"
    );
    assert_eq!(query["redirect_uri"], format!("{ORIGIN}/oauth/callback"));
    assert_eq!(query["resource"], "https://mcp.canva.com/mcp");
    assert_eq!(query["code_challenge_method"], "S256");
    assert_eq!(
        query["scope"],
        "design:meta:read design:content:read design:content:write asset:read asset:write"
    );
    assert_eq!(
        status(
            &h.canva
                .callback(&json!({ "state": "bad", "code": "invalid" }))
                .await
                .unwrap_err()
        ),
        403
    );
    {
        let requests = &h.fixture.lock().requests;
        assert_eq!(requests.len(), 1);
        let registration: Value = serde_json::from_slice(&requests[0].body)?;
        assert_eq!(registration["scope"], query["scope"]);
        assert_eq!(
            registration["redirect_uris"],
            json!([query["redirect_uri"]])
        );
        assert_eq!(registration["token_endpoint_auth_method"], "none");
    }

    h.canva.callback(&callback(&authorization)).await?;
    assert_eq!(
        status(
            &h.canva
                .callback(&callback(&authorization))
                .await
                .unwrap_err()
        ),
        403
    );
    {
        let requests = &h.fixture.lock().requests;
        let token = requests
            .iter()
            .find(|request| request.url.path() == "/token")
            .unwrap();
        let data = token.form();
        assert_eq!(
            query["code_challenge"],
            URL_SAFE_NO_PAD.encode(Sha256::digest(&data["code_verifier"]))
        );
        assert_eq!(data["resource"], query["resource"]);
        assert_eq!(data["client_id"], "fixture");
        assert!(token.authorization.is_empty());
    }
    assert_eq!(
        h.action("status").await?,
        json!({
            "connected": true, "redirectUrl": format!("{ORIGIN}/oauth/callback"), "message": ""
        })
    );
    assert!(h.fixture.lock().calls.is_empty());

    let saved = h.canva.0.file.as_deref().unwrap();
    let original = assert_sealed(saved, &["private-token", "private-refresh"])?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(saved)?.permissions().mode() & 0o777, 0o600);
    }
    let fresh = h.restart();
    assert_eq!(
        fresh.action(json!({ "action": "check" }), ORIGIN).await?["connected"],
        true
    );
    assert_eq!(fs::read(saved)?, original);
    let other = Canva::build(
        Store::new(h.root.path().join("Different"))?,
        Some(h.root.path().to_owned()),
        HashMap::new(),
        http_for(&h.fixture),
    );
    assert_eq!(
        other.action(json!({ "action": "status" }), ORIGIN).await?["connected"],
        false
    );

    h.fixture.lock().token_expired = true;
    let (a, b) = tokio::join!(h.action("check"), h.action("check"));
    assert_eq!(a?["connected"], true);
    assert_eq!(b?["connected"], true);
    let updated = assert_sealed(saved, &["renewed", "private-refresh", "private-token"])?;
    assert_ne!(updated, original);
    assert_eq!(
        h.restart()
            .action(json!({ "action": "check" }), ORIGIN)
            .await?["connected"],
        true
    );
    assert_eq!(fs::read(saved)?, updated);
    {
        let state = h.fixture.lock();
        let refresh: Vec<_> = state
            .requests
            .iter()
            .filter(|request| {
                request.url.path() == "/token" && request.form().contains_key("refresh_token")
            })
            .collect();
        assert_eq!(refresh.len(), 1);
        assert_eq!(refresh[0].form()["resource"], "https://mcp.canva.com/mcp");
        assert_eq!(refresh[0].form()["refresh_token"], "private-refresh");
        assert!(
            state
                .requests
                .iter()
                .any(|request| request.authorization == "Bearer renewed")
        );
    }
    assert_eq!(h.action("disconnect").await?["connected"], false);
    assert!(!saved.exists());
    fs::write(saved, "{private-token")?;
    let status = h.action("status").await?;
    assert_eq!(status["invalid"], true);
    assert!(!status.to_string().contains("private-token"));
    assert_eq!(h.action("disconnect").await?["connected"], false);
    Ok(())
}

#[tokio::test]
async fn developer_credentials_and_denied_or_unverified_connections() -> Result<()> {
    let h = Harness::new()?;
    h.fixture.lock().registration_blocked = true;
    assert!(
        h.begin(None)
            .await
            .unwrap_err()
            .to_string()
            .contains("developer app")
    );
    let credentials = json!({ "client_id": " app ", "client_secret": " dummy-app-secret " });
    let denied = h.begin(Some(credentials.clone())).await?;
    assert_eq!(denied.host_str(), Some("www.canva.com"));
    assert_eq!(denied.path(), "/api/oauth/authorize");
    assert!(!denied.as_str().contains("secret"));
    let mut params = callback(&denied);
    params["error"] = json!("access_denied");
    h.canva.callback(&params).await?;
    assert!(text(&h.action("status").await?["message"]).contains("cancelled"));

    h.fixture.lock().empty_tools = true;
    let empty = h.begin(Some(credentials.clone())).await?;
    h.canva.callback(&callback(&empty)).await?;
    assert_eq!(h.action("status").await?["connected"], false);
    assert!(text(&h.action("status").await?["message"]).contains("verify access"));

    h.fixture.lock().empty_tools = false;
    let approved = h.begin(Some(credentials)).await?;
    h.canva.callback(&callback(&approved)).await?;
    assert_eq!(h.action("status").await?["connected"], true);
    assert_sealed(
        h.canva.0.file.as_deref().unwrap(),
        &["dummy-app-secret", "private-token", "private-refresh"],
    )?;
    let state = h.fixture.lock();
    assert!(
        state
            .requests
            .iter()
            .any(|request| request.url.as_str() == "https://api.canva.com/connect/v1/mcp")
    );
    for token in state
        .requests
        .iter()
        .filter(|request| request.url.path().ends_with("/token"))
    {
        assert_eq!(token.authorization, "Basic YXBwOmR1bW15LWFwcC1zZWNyZXQ=");
        assert_eq!(
            token.form()["resource"],
            "https://api.canva.com/connect/v1/mcp"
        );
        assert!(!token.form().contains_key("client_secret"));
    }
    Ok(())
}

#[tokio::test]
async fn expired_and_superseded_sign_ins_never_exchange_codes() -> Result<()> {
    let h = Harness::new()?;
    let stale = h.begin(None).await?;
    let expired = h.begin(None).await?;
    assert_eq!(
        status(&h.canva.callback(&callback(&stale)).await.unwrap_err()),
        403
    );
    {
        let mut state = h.canva.0.state.lock();
        let verification = state
            .pending
            .as_mut()
            .unwrap()
            .verification
            .as_mut()
            .unwrap();
        verification.expires = Instant::now() - Duration::from_secs(1);
    }
    assert_eq!(
        status(&h.canva.callback(&callback(&expired)).await.unwrap_err()),
        403
    );
    let disconnected = h.begin(None).await?;
    h.action("disconnect").await?;
    assert_eq!(
        status(
            &h.canva
                .callback(&callback(&disconnected))
                .await
                .unwrap_err()
        ),
        403
    );
    let state = h.fixture.lock();
    assert_eq!(state.requests.len(), 3);
    assert!(
        state
            .requests
            .iter()
            .all(|request| request.url.path() == "/register")
    );
    Ok(())
}

#[tokio::test]
async fn turn_tool_catalog_handles_sse_paging_and_preserves_existing_tool_policy() -> Result<()> {
    let h = Harness::new()?;
    h.fixture.lock().streaming = true;
    h.connect().await?;
    let lead = h.turn(&h.new_project()?, "lead").await?;
    assert_eq!(
        lead.call("", None).await?,
        json!([
            "search-designs",
            "upload-asset-from-url",
            "read-design",
            "upload-artwork",
            "attach-thumbnail-board",
            "save-page"
        ])
    );
    let schema = lead.call("search-designs", None).await?;
    assert_eq!(schema["description"], "Fixture tool");
    assert_eq!(schema["inputSchema"], json!({ "type": "object" }));
    assert!(
        text(&lead.call("get-assets", None).await?["error"]).contains("Unknown Canva operation")
    );
    for operation in [
        "generate-image",
        "create-design",
        "create-video",
        "import-design-from-url",
        "unknown",
    ] {
        assert!(
            text(&lead.call(operation, Some(json!({}))).await?["error"])
                .contains("Unsupported Canva operation")
        );
    }
    let upload = || {
        lead.call(
            "upload-asset-from-url",
            Some(json!({ "url": "https://example.test/cover.png" })),
        )
    };
    let (a, b) = tokio::join!(upload(), upload());
    assert_eq!(a?["content"][0]["text"], "Studio tour");
    assert_eq!(b?["content"][0]["text"], "Studio tour");
    {
        let state = h.fixture.lock();
        assert_eq!(state.calls.len(), 2);
        let resume = state
            .requests
            .iter()
            .find(|request| request.resume_id == "tools-2")
            .unwrap();
        assert_eq!(resume.session, "fixture-session");
        assert_eq!(resume.protocol, "2025-11-25");
    }
    lead.end().await?;
    assert_eq!(status(&lead.call("", None).await.unwrap_err()), 403);
    Ok(())
}

#[tokio::test]
async fn declared_output_schema_checks_the_remote_structured_result() -> Result<()> {
    let h = Harness::new()?;
    h.fixture.lock().output_schema = Some(json!({
        "type": "object",
        "required": ["designs"],
        "additionalProperties": false,
        "properties": {
            "designs": { "type": "array", "minItems": 1, "items": { "$ref": "#/$defs/design" } }
        },
        "$defs": {
            "design": {
                "type": "object",
                "additionalProperties": false,
                "required": ["id", "url", "pages"],
                "properties": {
                    "id": { "type": "string", "pattern": "^DA[0-9]+$" },
                    "url": { "type": "string", "format": "uri" },
                    "pages": { "type": "integer", "minimum": 1 },
                    "title": { "anyOf": [{ "type": "string", "minLength": 1 }, { "type": "null" }] },
                    "updated": { "type": "string", "format": "date", "formatMinimum": "2027-01-01" }
                }
            }
        }
    }));
    h.connect().await?;
    let lead = h.turn(&h.new_project()?, "lead").await?;
    let call = || lead.call("search-designs", Some(json!({})));

    let content = json!({
        "designs": [{
            "id": "DA42", "url": "https://www.canva.com/design/DA42", "pages": 3.0,
            "title": null, "updated": "2027-01-02"
        }]
    });
    h.fixture.lock().result = Some(json!({ "structuredContent": content }));
    assert_eq!(
        call().await?,
        json!({ "content": [], "structuredContent": content })
    );
    h.fixture.lock().result = Some(json!({ "isError": true, "structuredContent": content }));
    assert_eq!(call().await?["isError"], true);
    h.fixture.lock().result = Some(json!({
        "isError": true, "content": [{ "type": "text", "text": "No designs for the query." }]
    }));
    assert_eq!(call().await?["isError"], true);

    let before = h.fixture.lock().calls.len();
    for (index, malformed) in [
        json!({ "content": [] }),
        json!({ "structuredContent": null }),
        json!({ "structuredContent": [] }),
        json!({ "structuredContent": {} }),
        json!({ "structuredContent": { "designs": [] } }),
        json!({ "structuredContent": { "designs": content["designs"], "extra": true } }),
        json!({ "structuredContent": { "designs": [{ "id": "DA١", "url": "https://www.canva.com", "pages": 1 }] } }),
        json!({ "structuredContent": { "designs": [{ "id": "DA1", "url": "relative", "pages": 1 }] } }),
        json!({ "structuredContent": { "designs": [{ "id": "DA1", "url": "https://www.canva.com", "pages": 1.5 }] } }),
        json!({ "structuredContent": { "designs": [{
            "id": "DA1", "url": "https://www.canva.com", "pages": 1, "updated": "2026-12-31"
        }] } }),
        json!({ "isError": true, "structuredContent": {} }),
    ].into_iter().enumerate() {
        h.fixture.lock().result = Some(malformed.clone());
        assert!(
            call().await.unwrap_err().to_string().contains("avoid duplicate changes"),
            "{malformed}"
        );
        assert_eq!(h.fixture.lock().calls.len(), before + index + 1);
    }
    Ok(())
}

#[tokio::test]
async fn malformed_output_schema_fails_listing_before_the_tool_call() -> Result<()> {
    let h = Harness::new()?;
    h.connect().await?;
    let lead = h.turn(&h.new_project()?, "lead").await?;
    for schema in [
        Value::Null,
        json!({ "type": "array" }),
        json!({ "type": "object", "properties": { "id": false } }),
        json!({ "type": "object", "properties": { "id": { "type": "nonsense" } } }),
        json!({ "type": "object", "$ref": "#/definitions/missing" }),
        json!({ "type": "object", "$ref": "https://example.invalid/missing" }),
    ] {
        h.fixture.lock().output_schema = Some(schema);
        assert!(lead.call("", None).await.is_err());
        assert!(lead.call("search-designs", Some(json!({}))).await.is_err());
        assert!(h.fixture.lock().calls.is_empty());
    }
    Ok(())
}

#[tokio::test]
async fn paged_tool_list_replaces_output_validators_like_the_legacy_client() -> Result<()> {
    let h = Harness::new()?;
    {
        let mut fixture = h.fixture.lock();
        fixture.streaming = true;
        fixture.output_schema = Some(json!({ "type": "object", "required": ["designs"] }));
    }
    h.connect().await?;
    let lead = h.turn(&h.new_project()?, "lead").await?;
    assert_eq!(
        lead.call("search-designs", Some(json!({}))).await?["content"][0]["text"],
        "Studio tour"
    );
    Ok(())
}

#[tokio::test]
async fn expired_event_resume_does_not_repeat_a_submitted_tool_call() -> Result<()> {
    let h = Harness::new()?;
    h.connect().await?;
    let lead = h.turn(&h.new_project()?, "lead").await?;
    h.fixture.lock().disconnect_tool_stream = true;
    let result = lead
        .call(
            "upload-asset-from-url",
            Some(json!({ "url": "https://example.test/cover.png" })),
        )
        .await;
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("avoid duplicate changes")
    );
    let fixture = h.fixture.lock();
    assert_eq!(fixture.calls.len(), 1);
    assert_eq!(
        fixture
            .requests
            .iter()
            .filter(|request| request.resume_id == "unconfirmed")
            .count(),
        2
    );
    assert_eq!(
        fixture
            .requests
            .iter()
            .filter(|request| request.url.path() == "/token")
            .count(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn preview_references_are_turn_local_and_saved_assets_omit_credentials() -> Result<()> {
    let h = Harness::new()?;
    h.connect().await?;
    let project = h.new_project()?;
    let lead = h.turn(&project, "lead").await?;
    let separate = h.turn(&project, "separate").await?;
    let original = json!({ "thumbnails": [{ "page": 1, "url": PREVIEW }] });
    h.fixture.lock().result = Some(json!({
        "content": [{ "type": "text", "text": original.to_string() }],
        "structuredContent": original,
    }));
    let result = lead.call("search-designs", Some(json!({}))).await?;
    assert!(!result.to_string().contains("sig=private"));
    let structured = &result["structuredContent"]["thumbnails"][0]["url"];
    assert_eq!(structured, "canva-page-1");
    let nested: Value = serde_json::from_str(text(&result["content"][0]["text"]))?;
    assert_eq!(nested["thumbnails"][0]["url"], "canva-page-2");
    let options = json!({ "name": "Page.jpg", "url": nested["thumbnails"][0]["url"] });
    assert!(
        separate
            .call("save-page", Some(options.clone()))
            .await
            .unwrap_err()
            .to_string()
            .contains("this turn")
    );

    let mut mismatched = lead.envelope("save-page", Some(options.clone()));
    mismatched["input"]["projectId"] = json!("other-project");
    let error = h.canva.host("canva", mismatched).await.unwrap_err();
    assert_eq!(status(&error), 403);

    let asset = lead.call("save-page", Some(options.clone())).await?;
    assert_eq!(asset["path"], "Assets/Page.png");
    assert_eq!(fs::read(h.store.path(&project, text(&asset["id"]))?)?, PNG);
    let next = lead.call("save-page", Some(options.clone())).await?;
    assert_eq!(next["path"], "Assets/Page (2).png");
    assert_ne!(asset["id"], next["id"]);
    assert!(!h.store.get(&project)?.to_string().contains("sig=private"));
    let history = h.store.history(&project, 0)?;
    assert_eq!(
        history.as_array().unwrap().last().unwrap()["actor"],
        "agent"
    );
    assert!(!history.to_string().contains("sig=private"));
    {
        let state = h.fixture.lock();
        let last = state.requests.last().unwrap();
        assert!(
            last.authorization.is_empty() && last.protocol.is_empty() && last.session.is_empty()
        );
        assert_eq!(last.url.as_str(), PREVIEW);
    }
    h.action("disconnect").await?;
    assert_eq!(
        status(&lead.call("save-page", Some(options)).await.unwrap_err()),
        403
    );
    Ok(())
}

#[tokio::test]
async fn preview_downloads_guard_redirects_sizes_signatures_and_paths() -> Result<()> {
    let h = Harness::new()?;
    let project = h.new_project()?;
    let signal = CancellationToken::new();
    let cancel = CallCancellation {
        turn: &signal,
        request: &signal,
    };
    let save = |url, name: &'static Value| {
        page::save(&h.canva.0.http, &h.store, &project, name, url, cancel)
    };
    static NAME: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| json!("Page.jpg"));
    static INVALID: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| json!("../page.png"));
    for url in [
        "https://media.canva.com.evil.test/page",
        "https://user@media.canva.com/page",
        "https://media.canva.com:8080/page",
        "http://download.canva.com/page",
        "file:///tmp/page.png",
    ] {
        assert!(
            save(url, &NAME)
                .await
                .unwrap_err()
                .to_string()
                .contains("Canva page")
        );
    }
    assert!(
        save(PREVIEW, &INVALID)
            .await
            .unwrap_err()
            .to_string()
            .contains("file name")
    );
    assert!(h.fixture.lock().requests.is_empty());

    const EXPORT: &str = "https://export-download.canva.com/page?sig=private";
    const JPEG: &str = "https://download.canva.com/jpeg";
    const WEBP: &str = "https://download.canva.com/webp";
    const BAD: &str = "https://download.canva.com/bad";
    const HEADER: &str = "https://download.canva.com/header";
    const STREAM: &str = "https://download.canva.com/stream";
    {
        let mut fixture = h.fixture.lock();
        fixture.pages.extend([
            (EXPORT.to_owned(), Download::Redirect(JPEG)),
            (JPEG.to_owned(), Download::Bytes(b"\xff\xd8\xff\xe0")),
            (
                WEBP.to_owned(),
                Download::Bytes(b"RIFF\x08\x00\x00\x00WEBPVP8 "),
            ),
            (BAD.to_owned(), Download::Bytes(b"<svg/>")),
            (HEADER.to_owned(), Download::OversizedHeader),
            (STREAM.to_owned(), Download::OversizedStream),
            (
                PREVIEW.to_owned(),
                Download::Redirect("https://outside.test/page?sig=private"),
            ),
        ]);
    }

    assert_eq!(save(EXPORT, &NAME).await?["path"], "Assets/Page.jpg");
    assert_eq!(save(WEBP, &NAME).await?["path"], "Assets/Page.webp");
    assert!(
        save(BAD, &NAME)
            .await
            .unwrap_err()
            .to_string()
            .contains("PNG")
    );
    for url in [HEADER, STREAM, PREVIEW] {
        let message = save(url, &NAME).await.unwrap_err().to_string();
        assert!(message.contains("20 MiB") && !message.contains("sig=private"));
    }

    let state = h.fixture.lock();
    assert_eq!(state.requests.len(), 7);
    assert_eq!(state.requests[0].url.as_str(), EXPORT);
    assert_eq!(state.requests[1].url.as_str(), JPEG);
    assert!(
        state
            .requests
            .iter()
            .all(|request| request.authorization.is_empty()
                && request.url.host_str() != Some("outside.test"))
    );
    Ok(())
}

#[tokio::test]
async fn native_board_keeps_existing_preview_and_selection_and_verifies_committed_text()
-> Result<()> {
    let h = Harness::new()?;
    let project = h.new_project()?;
    let folder = h.store.project_folder(&project)?;
    fs::write(folder.join("Drafts/Video/Cut.mp4"), b"fixture")?;
    let p = h.store.get(&project)?;
    let cut = p["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["name"] == "Cut.mp4")
        .unwrap();
    let release = h.store.release(
        &project,
        text(&cut["id"]),
        &json!({}),
        "user",
        p["revision"].as_u64(),
    )?;
    let file_id = text(&release["id"]);
    let asset = h.store.add_file(
        &project,
        &json!({ "kind": "asset", "name": "Original.png" }),
        Cursor::new(PNG),
        "user",
    )?;
    let asset_id = &asset["id"];
    let with_preview = h.store.deliverable(
        &project,
        file_id,
        &json!({ "thumbnailIds": [asset_id], "thumbnailId": asset_id }),
        "user",
        None,
    )?;
    let old_preview = &with_preview["thumbnailIds"][0];

    h.connect().await?;
    let lead = h.turn(&project, "lead").await?;
    let link = "https://www.canva.com/d/Saved";
    let mut board = json!({
        "design_metadata": { "id": "Board", "page_count": 3, "urls": { "edit_url": format!("{link}?private") } },
        "design_content": "Template text",
        "thumbnails": ([3, 1, 2].map(|page| json!({
            "page": page, "url": format!("https://media.canva.com/{page}.png?sig=private")
        })))
    });
    h.fixture.lock().result = Some(json!({ "content": [], "structuredContent": board }));
    let params = || {
        json!({
            "fileId": file_id, "design_id": "Board", "headlines": ["Beach day", "My AI team", "Trust the agent?"]
        })
    };
    assert!(
        lead.call("attach-thumbnail-board", Some(params()))
            .await
            .unwrap_err()
            .to_string()
            .contains("headline")
    );
    let get_release = || -> Result<Value> {
        Ok(h.store.get(&project)?["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["id"] == file_id)
            .unwrap()
            .clone())
    };
    assert!(get_release()?["canvaUrl"].is_null());

    board["design_content"] = json!("Beach day\nMy ＡＩ\nteam\nTrust the agent?");
    // The verified link survives when the connector has yet to produce previews.
    let all_previews = std::mem::replace(&mut board["thumbnails"], json!([]));
    h.fixture.lock().result = Some(json!({ "content": [], "structuredContent": board }));
    let attached = lead.call("attach-thumbnail-board", Some(params())).await?;
    assert_eq!(
        attached,
        json!({ "fileId": file_id, "canvaUrl": link, "previewCount": 1, "missingPreviews": 2 })
    );

    board["thumbnails"] = all_previews;
    h.fixture.lock().result =
        Some(json!({ "content": [{ "type": "text", "text": board.to_string() }] }));
    assert_eq!(
        lead.call("attach-thumbnail-board", Some(params())).await?["missingPreviews"],
        0
    );
    let release = get_release()?;
    assert_eq!(release["canvaUrl"], link);
    assert_eq!(release["thumbnailIds"][0], *old_preview);
    assert_eq!(release["thumbnailId"], *old_preview);
    assert_eq!(release["thumbnailIds"].as_array().unwrap().len(), 3);
    lead.call("attach-thumbnail-board", Some(params())).await?;
    assert_eq!(get_release()?["thumbnailIds"], release["thumbnailIds"]);
    assert_eq!(get_release()?["thumbnailId"], *old_preview);

    let state = h.fixture.lock();
    let previews: Vec<_> = state
        .requests
        .iter()
        .filter(|request| request.url.host_str() == Some("media.canva.com"))
        .map(|request| request.url.path())
        .collect();
    assert_eq!(previews, ["/2.png", "/3.png"]);
    assert!(
        state
            .calls
            .iter()
            .all(|call| call["name"] == "read-design"
                && call["arguments"]["transaction_id"].is_null())
    );
    Ok(())
}

#[tokio::test]
async fn artwork_uses_native_upload_for_existing_images_and_keeps_upload_url_private() -> Result<()>
{
    let h = Harness::new()?;
    let project = h.new_project()?;
    let store = &h.store;
    let add = |name, bytes: &[u8]| {
        store.add_file(
            &project,
            &json!({ "kind": "asset", "name": name }),
            Cursor::new(bytes),
            "user",
        )
    };
    let artwork = add("layer.png", PNG)?;
    let document = add("deck.pdf", b"%PDF")?;
    let disguised = add("disguised.jpg", b"%PDF")?;
    h.connect().await?;
    let lead = h.turn(&project, "lead").await?;
    let upload = |parameters: &Value| {
        lead.envelope(
            "upload-artwork",
            Some(json!({ "fileId": parameters["id"] })),
        )
    };
    assert!(
        h.canva
            .host("canva", upload(&document))
            .await
            .unwrap_err()
            .to_string()
            .contains("approved image")
    );
    assert!(
        h.canva
            .host("canva", upload(&disguised))
            .await
            .unwrap_err()
            .to_string()
            .contains("PNG")
    );
    assert!(h.fixture.lock().calls.is_empty());

    assert_eq!(
        h.canva.host("canva", upload(&artwork)).await?,
        json!({ "mediaId": "Media" })
    );
    {
        let mut state = h.fixture.lock();
        let post = state.requests.last().unwrap();
        assert_eq!(post.content_type, "application/octet-stream");
        assert_eq!(post.body, PNG);
        assert!(post.authorization.is_empty());
        assert_eq!(post.url.as_str(), UPLOAD);
        state.artwork_result = Some(json!({ "content": [{
            "type": "text", "text": "{\"uploadUrl\":\"https://outside.test/fixture-artwork?secret\",\"httpMethod\":\"POST\"}"
        }]}));
    }
    let error = h.canva.host("canva", upload(&artwork)).await.unwrap_err();
    assert!(error.to_string().contains("Could not confirm"));
    assert!(!error.to_string().contains("secret"));
    assert!(
        !h.fixture
            .lock()
            .requests
            .iter()
            .any(|request| request.url.host_str() == Some("outside.test"))
    );
    Ok(())
}

#[tokio::test]
async fn request_and_turn_cancellation_stop_pending_tool_calls() -> Result<()> {
    let h = Harness::new()?;
    h.connect().await?;
    let lead = h.turn(&h.new_project()?, "lead").await?;
    let started = Arc::new(Notify::new());
    h.fixture.lock().block_tools = Some(started.clone());

    let request = CancellationToken::new();
    let supply = async {
        started.notified().await;
        request.cancel();
    };
    let (result, ()) = tokio::join!(
        h.canva.host_with_cancel(
            "canva",
            lead.envelope("search-designs", Some(json!({}))),
            request.clone()
        ),
        supply,
    );
    assert!(result.unwrap_err().to_string().contains("stopped"));

    {
        let mut fixture = h.fixture.lock();
        fixture.block_tools = None;
        fixture.result = Some(json!({
            "content": [], "structuredContent": { "url": PREVIEW }
        }));
        fixture.block_preview = Some(started.clone());
    }
    let preview = lead.call("search-designs", Some(json!({}))).await?;
    let (result, end) = tokio::join!(
        lead.call(
            "save-page",
            Some(json!({
                "url": preview["structuredContent"]["url"], "name": "Cancelled"
            }))
        ),
        async {
            started.notified().await;
            lead.end().await
        },
    );
    end?;
    assert!(result.unwrap_err().to_string().contains("stopped"));
    assert_eq!(h.store.get(&lead.project)?["files"], json!([]));
    assert_eq!(status(&lead.call("", None).await.unwrap_err()), 403);
    Ok(())
}

#[tokio::test]
async fn disconnect_during_refresh_does_not_restore_saved_tokens() -> Result<()> {
    let h = Harness::new()?;
    h.connect().await?;
    let started = Arc::new(Notify::new());
    {
        let mut state = h.fixture.lock();
        state.token_expired = true;
        state.block_refresh = Some(started.clone());
    }
    let saved = h.canva.0.file.as_deref().unwrap();
    assert!(saved.exists());
    let (checking, disconnected) = tokio::join!(h.action("check"), async {
        started.notified().await;
        h.action("disconnect").await
    },);
    assert!(checking.unwrap_err().to_string().contains("stopped"));
    assert_eq!(disconnected?["connected"], false);
    assert!(!saved.exists());
    Ok(())
}

#[tokio::test]
async fn stored_codex_mode_is_read_without_starting_an_account_probe() -> Result<()> {
    let h = Harness::new()?;
    h.canva
        .connected(&mut h.canva.0.state.lock(), json!({ "codex": true }))?;
    let saved = h.canva.0.file.as_deref().unwrap();
    assert_eq!(fs::read(saved)?, br#"{"codex":true}"#);
    let fresh = h.restart();
    let state = fresh.action(json!({ "action": "status" }), ORIGIN).await?;
    assert_eq!(state["connected"], true);
    assert_eq!(state["codex"], true);
    assert!(h.fixture.lock().requests.is_empty());
    assert_eq!(
        fresh
            .action(json!({ "action": "disconnect" }), ORIGIN)
            .await?["connected"],
        false
    );
    assert!(!saved.exists());
    assert!(!h.root.path().join(".storybench-next-keys").exists());
    Ok(())
}

#[tokio::test]
async fn unavailable_sealing_key_leaves_no_connection_file() -> Result<()> {
    let h = Harness::new()?;
    let key_path = h.root.path().join(".storybench-next-keys");
    fs::write(&key_path, b"unusable account key directory")?;

    h.connect().await?;
    let status = h.action("status").await?;
    assert_eq!(status["connected"], false);
    assert!(text(&status["message"]).contains("verify access"));
    assert!(!h.canva.0.file.as_deref().unwrap().exists());
    assert_eq!(fs::read(&key_path)?, b"unusable account key directory");
    Ok(())
}

#[tokio::test]
async fn legacy_oauth_connection_is_used_as_is_and_sealed_on_token_refresh() -> Result<()> {
    let h = Harness::new()?;
    let file = h.canva.0.file.as_deref().unwrap();
    let legacy = br#"{
        "custom": true,
        "clientInformation": {"client_id":"app","client_secret":"dummy-app-secret"},
        "tokens": {"access_token":"private-token","refresh_token":"private-refresh"}
    }
    "#;
    fs::create_dir_all(file.parent().unwrap())?;
    fs::write(file, legacy)?;

    assert_eq!(h.action("status").await?["connected"], true);
    assert_eq!(h.action("check").await?["connected"], true);
    assert_eq!(fs::read(file)?, legacy);
    assert!(!h.root.path().join(".storybench-next-keys").exists());
    {
        let mut fixture = h.fixture.lock();
        assert!(fixture.requests.iter().any(|request| {
            request.url.path() == "/connect/v1/mcp"
                && request.authorization == "Bearer private-token"
        }));
        fixture.requests.clear();
        fixture.token_expired = true;
    }
    assert_eq!(h.action("check").await?["connected"], true);
    assert_sealed(
        file,
        &[
            "dummy-app-secret",
            "private-token",
            "private-refresh",
            "renewed",
        ],
    )?;
    let fixture = h.fixture.lock();
    let refresh = fixture
        .requests
        .iter()
        .find(|request| request.url.path() == "/auth/v1/oauth/token")
        .unwrap();
    assert_eq!(refresh.authorization, "Basic YXBwOmR1bW15LWFwcC1zZWNyZXQ=");
    assert_eq!(refresh.form()["refresh_token"], "private-refresh");
    Ok(())
}

#[tokio::test]
async fn verified_direct_login_replaces_tampered_sealed_connection() -> Result<()> {
    let mut h = Harness::new()?;
    h.connect().await?;
    let saved = h.canva.0.file.clone().unwrap();

    let mut envelope = read_json(&saved)?;
    let mut ciphertext = text(&envelope["ciphertext"]).to_owned();
    let replacement = if ciphertext.starts_with('A') {
        "B"
    } else {
        "A"
    };
    ciphertext.replace_range(..1, replacement);
    envelope["ciphertext"] = json!(ciphertext);
    let tampered = envelope.to_string();
    fs::write(&saved, &tampered)?;
    h.fixture.lock().requests.clear();
    let fresh = h.restart();
    assert_eq!(
        fresh.action(json!({ "action": "status" }), ORIGIN).await?["invalid"],
        true
    );
    assert_eq!(
        fresh
            .host("canva-for-turn", json!({ "turn": "probe" }))
            .await?,
        Value::Null
    );
    assert!(
        fresh
            .action(json!({ "action": "check" }), ORIGIN)
            .await
            .is_err()
    );
    assert!(h.fixture.lock().requests.is_empty());
    assert_eq!(fs::read_to_string(&saved)?, tampered);

    h.fixture.lock().token_expired = true;
    assert!(h.action("check").await.is_err());
    assert_eq!(fs::read_to_string(&saved)?, tampered);
    {
        let mut fixture = h.fixture.lock();
        assert!(fixture.requests.iter().any(|request| {
            request.url.path() == "/token"
                && request
                    .form()
                    .get("refresh_token")
                    .is_some_and(|token| token == "private-refresh")
        }));
        fixture.token_expired = false;
        fixture.empty_tools = true;
    }

    h.canva = fresh;
    let credentials = json!({ "client_id": "replacement", "client_secret": "replacement-secret" });
    let unverified = h.begin(Some(credentials.clone())).await?;
    h.canva.callback(&callback(&unverified)).await?;
    assert_eq!(h.action("status").await?["invalid"], true);
    assert_eq!(fs::read_to_string(&saved)?, tampered);

    h.fixture.lock().empty_tools = false;
    let approved = h.begin(Some(credentials.clone())).await?;
    assert_eq!(fs::read_to_string(&saved)?, tampered);
    h.canva.callback(&callback(&approved)).await?;
    assert_eq!(h.action("status").await?["connected"], true);
    let replacement = assert_sealed(
        &saved,
        &["replacement-secret", "private-token", "private-refresh"],
    )?;
    assert_ne!(replacement, tampered.as_bytes());
    let restarted = h.restart();
    assert_eq!(
        restarted.read_saved(&saved)?.unwrap()["clientInformation"],
        credentials
    );
    assert_eq!(
        restarted
            .action(json!({ "action": "check" }), ORIGIN)
            .await?["connected"],
        true
    );
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn verified_codex_connection_replaces_unreadable_saved_record() -> Result<()> {
    let h = Harness::new()?;
    h.connect().await?;
    let saved = h.canva.0.file.as_deref().unwrap();
    let original = fs::read(saved)?;
    h.fixture.lock().requests.clear();

    write_text_mode(
        &h.root.path().join("codex"),
        r#"#!/bin/sh
test "$1" = app-server && test "$2" = --stdio || exit 1
connector=connector_68df33b1a2d081918778431a9cfca8ba
reply() { printf '{"id":%s,"result":%s}\n' "$id" "$1"; }
while IFS= read -r line; do
    id=${line#*'"id":'}
    id=${id%%,*}
    case "$line" in
        *'"method":"initialize"'*) reply '{}' ;;
        *'"method":"config/read"'*) reply '{"config":{}}' ;;
        *'"method":"thread/start"'*) reply '{"thread":{"id":"fixture"}}' ;;
        *'"method":"app/installed"'*) reply '{"apps":[{"id":"'"$connector"'","enabled":true,"callable":true}]}' ;;
        *'"method":"mcpServerStatus/list"'*) reply '{"data":[{"name":"codex_apps","tools":{"canva.read-design":{"name":"canva.read-design","_meta":{"connector_id":"'"$connector"'"}}}}]}' ;;
    esac
done
"#,
        0o700,
    )?;

    let other_store = Store::new(h.root.path().join("Different"))?;
    for rejected in [
        original.as_slice(),
        br#"{"sealed":null,"codex":true}"#,
        b"{",
    ] {
        let other = Canva::build(
            other_store.clone(),
            Some(h.root.path().to_owned()),
            HashMap::from([("PATH".into(), h.root.path().to_string_lossy().into_owned())]),
            http_for(&h.fixture),
        );
        let file = other.0.file.as_deref().unwrap();
        fs::write(file, rejected)?;
        assert_eq!(
            other.action(json!({ "action": "status" }), ORIGIN).await?["invalid"],
            true
        );
        assert_eq!(fs::read(file)?, rejected);

        assert_eq!(
            other.action(json!({ "action": "connect" }), ORIGIN).await?,
            json!({ "connected": true, "codex": true, "redirectUrl": format!("{ORIGIN}/oauth/callback") })
        );
        assert_eq!(fs::read(file)?, br#"{"codex":true}"#);
    }
    assert_eq!(fs::read(saved)?, original);
    assert!(h.fixture.lock().requests.is_empty());
    Ok(())
}

#[tokio::test]
async fn original_settings_file_is_loaded_and_removed_by_disconnect() -> Result<()> {
    let h = Harness::new()?;
    let path = h.store.root.to_string_lossy();
    #[cfg(windows)]
    let ordinary_path = path.strip_prefix(r"\\?\").expect("verbatim local path");
    #[cfg(not(windows))]
    let ordinary_path = path.as_ref();
    let folder = h.root.path().join(".local/state/storybench-next");
    fs::create_dir_all(&folder)?;
    let file = folder.join(format!("canva-{}.json", sha256(ordinary_path.as_bytes())));
    fs::write(&file, br#"{"codex":true}"#)?;

    assert_eq!(h.action("status").await?["connected"], true);
    assert_eq!(h.action("disconnect").await?["connected"], false);
    assert!(!file.exists());
    assert!(h.fixture.lock().requests.is_empty());
    Ok(())
}

#[test]
fn legacy_windows_settings_identity_uses_ordinary_disk_and_unc_paths() {
    for (canonical, expected) in [
        (r"\\?\C:\Users\Søren\Library", r"C:\Users\Søren\Library"),
        (r"\\?\D:\", r"D:\"),
        (r"\\?\UNC\studio\share\Library", r"\\studio\share\Library"),
        (r"\\studio\share\Library", r"\\studio\share\Library"),
    ] {
        assert_eq!(windows_library_identity(canonical), expected);
    }
}
