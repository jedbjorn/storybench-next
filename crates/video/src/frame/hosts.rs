use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{Method, StatusCode, header};
use axum::response::Response;
use futures_util::StreamExt;
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde_json::{Value, json};
use storybench_core::{Result, checked_path, deck_source, error, verify_deck};
use storybench_store::{Store, html_folder, is_html_asset};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use super::{extension, rows, send_file, streaming::encode_component};

const BRIDGE: &str = include_str!("deck-bridge.js");
const MAX_SESSIONS: usize = 128;

#[derive(Clone)]
pub struct PreviewHosts {
    pub deck_origin: String,
    pub html_origin: String,
    deck: PreviewHost,
    html: PreviewHost,
}

impl PreviewHosts {
    pub async fn start(store: Store, url: &str) -> Result<Self> {
        let deck = PreviewHost::start(store.clone(), Some(url)).await?;
        let html = PreviewHost::start(store, Some(url)).await?;
        Ok(Self {
            deck_origin: deck.origin().to_owned(),
            html_origin: html.origin().to_owned(),
            deck,
            html,
        })
    }

    pub async fn deck(&self, id: &str, file_id: &str) -> Result<Value> {
        Ok(json!({"url": self.deck.open_deck(id, file_id).await?}))
    }

    pub async fn html(&self, id: &str, file_id: &str) -> Result<Value> {
        Ok(json!({"url": self.html.open_html(id, file_id).await?}))
    }

    pub fn close(&self) {
        self.deck.listener.close();
        self.html.listener.close();
    }
}

struct DeckSession {
    relative: String,
    scripts: HashMap<String, String>,
    allowed: HashSet<String>,
}

struct HtmlSession {
    project: String,
    folder: PathBuf,
    files: HashMap<String, String>,
}

enum Session {
    Deck(DeckSession),
    Html(HtmlSession),
}

struct HostState {
    store: Store,
    origin: String,
    base_url: Url,
    parent: Option<String>,
    sessions: Mutex<IndexMap<String, Arc<Session>>>,
    cancel: CancellationToken,
}

struct Listener {
    state: Arc<HostState>,
}

impl Listener {
    fn close(&self) {
        self.state.cancel.cancel();
        self.state.sessions.lock().clear();
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.close();
    }
}

#[derive(Clone)]
pub(super) struct PreviewHost {
    listener: Arc<Listener>,
}

impl PreviewHost {
    pub(super) async fn start(store: Store, parent: Option<&str>) -> Result<Self> {
        let socket = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let origin = format!("http://{}", socket.local_addr()?);
        let state = Arc::new(HostState {
            base_url: Url::parse(&origin)?,
            origin,
            store,
            parent: parent.map(str::to_owned),
            sessions: Mutex::default(),
            cancel: CancellationToken::new(),
        });
        let app = axum::Router::new()
            .fallback(serve)
            .with_state(state.clone());
        let cancel = state.cancel.clone();
        tokio::spawn(async move {
            let _ = axum::serve(socket, app)
                .with_graceful_shutdown(cancel.cancelled_owned())
                .await;
        });
        Ok(Self {
            listener: Arc::new(Listener { state }),
        })
    }

    pub(super) fn origin(&self) -> &str {
        &self.listener.state.origin
    }

    fn register(&self, session: Session, name: &str) -> Result<String> {
        // Tokens are scoped to a single manifest snapshot on this loopback origin.
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let state = &self.listener.state;
        let mut sessions = state.sessions.lock();
        if state.cancel.is_cancelled() {
            return Err(unavailable());
        }
        if sessions.len() >= MAX_SESSIONS {
            sessions.shift_remove_index(0);
        }
        sessions.insert(token.clone(), Arc::new(session));
        Ok(format!(
            "{}/{token}/{}",
            state.origin,
            encode_component(name, false)
        ))
    }

    pub(super) async fn open_deck(&self, id: &str, file_id: &str) -> Result<String> {
        let state = self.listener.state.clone();
        let (id, file_id) = (id.to_owned(), file_id.to_owned());
        let session = tokio::task::spawn_blocking(move || -> Result<_> {
            let project = state.store.get(&id)?;
            let verified = verify_deck(&state.store.root, &project, &file_id)?;
            let mut scripts: HashMap<String, String> =
                serde_json::from_value(verified["scripts"].clone())?;
            if let Some(parent) = &state.parent {
                let script = BRIDGE.replacen(
                    "'__STORYBENCH_ORIGIN__'",
                    &serde_json::to_string(parent)?,
                    1,
                );
                scripts.insert("storybench-bridge.js".into(), script);
            }
            Ok(DeckSession {
                relative: verified["relative"]
                    .as_str()
                    .ok_or_else(unavailable)?
                    .to_owned(),
                allowed: serde_json::from_value(verified["allowed"].clone())?,
                scripts,
            })
        })
        .await??;
        self.register(Session::Deck(session), "index.html")
    }

    async fn open_html(&self, id: &str, file_id: &str) -> Result<String> {
        let store = self.listener.state.store.clone();
        let (id, file_id) = (id.to_owned(), file_id.to_owned());
        let (session, name) = tokio::task::spawn_blocking(move || -> Result<_> {
            let project = store.get(&id)?;
            let project_files = rows(&project["files"]);
            let entry = project_files
                .iter()
                .find(|file| file["id"] == file_id && is_html_asset(file))
                .ok_or_else(|| error(404, "Choose an HTML asset."))?;
            let name = entry["name"].as_str().ok_or_else(unavailable)?.to_owned();
            let relative = entry["path"].as_str().ok_or_else(unavailable)?;
            let (folder, _) = relative.rsplit_once('/').unwrap_or(("", relative));
            let folder = store
                .root
                .join(project["folder"].as_str().ok_or_else(unavailable)?)
                .join(folder);
            let mut files = HashMap::from([(name.clone(), file_id)]);
            if let Some(bundle) = html_folder(entry) {
                let prefix = format!("{bundle}/");
                for file in project_files {
                    if let Some(path) = file["path"]
                        .as_str()
                        .and_then(|path| path.strip_prefix(&prefix))
                        && let Some(file_id) = file["id"].as_str()
                    {
                        files.insert(path.to_owned(), file_id.to_owned());
                    }
                }
            }
            Ok((
                HtmlSession {
                    project: id,
                    folder,
                    files,
                },
                name,
            ))
        })
        .await??;
        self.register(Session::Html(session), &name)
    }
}

fn unavailable() -> anyhow::Error {
    error(404, "Unavailable")
}

fn decode_path(value: &str) -> Option<String> {
    let mut decoded = Vec::with_capacity(value.len());
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        let byte = if byte == b'%' {
            let high = (bytes.next()? as char).to_digit(16)?;
            let low = (bytes.next()? as char).to_digit(16)?;
            ((high << 4) + low) as u8
        } else {
            byte
        };
        decoded.push(byte);
    }
    String::from_utf8(decoded).ok()
}

enum DeckBody {
    Script(String),
    Page(Vec<u8>),
    Resource(PathBuf),
}

fn deck_body(state: &HostState, deck: &DeckSession, name: &str) -> Result<DeckBody> {
    let base = checked_path(&state.store.root, &deck.relative)?;
    if let Some(script) = deck.scripts.get(name) {
        return Ok(DeckBody::Script(script.clone()));
    }
    if matches!(name, "index.html" | "presenter.html") {
        let bytes = deck_source(&base, name)?;
        let bytes = if name == "index.html" && state.parent.is_some() {
            String::from_utf8_lossy(&bytes)
                .replacen(
                    "</head>",
                    "<script defer src=\"storybench-bridge.js\"></script></head>",
                    1,
                )
                .into_bytes()
        } else {
            bytes
        };
        return Ok(DeckBody::Page(bytes));
    }
    if !deck.allowed.contains(name)
        || !matches!(
            extension(Path::new(name)).as_str(),
            "css"
                | "png"
                | "jpg"
                | "jpeg"
                | "webp"
                | "gif"
                | "svg"
                | "avif"
                | "mp4"
                | "mov"
                | "m4v"
                | "webm"
                | "mp3"
                | "ogg"
                | "wav"
                | "m4a"
                | "vtt"
                | "woff"
                | "woff2"
                | "otf"
                | "ttf"
        )
    {
        return Err(unavailable());
    }
    let file = checked_path(&base, name)?;
    if !file.symlink_metadata()?.is_file() {
        return Err(unavailable());
    }
    Ok(DeckBody::Resource(file))
}

async fn read_resource(state: Arc<HostState>, req: Request) -> Result<Response> {
    let head = req.method() == Method::HEAD;
    let authority = &state.origin["http://".len()..];
    if !(head || req.method() == Method::GET)
        || req
            .headers()
            .get(header::HOST)
            .and_then(|host| host.to_str().ok())
            != Some(authority)
    {
        return Err(unavailable());
    }
    let uri = req.uri().path_and_query().map_or("/", |path| path.as_str());
    let url = state.base_url.join(uri)?;
    if url.origin() != state.base_url.origin()
        || req.uri().authority().is_some_and(|target| {
            target.as_str() != authority || req.uri().scheme_str() != Some("http")
        })
    {
        return Err(unavailable());
    }
    let (token, encoded_name) = url
        .path()
        .strip_prefix('/')
        .and_then(|path| path.split_once('/'))
        .ok_or_else(unavailable)?;
    let name = decode_path(encoded_name).ok_or_else(unavailable)?;
    let session = state
        .sessions
        .lock()
        .get(token)
        .cloned()
        .ok_or_else(unavailable)?;
    let mut response;
    let policy = match session.as_ref() {
        Session::Deck(_) => {
            let store = state.clone();
            let resource_name = name.clone();
            let body = tokio::task::spawn_blocking(move || {
                let Session::Deck(deck) = session.as_ref() else {
                    unreachable!()
                };
                deck_body(&store, deck, &resource_name)
            })
            .await??;
            response = match body {
                DeckBody::Resource(file) => {
                    send_file(&file, req.headers(), head, false, false).await?
                }
                DeckBody::Script(script) => Response::builder()
                    .header(header::CONTENT_TYPE, "text/javascript")
                    .body(if head {
                        Body::empty()
                    } else {
                        Body::from(script)
                    })?,
                DeckBody::Page(bytes) => Response::builder()
                    .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                    .body(if head {
                        Body::empty()
                    } else {
                        Body::from(bytes)
                    })?,
            };
            response
                .headers_mut()
                .insert("cross-origin-resource-policy", "same-site".parse()?);
            if matches!(name.as_str(), "index.html" | "presenter.html") {
                format!(
                    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors {}",
                    state.parent.as_deref().unwrap_or("'none'")
                )
            } else {
                "default-src 'none'; sandbox; frame-ancestors 'none'".to_owned()
            }
        }
        Session::Html(html) => {
            let id = html.files.get(&name).cloned().ok_or_else(unavailable)?;
            let project = html.project.clone();
            let expected = html.folder.join(name);
            let store = state.store.clone();
            let file = tokio::task::spawn_blocking(move || -> Result<_> {
                let file = store.path(&project, &id)?;
                if file != expected {
                    return Err(unavailable());
                }
                Ok(file)
            })
            .await??;
            response = send_file(&file, req.headers(), head, false, false).await?;
            response
                .headers_mut()
                .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, "null".parse()?);
            let scope = format!("{}/{token}/", state.origin);
            let parent = state.parent.as_deref().unwrap_or("'none'");
            format!(
                "sandbox allow-scripts; default-src 'none'; script-src {scope} 'unsafe-inline' 'wasm-unsafe-eval' blob: data:; style-src {scope} 'unsafe-inline' data:; img-src {scope} data: blob:; media-src {scope} data: blob:; font-src {scope} data:; connect-src {scope} data: blob:; worker-src blob:; base-uri {scope}; form-action 'none'; frame-ancestors {parent}"
            )
        }
    };
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_SECURITY_POLICY, policy.parse()?);
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse()?);
    headers.insert(header::CACHE_CONTROL, "no-store".parse()?);
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse()?);
    headers.insert("x-dns-prefetch-control", "off".parse()?);
    Ok(response)
}

async fn serve(State(state): State<Arc<HostState>>, req: Request) -> Response {
    let cancel = state.cancel.clone();
    tokio::select! {
        _ = cancel.cancelled() => {}
        result = read_resource(state, req) => {
            if let Ok(response) = result {
                let (parts, body) = response.into_parts();
                let stream = body.into_data_stream().take_until(cancel.cancelled_owned());
                return Response::from_parts(parts, Body::from_stream(stream));
            }
        }
    }
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Body::empty())
        .unwrap()
}
