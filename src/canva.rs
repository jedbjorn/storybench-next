//! Library-scoped Canva connection and lead-turn operations.
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow, ensure};
use parking_lot::Mutex;
use serde_json::{Value, json};
use storybench_core::{error, read_json, sealed, sha256, status, uuid, write_text_mode};
use storybench_store::Store;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

#[path = "canva/board.rs"]
mod board;
#[path = "canva/http.rs"]
mod http;
#[path = "canva/mcp.rs"]
mod mcp;
#[path = "canva/oauth.rs"]
mod oauth;
#[path = "canva/page.rs"]
mod page;
#[path = "canva/schema.rs"]
mod schema;

#[cfg(test)]
#[path = "canva/tests.rs"]
mod tests;

use http::Http;

const EDITING_TOOLS: &[&str] = &[
    "search",
    "fetch",
    "search-designs",
    "search-folders",
    "list-folder-items",
    "list-comments",
    "create-folder",
    "move-item-to-folder",
    "resolve-shortlink",
    "get-assets",
    "list-brand-kits",
    "read-design",
    "get-design-pages",
    "get-design-thumbnails",
    "get-design-edit-link",
    "upload-asset-from-url",
    "export-design",
    "copy-design",
    "merge-designs",
    "edit-design",
    "start-editing-transaction",
    "perform-editing-operations",
    "commit-editing-transaction",
    "cancel-editing-transaction",
    "request-edit-review",
    "search-brand-templates",
    "get-brand-template-dataset",
    "get-design-dataset",
    "create-design-from-brand-template",
    "autofill-design",
    "get-design-tool-job",
];
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const TOOL_TIMEOUT: Duration = Duration::from_secs(100);
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(600);
const SIGN_IN_FAILED: &str =
    "Could not start Canva sign-in. Check your connection or use a Canva developer app below.";
const UNAVAILABLE: &str = "Canva is unavailable for this turn.";

#[derive(Clone)]
pub struct Canva(Arc<Inner>);

struct Inner {
    store: Store,
    home: Option<PathBuf>,
    file: Option<PathBuf>,
    seal_purpose: String,
    http: Http,
    env: HashMap<String, String>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    session: Option<Arc<Session>>,
    pending: Option<Attempt>,
    message: Option<&'static str>,
    turns: HashMap<String, Arc<Turn>>,
}

struct Session {
    state: Mutex<SessionState>,
    cancel: CancellationToken,
}

struct SessionState {
    data: Arc<Value>,
    refresh: Option<watch::Receiver<Option<bool>>>,
}

struct Attempt {
    id: String,
    used: bool,
    verification: Option<Verification>,
    cancel: CancellationToken,
}

#[derive(Clone)]
struct Verification {
    custom: bool,
    client: Value,
    redirect: String,
    verifier: String,
    expires: Instant,
}

struct Turn {
    id: Value,
    project: String,
    session: Arc<Session>,
    cancel: CancellationToken,
    pages: Mutex<Vec<String>>,
}

#[derive(Clone, Copy)]
struct CallCancellation<'a> {
    turn: &'a CancellationToken,
    request: &'a CancellationToken,
}

impl CallCancellation<'_> {
    fn is_cancelled(self) -> bool {
        self.turn.is_cancelled() || self.request.is_cancelled()
    }

    fn check(self) -> Result<()> {
        ensure!(!self.is_cancelled(), "Canva request stopped.");
        Ok(())
    }

    async fn cancelled(self) {
        tokio::select! {
            _ = self.turn.cancelled() => {}
            _ = self.request.cancelled() => {}
        }
    }
}

impl Session {
    fn new(data: Value) -> Self {
        Self {
            state: Mutex::new(SessionState {
                data: Arc::new(data),
                refresh: None,
            }),
            cancel: CancellationToken::new(),
        }
    }

    fn data(&self) -> Arc<Value> {
        self.state.lock().data.clone()
    }
}

impl State {
    fn clear_attempt(&mut self) {
        if let Some(attempt) = self.pending.take() {
            attempt.cancel.cancel();
        }
    }

    fn clear_session(&mut self) {
        if let Some(session) = self.session.take() {
            session.cancel.cancel();
        }
        self.turns.clear();
    }
}

impl Turn {
    fn new(id: Value, project: String, session: Arc<Session>) -> Self {
        Self {
            id,
            project,
            cancel: session.cancel.child_token(),
            session,
            pages: Mutex::default(),
        }
    }
}

impl Canva {
    #[allow(dead_code, reason = "Desktop callers may use the current account home")]
    pub fn new(store: Store) -> Self {
        Self::build(
            store,
            std::env::home_dir(),
            storybench_chat::agent_env(),
            Http::default(),
        )
    }

    pub fn with_home(store: Store, home: PathBuf) -> Self {
        Self::build(
            store,
            Some(home),
            storybench_chat::agent_env(),
            Http::default(),
        )
    }

    fn build(
        store: Store,
        home: Option<PathBuf>,
        env: HashMap<String, String>,
        http: Http,
    ) -> Self {
        let root = store.root.to_string_lossy();
        #[cfg(windows)]
        let root = windows_library_identity(&root);
        let library = sha256(root.as_bytes());
        let file = home.as_deref().map(|path| {
            path.join(".local/state/storybench-next")
                .join(format!("canva-{library}.json"))
        });
        Self(Arc::new(Inner {
            store,
            home,
            file,
            seal_purpose: format!("canva:{library}"),
            http,
            env,
            state: Mutex::default(),
        }))
    }

    pub async fn action(&self, data: Value, url: &str) -> Result<Value> {
        let fields = data.as_object().ok_or_else(invalid_setup)?;
        let action = text(&data["action"]);
        let redirect = format!("{url}/oauth/callback");
        match action {
            "connect"
                if fields.len() == 1
                    || (fields.len() == 2 && fields.contains_key("credentials")) =>
            {
                let credentials = data.get("credentials").map(valid_credentials).transpose()?;
                return self.begin(redirect, credentials).await;
            }
            "disconnect" | "check" | "status" if fields.len() == 1 => {}
            _ => return Err(invalid_setup()),
        }

        if action == "check" {
            let session = self
                .load(&mut self.0.state.lock())
                .ok()
                .flatten()
                .ok_or_else(|| anyhow!("Connect Canva first."))?;
            let turn = Turn::new(Value::Null, String::new(), session.clone());
            self.call(&turn, &Value::Null, CancellationToken::new(), PROBE_TIMEOUT)
                .await?;
            let mut state = self.0.state.lock();
            if state
                .session
                .as_ref()
                .is_some_and(|active| Arc::ptr_eq(active, &session))
            {
                state.message = Some("");
            }
        }

        let mut state = self.0.state.lock();
        if action == "disconnect" {
            if let Some(file) = &self.0.file {
                match fs::remove_file(file) {
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                    result => result?,
                }
            }
            state.clear_attempt();
            state.clear_session();
            state.message = Some("");
        }

        match self.load(&mut state) {
            Ok(session) => {
                let mut result = json!({ "connected": session.is_some(), "redirectUrl": redirect });
                if session.is_some_and(|session| session.data()["codex"] == true) {
                    result["codex"] = json!(true);
                }
                if let Some(message) = state.message {
                    result["message"] = json!(message);
                }
                Ok(result)
            }
            Err(_) => Ok(json!({
                "connected": false,
                "invalid": true,
                "redirectUrl": redirect,
                "message": "Cannot read the saved Canva connection. Disconnect and try again."
            })),
        }
    }

    pub async fn callback(&self, params: &Value) -> Result<()> {
        let (id, verified, cancel) = {
            let mut state = self.0.state.lock();
            let attempt = state
                .pending
                .as_mut()
                .filter(|attempt| {
                    !attempt.used
                        && params["state"] == attempt.id
                        && attempt
                            .verification
                            .as_ref()
                            .is_some_and(|v| v.expires > Instant::now())
                })
                .ok_or_else(|| {
                    error(
                        403,
                        "Invalid or expired Canva sign-in. Return to MCP setup and try again.",
                    )
                })?;
            attempt.used = true;
            if text(&params["code"]).is_empty() || params.get("error").is_some() {
                state.message = Some("Canva sign-in was cancelled or denied.");
                state.clear_attempt();
                return Ok(());
            }
            (
                attempt.id.clone(),
                attempt.verification.clone().expect("verified attempt"),
                attempt.cancel.clone(),
            )
        };

        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Ok(()),
            result = async {
                let tokens = oauth::exchange(
                    &self.0.http, verified.custom, &verified.client,
                    text(&params["code"]), &verified.verifier, &verified.redirect,
                ).await?;
                let data = json!({ "custom": verified.custom, "clientInformation": verified.client, "tokens": tokens });
                tokio::time::timeout(PROBE_TIMEOUT, mcp::remote(&self.0.http, &data, &Value::Null)).await??;
                Ok::<Value, anyhow::Error>(data)
            } => result,
        };
        let mut state = self.0.state.lock();
        if same_attempt(&state, &id)
            && result
                .and_then(|data| self.connected(&mut state, data))
                .is_err()
        {
            state.message = Some(
                "Could not verify access to Canva tools. Check your account and app permissions, then reconnect.",
            );
            state.clear_attempt();
        }
        Ok(())
    }

    pub async fn host(&self, op: &str, data: Value) -> Result<Value> {
        self.host_with_cancel(op, data, CancellationToken::new())
            .await
    }

    pub async fn host_with_cancel(
        &self,
        op: &str,
        data: Value,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let id = &data["turn"];
        let connection = text(&data["connection"]);
        match op {
            "canva-for-turn" => {
                let mut state = self.0.state.lock();
                let Some(session) = self.load(&mut state).ok().flatten() else {
                    return Ok(Value::Null);
                };
                let project = text(&data["projectId"]).to_owned();
                let turn = Arc::new(Turn::new(id.clone(), project, session));
                let connection = uuid();
                state.turns.insert(connection.clone(), turn);
                Ok(json!(connection))
            }
            "canva-end-turn" => {
                let mut state = self.0.state.lock();
                if state
                    .turns
                    .get(connection)
                    .is_some_and(|turn| turn.id == *id)
                    && let Some(turn) = state.turns.remove(connection)
                {
                    turn.cancel.cancel();
                }
                Ok(Value::Null)
            }
            "canva" => {
                let turn = self
                    .0
                    .state
                    .lock()
                    .turns
                    .get(connection)
                    .cloned()
                    .filter(|turn| turn.id == *id && data["input"]["projectId"] == turn.project)
                    .ok_or_else(|| error(403, UNAVAILABLE))?;
                self.call(&turn, &data["input"], cancel, TOOL_TIMEOUT).await
            }
            _ => Err(anyhow!("Unknown Canva host operation.")),
        }
    }

    async fn call(
        &self,
        turn: &Turn,
        input: &Value,
        request: CancellationToken,
        timeout: Duration,
    ) -> Result<Value> {
        let cancel = CallCancellation {
            turn: &turn.cancel,
            request: &request,
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(anyhow!("Canva request stopped.")),
            result = tokio::time::timeout(timeout, self.route(turn, input, cancel)) => result,
        };
        result.unwrap_or_else(|_| Err(request_failed(input)))
    }

    async fn route(
        &self,
        turn: &Turn,
        input: &Value,
        cancel: CallCancellation<'_>,
    ) -> Result<Value> {
        let parameters = &input["parameters"];
        let operation = text(&input["operation"]);
        ensure!(
            !present(parameters) || !operation.is_empty(),
            "Choose a Canva operation."
        );
        match operation {
            "attach-thumbnail-board" => board::attach(self, turn, parameters, cancel).await,
            "save-page" => {
                if !present(parameters) {
                    return Ok(page::save_schema());
                }
                let url = page::page_url(turn, &parameters["url"])?;
                page::save(
                    &self.0.http,
                    &self.0.store,
                    &turn.project,
                    &parameters["name"],
                    &url,
                    cancel,
                )
                .await
            }
            "upload-artwork" => {
                if !present(parameters) {
                    return Ok(page::upload_schema());
                }
                let bytes =
                    page::artwork(&self.0.store, &turn.project, &parameters["fileId"]).await?;
                let result = self.execute(turn, &json!({
                    "operation": "create-upload-url",
                    "parameters": { "user_intent": "Upload an approved image layer for native Canva editing." }
                }), cancel).await?;
                cancel.check()?;
                page::upload(&self.0.http, &result, bytes).await
            }
            name if !name.is_empty() && !EDITING_TOOLS.contains(&name) => Ok(json!({
                "error": "Unsupported Canva operation. Use copy-design and native edits without Canva AI or document imports."
            })),
            _ => self.execute(turn, input, cancel).await,
        }
    }

    async fn execute(
        &self,
        turn: &Turn,
        input: &Value,
        cancel: CallCancellation<'_>,
    ) -> Result<Value> {
        let session = &turn.session;
        let data = session.data();
        let http = &self.0.http;
        let result = if data["codex"] == true {
            self.local(input).await
        } else {
            match mcp::remote(http, &data, input).await {
                Err(err) if status(&err) == 401 && present(&data["tokens"]["refresh_token"]) => {
                    async {
                        self.refresh(session, &data).await?;
                        cancel.check()?;
                        mcp::remote(http, &session.data(), input).await
                    }
                    .await
                }
                result => result,
            }
        };
        let mut result = result.map_err(|_| request_failed(input))?;
        cancel.check()?;
        if text(&input["operation"]).is_empty() {
            let list = result.as_array().ok_or_else(|| request_failed(input))?;
            let mut tools: Vec<Value> = list
                .iter()
                .filter(|name| EDITING_TOOLS.contains(&text(name)))
                .cloned()
                .collect();
            for (name, alias) in [
                ("create-upload-url", "upload-artwork"),
                ("read-design", "attach-thumbnail-board"),
            ] {
                if list.iter().any(|value| value == name) {
                    tools.push(json!(alias));
                }
            }
            tools.push(json!("save-page"));
            return Ok(Value::Array(tools));
        }
        if present(&input["parameters"]) {
            page::replace_refs(&mut result, turn);
        }
        Ok(result)
    }

    async fn local(&self, input: &Value) -> Result<Value> {
        let executable = storybench_chat::discover(&self.0.env)
            .into_iter()
            .find(|client| client["id"] == "codex")
            .and_then(|client| client["executable"].as_str().map(PathBuf::from))
            .ok_or_else(|| anyhow!("Install Codex to use this connection."))?;
        let home = self
            .0
            .home
            .as_deref()
            .ok_or_else(|| anyhow!("Canva settings folder unavailable."))?;
        storybench_chat::codex_canva(&executable, &self.0.env, home, input).await
    }

    async fn begin(&self, redirect: String, credentials: Option<Value>) -> Result<Value> {
        let id = uuid();
        let cancel = CancellationToken::new();
        {
            let mut state = self.0.state.lock();
            state.clear_attempt();
            state.pending = Some(Attempt {
                id: id.clone(),
                used: false,
                verification: None,
                cancel: cancel.clone(),
            });
            state.message = Some("");
        }

        let custom = credentials.is_some();
        if !custom {
            let result = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(anyhow!("Sign-in superseded.")),
                result = tokio::time::timeout(PROBE_TIMEOUT, self.local(&Value::Null)) => result.ok().and_then(Result::ok),
            };
            let mut state = self.0.state.lock();
            ensure!(same_attempt(&state, &id), "Sign-in superseded.");
            if result
                .as_ref()
                .and_then(Value::as_array)
                .is_some_and(|tools| !tools.is_empty())
            {
                self.connected(&mut state, json!({ "codex": true }))?;
                return Ok(json!({ "connected": true, "codex": true, "redirectUrl": redirect }));
            }
        }

        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(anyhow!(SIGN_IN_FAILED)),
            result = async {
                let client = match credentials {
                    Some(credentials) => credentials,
                    None => oauth::register(&self.0.http, &redirect).await?,
                };
                let (url, verifier) = oauth::authorize(custom, &client, &redirect, &id)?;
                Ok::<_, anyhow::Error>((url, Verification {
                    custom, client, redirect, verifier, expires: Instant::now() + SIGN_IN_TIMEOUT,
                }))
            } => result,
        };

        let mut state = self.0.state.lock();
        if let Some(attempt) = state.pending.as_mut().filter(|attempt| attempt.id == id) {
            if let Ok((url, verified)) = result {
                attempt.verification = Some(verified);
                return Ok(json!({ "authorizationUrl": url.as_str() }));
            }
            state.clear_attempt();
        }
        Err(anyhow!(SIGN_IN_FAILED))
    }

    async fn refresh(&self, session: &Arc<Session>, previous: &Arc<Value>) -> Result<()> {
        let mut receiver = {
            let mut state = session.state.lock();
            if !Arc::ptr_eq(&state.data, previous) {
                return Ok(());
            }
            if let Some(receiver) = &state.refresh {
                receiver.clone()
            } else {
                let (sender, receiver) = watch::channel(None);
                state.refresh = Some(receiver.clone());
                let canva = self.clone();
                let session = session.clone();
                let previous = previous.clone();
                tokio::spawn(async move {
                    let refreshed = tokio::select! {
                        biased;
                        _ = session.cancel.cancelled() => None,
                        result = oauth::refresh(&canva.0.http, &previous) => result.ok(),
                    };
                    let active = canva.0.state.lock();
                    let mut state = session.state.lock();
                    let success = refreshed.is_some_and(|new_data| {
                        if !active
                            .session
                            .as_ref()
                            .is_some_and(|current| Arc::ptr_eq(current, &session))
                            || session.cancel.is_cancelled()
                            || canva.save_refreshed(&new_data).is_err()
                        {
                            return false;
                        }
                        state.data = Arc::new(new_data);
                        true
                    });
                    sender.send_replace(Some(success));
                    state.refresh = None;
                });
                receiver
            }
        };
        let result = receiver.wait_for(Option::is_some).await?;
        ensure!(
            *result == Some(true),
            "Could not refresh the Canva connection."
        );
        Ok(())
    }

    fn load(&self, state: &mut State) -> Result<Option<Arc<Session>>> {
        if let Some(session) = &state.session {
            return Ok(Some(session.clone()));
        }
        let Some(data) = self.read_saved(self.settings_file()?)? else {
            return Ok(None);
        };
        let session = Arc::new(Session::new(data));
        state.session = Some(session.clone());
        Ok(Some(session))
    }

    fn read_saved(&self, file: &Path) -> Result<Option<Value>> {
        let data = match read_json(file) {
            Ok(data) => data,
            Err(err)
                if err
                    .downcast_ref::<io::Error>()
                    .is_some_and(|err| err.kind() == io::ErrorKind::NotFound) =>
            {
                return Ok(None);
            }
            Err(_) => return Err(unreadable_connection()),
        };
        let data = if data.get("sealed").is_some() {
            let home = self.0.home.as_deref().expect("Canva settings home");
            let secret = sealed::open(home, &self.0.seal_purpose, &data)
                .map_err(|_| unreadable_connection())?;
            serde_json::from_slice(secret.as_bytes()).map_err(|_| unreadable_connection())?
        } else {
            data
        };
        ensure!(
            data["codex"] == true
                || (!text(&data["tokens"]["access_token"]).is_empty()
                    && !text(&data["clientInformation"]["client_id"]).is_empty()),
            "Invalid Canva settings."
        );
        Ok(Some(data))
    }

    fn connected(&self, state: &mut State, data: Value) -> Result<()> {
        self.save(self.settings_file()?, &data)?;
        state.clear_session();
        state.session = Some(Arc::new(Session::new(data)));
        state.clear_attempt();
        state.message = Some("");
        Ok(())
    }

    fn settings_file(&self) -> Result<&Path> {
        self.0
            .file
            .as_deref()
            .ok_or_else(|| anyhow!("Canva settings folder unavailable."))
    }

    fn save_refreshed(&self, data: &Value) -> Result<()> {
        // A cached session can outlive a damaged or transplanted settings file.
        let file = self.settings_file()?;
        self.read_saved(file)?;
        self.save(file, data)
    }

    fn save(&self, file: &Path, data: &Value) -> Result<()> {
        let record = if *data == json!({ "codex": true }) {
            data.to_string()
        } else {
            let home = self.0.home.as_deref().expect("Canva settings home");
            sealed::seal(home, &self.0.seal_purpose, &serde_json::to_vec(data)?)?.to_string()
        };
        let folder = file
            .parent()
            .expect("Canva settings path includes a directory");
        let mut create = fs::DirBuilder::new();
        create.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            create.mode(0o700);
        }
        create.create(folder)?;
        ensure!(
            fs::symlink_metadata(folder)?.is_dir(),
            "Invalid settings folder."
        );
        write_text_mode(file, &record, 0o600)
    }
}

#[cfg(any(windows, test))]
fn windows_library_identity(path: &str) -> std::borrow::Cow<'_, str> {
    // Node's realpathSync.native exposes ordinary DOS and UNC paths. Rust's
    // canonicalize retains their extended-length prefixes on Windows.
    if let Some(network) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{network}").into();
    }
    if let Some(disk) = path.strip_prefix(r"\\?\")
        && let [drive, b':', b'\\', ..] = disk.as_bytes()
        && drive.is_ascii_alphabetic()
    {
        return disk.into();
    }
    path.into()
}

fn same_attempt(state: &State, id: &str) -> bool {
    state
        .pending
        .as_ref()
        .is_some_and(|attempt| attempt.id == id)
}

fn invalid_setup() -> anyhow::Error {
    anyhow!("Invalid Canva setup request.")
}

fn unreadable_connection() -> anyhow::Error {
    anyhow!("Could not read the saved Canva connection.")
}

fn valid_credentials(value: &Value) -> Result<Value> {
    let valid = |field, limit| {
        value[field]
            .as_str()
            .map(|value| value.trim_matches(js_whitespace))
            .filter(|value| !value.is_empty() && value.encode_utf16().count() <= limit)
            .ok_or_else(invalid_setup)
    };
    let id = valid("client_id", 256)?;
    let secret = valid("client_secret", 1024)?;
    ensure!(
        value.as_object().is_some_and(|fields| fields.len() == 2),
        "Invalid Canva setup request."
    );
    Ok(json!({ "client_id": id, "client_secret": secret }))
}

fn request_failed(input: &Value) -> anyhow::Error {
    if present(&input["parameters"]) {
        anyhow!(
            "Could not confirm the Canva result. Check Canva before retrying to avoid duplicate changes."
        )
    } else {
        anyhow!("Canva request failed. Check the connection in Connect agents → MCP setup.")
    }
}

fn js_whitespace(ch: char) -> bool {
    (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}'
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn present(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}
