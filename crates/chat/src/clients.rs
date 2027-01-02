use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use std::{env, process::Stdio};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

pub fn mcp_config(root: &Path, project: &str, review: &Value) -> Value {
    let mut args = vec![
        "mcp".to_string(),
        "--root".into(),
        std::path::absolute(root)
            .unwrap_or_else(|_| root.into())
            .to_string_lossy()
            .into_owned(),
    ];
    if !project.is_empty() {
        args.extend(["--project".into(), project.into()])
    }
    if review.yes() {
        args.extend([
            "--surface".into(),
            URL_SAFE_NO_PAD.encode(review.to_string()),
        ])
    }
    let mut cfg =
        json!({"command":env::current_exe().unwrap_or_else(|_|"storybench".into()),"args":args});
    if cfg!(windows)
        && let Ok(v) = env::var("CHROMIUM")
    {
        cfg["env"] = json!({"CHROMIUM":v})
    }
    cfg
}

pub fn agent_env() -> Env {
    let mut vars = storybench_core::runtime_env();
    for key in [
        "CLAUDECODE",
        "CLAUDE_CODE_ENTRYPOINT",
        "CODEX_THREAD_ID",
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
        "OPENCODE_PID",
        "PWD",
        "OLDPWD",
        "STORYBENCH_WORKER",
        "STORYBENCH_ASK",
        "STORYBENCH_CHAT_MODE",
        "STORYBENCH_CHAT_PAGE",
        "STORYBENCH_CANVA",
        "STORYBENCH_ARC",
        "STORYBENCH_ARC_DRAFT",
        "STORYBENCH_ARC_TRANSCRIPT",
        "STORYBENCH_ARC_BRIEF",
        "STORYBENCH_GLANCE",
        "STORYBENCH_ITERATION_STAGE",
        "STORYBENCH_ITERATION",
        "STORYBENCH_TURN",
    ] {
        vars.remove(key);
    }
    let mut paths: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "macos")]
    for prefix in if cfg!(target_arch = "x86_64") {
        ["/usr/local", "/opt/homebrew"]
    } else {
        ["/opt/homebrew", "/usr/local"]
    } {
        for sub in ["opt/python@3.14/libexec/bin", "bin"] {
            paths.push(Path::new(prefix).join(sub))
        }
    }
    for path in env::split_paths(vars.get("PATH").map_or("", String::as_str)) {
        if path.is_absolute() {
            unique(&mut paths, path)
        }
    }
    if let Some(home) = env::home_dir() {
        for sub in [
            ".local/bin",
            ".opencode/bin",
            ".bun/bin",
            ".npm-global/bin",
            ".volta/bin",
            ".nvm/current/bin",
        ] {
            unique(&mut paths, home.join(sub))
        }
    }
    #[cfg(windows)]
    for (key, sub) in [
        ("APPDATA", "npm"),
        ("LOCALAPPDATA", "Programs/OpenAI/Codex/bin"),
        ("LOCALAPPDATA", "Microsoft/WinGet/Links"),
    ] {
        if let Some(base) = storybench_core::windows_env_value(&vars, key).filter(|b| !b.is_empty())
        {
            unique(&mut paths, Path::new(&base).join(sub))
        }
    }
    paths.retain(|p| p.is_absolute());
    if let Ok(joined) = env::join_paths(paths) {
        vars.insert("PATH".into(), joined.to_string_lossy().into_owned());
    }
    vars
}

#[cfg(windows)]
fn client_path(dir: &Path, id: &str) -> Option<PathBuf> {
    let native = dir.join(format!("{id}.exe"));
    if native.is_file() {
        return Some(native);
    }
    let (arch, machine) = if cfg!(target_arch = "aarch64") {
        ("arm64", "aarch64")
    } else {
        ("x64", "x86_64")
    };
    let mut candidates = vec![];
    match id {
        "codex" => {
            let name = format!("@openai/codex-win32-{arch}");
            for base in [
                format!("{name}/vendor"),
                format!("@openai/codex/node_modules/{name}/vendor"),
                "@openai/codex/vendor".to_owned(),
            ] {
                for sub in ["bin", "codex"] {
                    candidates.push(format!("{base}/{machine}-pc-windows-msvc/{sub}/codex.exe"))
                }
            }
        }
        "claude" => {
            let name = format!("@anthropic-ai/claude-code-win32-{arch}");
            candidates.extend([
                "@anthropic-ai/claude-code/bin/claude.exe".into(),
                format!("{name}/claude.exe"),
                format!("@anthropic-ai/claude-code/node_modules/{name}/claude.exe"),
            ]);
        }
        _ => {
            let name = format!("opencode-windows-{arch}/bin/opencode.exe");
            candidates.extend([name.clone(), format!("opencode-ai/node_modules/{name}")]);
        }
    }
    candidates
        .into_iter()
        .map(|p| dir.join("node_modules").join(p))
        .find(|p| p.is_file())
}
#[cfg(unix)]
fn client_path(dir: &Path, id: &str) -> Option<PathBuf> {
    let file = dir.join(id);
    storybench_core::executable(&file).then_some(file)
}

pub fn discover(env: &Env) -> Vec<Value> {
    let path = env
        .iter()
        .find(|(k, _)| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case("PATH")
            } else {
                *k == "PATH"
            }
        })
        .map(|(_, v)| v.as_str())
        .unwrap_or_default();
    [
        ("codex", "Codex"),
        ("claude", "Claude Code"),
        ("opencode", "OpenCode"),
    ]
    .into_iter()
    .map(|(id, name)| {
        let mut item = json!({"id":id,"name":name});
        if let Some(file) = env::split_paths(path)
            .filter(|p| p.is_absolute())
            .find_map(|dir| client_path(&dir, id))
        {
            item["executable"] = json!(file)
        }
        item
    })
    .collect()
}
pub(super) fn valid_model(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.starts_with('-')
            && s.chars().count() <= 160
            && !s.chars().any(|c| js_whitespace(c) || c.is_ascii_control())
    })
}
pub(super) fn valid_effort(v: &Value) -> bool {
    valid_model(v) && len(v.s()) <= 64
}

fn stamp(file: &Path) -> Result<String> {
    let path = file.canonicalize()?;
    let meta = path.metadata()?;
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(windows)]
    let (dev, ino) = {
        let identity = storybench_core::windows_file::file_identity(&path)?;
        (identity.dev, identity.ino)
    };
    let ns = meta
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)?
        .as_nanos();
    Ok(sha256(format!(
        "{};{dev};{ino};{};{ns}",
        path.display(),
        meta.len()
    )))
}

#[derive(Clone)]
pub(super) struct Launcher {
    pub executable: PathBuf,
    pub cwd: PathBuf,
    pub env: Env,
}
impl Launcher {
    pub fn command(&self) -> Command {
        let mut cmd = Command::new(&self.executable);
        cmd.env_clear()
            .envs(&self.env)
            .env("PWD", &self.cwd)
            .current_dir(&self.cwd)
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        cmd
    }
    async fn exec(&self, args: &[&str], limit: u64) -> Result<String> {
        async fn read_stream(stream: impl AsyncRead + Unpin) -> Result<Vec<u8>> {
            let mut bytes = vec![];
            stream.take(512001).read_to_end(&mut bytes).await?;
            require(bytes.len() <= 512000, "CLI command failed.")?;
            Ok(bytes)
        }
        let mut child = self
            .command()
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let result = timeout(Duration::from_secs(limit), async {
            let (stdout, stderr, status) =
                tokio::try_join!(read_stream(stdout), read_stream(stderr), async {
                    Ok::<_, anyhow::Error>(child.wait().await?)
                })?;
            require(status.success(), "CLI command failed.")?;
            Ok(format!(
                "{}\n{}",
                String::from_utf8_lossy(&stdout),
                String::from_utf8_lossy(&stderr)
            ))
        })
        .await;
        if !matches!(result, Ok(Ok(_))) {
            let _ = child.kill().await;
        }
        result?
    }
    pub(super) async fn catalog(&self, id: &str, limit: Duration) -> Value {
        // Keep the account result even if the remaining catalog requests time out.
        let mut sign_in_required = false;
        let mut info =
            match timeout(limit, providers::models(id, self, &mut sign_in_required)).await {
                Ok(Ok(info)) => info,
                Err(_) if id == "opencode" => json!({
                    "models": [],
                    "error": "OpenCode took too long to list models. Refresh to try again."
                }),
                // Only the adapter's own notices can appear in the catalog.
                Ok(Err(_)) | Err(_) => Value::Null,
            };
        if sign_in_required {
            info["signInRequired"] = json!(true);
        }
        info
    }
    async fn version(&self) -> Option<String> {
        let text = self.exec(&["--version"], 10).await.ok()?;
        Some(
            Regex::new(r"\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?)")
                .unwrap()
                .captures(&text)?[1]
                .to_owned(),
        )
    }
    async fn update_verb(&self, id: &str) -> Option<&'static str> {
        if cfg!(windows)
            && self
                .executable
                .iter()
                .any(|c| c.eq_ignore_ascii_case("node_modules"))
        {
            return None;
        }
        let verb = if id == "opencode" {
            "upgrade"
        } else {
            "update"
        };
        let help = self.exec(&["--help"], 10).await.ok()?;
        if !Regex::new(&format!(r"(?m)^\s*(?:{id}\s+)?{verb}(?:\s|\||,)"))
            .ok()?
            .is_match(&help)
        {
            return None;
        }
        let detail = self.exec(&[verb, "--help"], 10).await.ok()?.to_lowercase();
        (detail.contains("upgrade") || detail.contains("update")).then_some(verb)
    }
}

#[derive(Default)]
struct Catalog {
    at: i64,
    value: Value,
}
#[derive(Default)]
pub(super) struct QuotaCache {
    pub start: i64,
    pub until: i64,
    pub rows: Vec<Value>,
}
type Cache<T> = Mutex<HashMap<String, Arc<tokio::sync::Mutex<T>>>>;
pub(super) fn cache<T: Default>(map: &Cache<T>, key: &str) -> Arc<tokio::sync::Mutex<T>> {
    map.lock().entry(key.into()).or_default().clone()
}
pub(super) struct Clients {
    pub env: Env,
    pub home: PathBuf,
    catalogs: Cache<Catalog>,
    pub windows: Cache<QuotaCache>,
    updating: Mutex<HashSet<String>>,
}
impl Clients {
    pub fn new(home: PathBuf, env: Env) -> Self {
        Self {
            env,
            home,
            catalogs: Default::default(),
            windows: Default::default(),
            updating: Default::default(),
        }
    }
    pub fn busy(&self, provider: Option<&str>) -> bool {
        let items = self.updating.lock();
        provider.map_or_else(|| !items.is_empty(), |id| items.contains(id))
    }
    pub fn invalidate_opencode_models(&self) {
        // Detach the slot itself. An in-flight lookup can still finish for its
        // caller, but it cannot put the old model list back into the cache.
        self.catalogs.lock().remove("opencode");
    }
    pub fn launcher(&self, client: &Value) -> Launcher {
        Launcher {
            executable: client["executable"].s().into(),
            cwd: self.home.clone(),
            env: self.env.clone(),
        }
    }
    pub async fn inspect(&self, client: &Value, refresh: bool) -> Result<Value> {
        let limit = Duration::from_secs(if client["id"] == "opencode" { 60 } else { 20 });
        self.inspect_with_limit(client, refresh, limit).await
    }

    async fn inspect_with_limit(
        &self,
        client: &Value,
        refresh: bool,
        limit: Duration,
    ) -> Result<Value> {
        let id = client["id"].s();
        check(
            !self.busy(Some(id)),
            "Update in progress. Try again shortly.",
            409,
        )?;
        let launcher = self.launcher(client);
        let fingerprint = stamp(&launcher.executable)?;
        let slot = cache(&self.catalogs, id);
        let mut last = slot.lock().await;
        if !refresh && last.value["stamp"] == fingerprint && ms() - last.at < 60000 {
            return Ok(last.value.clone());
        }
        let at = ms();
        let (version, verb, info) = tokio::join!(
            launcher.version(),
            launcher.update_verb(id),
            launcher.catalog(id, limit)
        );
        let mut models = vec![];
        for item in info["models"]
            .rows()
            .iter()
            .filter(|v| v["id"].yes() && valid_model(&v["id"]))
        {
            let efforts: Vec<_> = item["efforts"]
                .rows()
                .iter()
                .filter(|v| v.yes() && valid_effort(v))
                .collect();
            let name = if item["name"].yes() {
                item["name"].s()
            } else {
                item["id"].s()
            };
            let mut model = json!({"id":item["id"],"name":head(name,200),"default":item["default"].yes(),"efforts":efforts});
            if valid_effort(&item["defaultEffort"]) {
                model["defaultEffort"] = item["defaultEffort"].clone()
            }
            models.push(model)
        }
        let mut result =
            json!({"id":id,"executable":launcher.executable,"stamp":fingerprint,"models":models});
        if let Some(version) = version {
            result["version"] = json!(version);
            result.set("update", json!(verb))
        }
        if info["signInRequired"].yes() {
            result["signInRequired"] = json!(true)
        }
        if info["error"].yes() {
            result["error"] = json!(head(info["error"].s(), 240))
        }
        *last = Catalog {
            at,
            value: result.clone(),
        };
        Ok(result)
    }
    pub async fn update(&self, client: &Value, expected: &Value) -> Result<Value> {
        let id = client["id"].s();
        let slot = cache(&self.catalogs, id);
        let mut last = slot.lock().await;
        let current = &last.value;
        check(
            current["stamp"] == *expected && ms() - last.at < 300000,
            "Refresh the CLI details before updating.",
            409,
        )?;
        let launcher = self.launcher(client);
        check(
            current["update"].yes()
                && current["executable"] == client["executable"]
                && stamp(&launcher.executable)? == expected.s()
                && self.updating.lock().insert(id.to_owned()),
            "CLI changed. Refresh its details first.",
            409,
        )?;
        struct Finish<'a>(&'a Clients, &'a str);
        impl Drop for Finish<'_> {
            fn drop(&mut self) {
                self.0.updating.lock().remove(self.1);
                self.0.catalogs.lock().remove(self.1);
            }
        }
        let finish = Finish(self, id);
        let result = launcher.exec(&[current["update"].s()], 180).await;
        let prev = current["version"].clone();
        *last = Catalog::default();
        drop(finish);
        require(
            result.is_ok(),
            "The CLI updater did not finish. Check your installation or update through its package manager, then refresh.",
        )?;
        let mut out = json!({"previous":prev});
        out.set("version", json!(launcher.version().await));
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn opencode_catalog_deadline_reports_timeout_without_managed_keys() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir()?;
        let executable = home.path().join("opencode");
        fs::write(
            &executable,
            r#"#!/bin/sh
[ "$1" = serve ] || exit 1
printf 'private startup detail\n'
exec /bin/sleep 20
"#,
        )?;
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700))?;
        let clients = Clients::new(home.path().to_owned(), Env::new());
        let client = json!({"id":"opencode", "executable":executable});
        let catalog = clients
            .inspect_with_limit(&client, false, Duration::from_millis(250))
            .await?;
        assert_eq!(catalog["models"], json!([]));
        assert_eq!(
            catalog["error"],
            "OpenCode took too long to list models. Refresh to try again."
        );
        assert!(!catalog.has("signInRequired"));
        assert!(!home.path().join(".local").exists());
        assert_eq!(clients.inspect(&client, false).await?, catalog);
        Ok(())
    }

    #[tokio::test]
    async fn opencode_catalog_reports_a_sanitized_proxy_startup_failure() -> Result<()> {
        let home = tempfile::tempdir()?;
        let executable = home.path().join("opencode");
        fs::write(&executable, b"")?;
        let vault = home.path().join(".local/state/storybench-next");
        fs::create_dir_all(&vault)?;
        fs::write(vault.join("opencode-keys-v1.json"), "private vault detail")?;
        let clients = Clients::new(home.path().to_owned(), Env::new());
        let client = json!({"id":"opencode", "executable":executable});
        let catalog = clients.inspect(&client, false).await?;
        assert_eq!(catalog["models"], json!([]));
        assert_eq!(
            catalog["error"],
            "Could not start the OpenCode key proxy. Check the saved OpenCode keys."
        );
        assert!(!catalog.has("signInRequired"));
        assert!(!catalog.to_string().contains("private vault detail"));
        Ok(())
    }

    #[tokio::test]
    async fn managed_key_changes_detach_only_opencode_discovery() -> Result<()> {
        struct Local;
        #[async_trait::async_trait]
        impl crate::Host for Local {
            async fn call(&self, _: &str, _: Value) -> Result<Value> {
                panic!("managing provider keys must not start an agent")
            }
        }
        let home = tempfile::tempdir()?;
        let chat = crate::Chat::with_env(
            Store::new(home.path().join("Library"))?,
            home.path().to_owned(),
            Arc::new(Local),
            Env::new(),
        );
        let models = &chat.0.clients.catalogs;
        let codex = cache(models, "codex");
        let first = cache(models, "opencode");
        let _pending = first.lock().await;
        let public = json!({"provider":"ollama-cloud","baseUrl":"https://ollama.com/v1"});
        let mut supplied = public.clone();
        supplied["key"] = json!("synthetic-only-key");
        let saved = chat.opencode_keys(supplied).await?;
        assert_eq!(saved, json!({"keys":[public]}));
        let second = cache(models, "opencode");
        assert!(!Arc::ptr_eq(&first, &second));
        assert_eq!(chat.opencode_keys(json!({})).await?, saved);
        assert!(Arc::ptr_eq(&second, &cache(models, "opencode")));
        let removed = chat
            .opencode_keys(json!({"provider":"ollama-cloud","remove":true}))
            .await?;
        assert_eq!(removed, json!({"keys":[]}));
        assert!(!Arc::ptr_eq(&second, &cache(models, "opencode")));
        assert!(Arc::ptr_eq(&codex, &cache(models, "codex")));
        Ok(())
    }

    #[test]
    fn replacement_preserving_size_and_mtime_invalidates_stamp() {
        let home = tempfile::tempdir().unwrap();
        let executable = home.path().join("client");
        let replacement = home.path().join("replacement");
        fs::write(&executable, "A").unwrap();
        fs::write(&replacement, "B").unwrap();
        let modified = executable.metadata().unwrap().modified().unwrap();
        fs::File::options()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        let before = stamp(&executable).unwrap();
        fs::rename(&executable, home.path().join("old")).unwrap();
        fs::rename(&replacement, &executable).unwrap();
        assert_eq!(executable.metadata().unwrap().modified().unwrap(), modified);
        assert_ne!(stamp(&executable).unwrap(), before);
    }

    #[cfg(unix)]
    #[test]
    fn discovery_skips_a_client_that_the_owner_cannot_execute() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let first = home.path().join("first");
        let second = home.path().join("second");
        for (dir, mode) in [(&first, 0o001), (&second, 0o700)] {
            fs::create_dir(dir).unwrap();
            let client = dir.join("codex");
            fs::write(&client, "#!/bin/sh\n").unwrap();
            fs::set_permissions(client, fs::Permissions::from_mode(mode)).unwrap();
        }
        let paths = env::join_paths([&first, &second])
            .unwrap()
            .into_string()
            .unwrap();
        let candidates = discover(&Env::from([("PATH".into(), paths)]));
        // A privileged account may be able to execute either file.
        let expected = if storybench_core::executable(&first.join("codex")) {
            first
        } else {
            second
        };
        assert_eq!(candidates[0]["executable"], json!(expected.join("codex")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn command_stops_verbose_children_at_either_stream_limit() {
        let home = tempfile::tempdir().unwrap();
        let launcher = Launcher {
            executable: "/bin/sh".into(),
            cwd: home.path().into(),
            env: Env::new(),
        };
        for fd in ["1", "2"] {
            let cmd = format!("while :; do printf '%4096s' x >&{fd}; done");
            let result = timeout(Duration::from_secs(5), launcher.exec(&["-c", &cmd], 180))
                .await
                .unwrap();
            assert_eq!(result.unwrap_err().to_string(), "CLI command failed.");
        }
        let cmd = "printf '%512000s' x; printf '%512000s' y >&2";
        assert_eq!(launcher.exec(&["-c", cmd], 5).await.unwrap().len(), 1024001);
    }
}
