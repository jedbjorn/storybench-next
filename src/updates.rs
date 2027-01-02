use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use ed25519_dalek::{Signature, VerifyingKey};
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{Value, json};
use storybench_core::PluginResolver;
use tokio::sync::watch;

mod bundle;
mod desktop;

const REPOSITORY: &str = "jedbjorn/storybench-next";
const INDEX: &str = "https://api.github.com/repos/jedbjorn/storybench-next/releases?per_page=100";
const RELEASES: &str = "https://github.com/jedbjorn/storybench-next/releases";
const APP_MANIFEST: &str = "Storybench-update.json";
const MANIFEST_LIMIT: usize = 16_384;
const INDEX_LIMIT: usize = 4_000_000;
const APP_LIMIT: usize = 160_000_000;
const BUNDLE_LIMIT: usize = 16_000_000;
const KEY_SPKI: &str = "MCowBQYDK2VwAyEA7VRCH+/2qm8vqhrx4CVVqw75VLZjKj5EHLvBS3HaZhU=";

static UPDATER: LazyLock<Updater> = LazyLock::new(|| {
    let spki = STANDARD
        .decode(KEY_SPKI)
        .expect("embedded Ed25519 public key");
    let key = VerifyingKey::from_bytes(spki[12..].try_into().expect("Ed25519 SPKI length"))
        .expect("embedded Ed25519 public key");
    Updater::new(
        format!("v{}", env!("CARGO_PKG_VERSION")),
        key,
        Client::new(INDEX, RELEASES),
        desktop::Environment::local(),
        PluginResolver::local(),
    )
});

pub fn managed_installation() -> bool {
    desktop::Environment::local().installer().is_some()
}

pub async fn action_with_busy(
    data: &Value,
    busy: impl Fn() -> bool + Send + Sync,
) -> Result<Value> {
    UPDATER.action(data, busy).await
}

struct Client {
    http: reqwest::Client,
    index: String,
    releases: String,
}

impl Client {
    fn new(index: &str, releases: &str) -> Self {
        Self {
            http: reqwest::Client::new(),
            index: index.into(),
            releases: releases.into(),
        }
    }

    fn details(&self, version: &str) -> String {
        format!("{}/tag/{version}", self.releases)
    }

    fn asset(&self, version: &str, name: &str) -> String {
        format!("{}/download/{version}/{name}", self.releases)
    }

    async fn get(&self, url: &str, limit: usize) -> Result<Vec<u8>> {
        let timeout = if limit > INDEX_LIMIT { 180 } else { 15 };
        let mut response = self
            .http
            .get(url)
            .timeout(Duration::from_secs(timeout))
            .header(reqwest::header::USER_AGENT, "Storybench-Desktop")
            .send()
            .await?;
        ensure!(
            response.status().is_success(),
            "GitHub returned {}. Try again later.",
            response.status().as_u16()
        );
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                chunk.len() <= limit - bytes.len(),
                "Update download exceeded its size limit."
            );
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
}

#[derive(Clone)]
struct Offer {
    version: String,
    hash: String,
    url: String,
}

type CheckResult = std::result::Result<Value, String>;
type PendingCheck = watch::Receiver<Option<CheckResult>>;

#[derive(Default)]
struct State {
    checking: Option<PendingCheck>,
    installing: bool,
    app: Option<Offer>,
    plugins: Option<Offer>,
}

#[derive(Clone)]
struct Updater {
    current: String,
    key: VerifyingKey,
    client: Arc<Client>,
    environment: Arc<desktop::Environment>,
    plugins: Arc<PluginResolver>,
    state: Arc<Mutex<State>>,
}

struct Installing(Arc<Mutex<State>>);

impl Drop for Installing {
    fn drop(&mut self) {
        self.0.lock().installing = false;
    }
}

impl Updater {
    fn new(
        current: String,
        key: VerifyingKey,
        client: Client,
        environment: desktop::Environment,
        plugins: Arc<PluginResolver>,
    ) -> Self {
        Self {
            current,
            key,
            client: Arc::new(client),
            environment: Arc::new(environment),
            plugins,
            state: Arc::default(),
        }
    }

    fn app_version(&self) -> &str {
        &self.current[1..]
    }

    async fn action(&self, data: &Value, busy: impl Fn() -> bool + Send + Sync) -> Result<Value> {
        if data["action"] == "check" {
            return self.check().await;
        }
        let plugins = data["action"] == "install-plugins";
        let (offer, _installing) = {
            let mut state = self.state.lock();
            ensure_idle(&state)?;
            let selected = match data["action"].as_str() {
                Some("install-plugins") => state.plugins.as_ref(),
                Some("install") => state.app.as_ref(),
                _ => None,
            };
            let confirmed = selected.filter(|offer| {
                state.checking.is_none()
                    && data["confirm"].as_bool() == Some(true)
                    && data["version"] == offer.version
            });
            let kind = if plugins { "plugins" } else { "release" };
            let offer = confirmed.cloned().ok_or_else(|| {
                anyhow!("Check for updates and confirm the offered {kind} first.")
            })?;
            state.installing = true;
            (offer, Installing(self.state.clone()))
        };

        if plugins {
            self.install_plugins(offer, busy).await
        } else {
            self.install_app(offer, busy).await
        }
    }

    async fn check(&self) -> Result<Value> {
        let mut pending = {
            let mut state = self.state.lock();
            ensure_idle(&state)?;
            match &state.checking {
                Some(pending) => pending.clone(),
                None => {
                    let (publish, pending) = watch::channel(None);
                    state.checking = Some(pending.clone());
                    state.app = None;
                    state.plugins = None;
                    let updater = self.clone();
                    tokio::spawn(async move {
                        let outcome = updater
                            .load_releases()
                            .await
                            .map_err(|error| error.to_string());
                        let mut state = updater.state.lock();
                        publish.send_replace(Some(outcome));
                        state.checking = None;
                    });
                    pending
                }
            }
        };
        let result = pending.wait_for(Option::is_some).await?;
        result
            .clone()
            .expect("published check result")
            .map_err(anyhow::Error::msg)
    }

    async fn load_releases(&self) -> Result<Value> {
        let bytes = self.client.get(&self.client.index, INDEX_LIMIT).await?;
        let releases: Vec<Value> = serde_json::from_slice(&bytes)?;
        let plugin_status = self.check_plugins(&releases).await;

        let Some(release) = latest_release(&releases, &self.current) else {
            return Ok(json!({ "current": self.current, "plugins": plugin_status }));
        };
        let version = release["tag_name"].as_str().expect("selected release tag");
        let asset = self.environment.platform.asset();
        let mut details = json!({
            "current": self.current,
            "version": version,
            "url": self.client.details(version),
            "windows": self.environment.platform.is_windows(),
            "ready": false,
            "plugins": plugin_status,
        });
        if self.environment.installer().is_some() && has_assets(release, APP_MANIFEST, asset) {
            let offer = self
                .signed_offer(version, APP_MANIFEST, asset, false)
                .await?;
            self.state.lock().app = Some(offer);
            details["ready"] = json!(true);
        }
        Ok(details)
    }

    async fn check_plugins(&self, releases: &[Value]) -> Value {
        let app = self.app_version();
        let installed = self.plugins.version();
        let current = installed.as_deref().unwrap_or("bundled");
        let high_water = bundle::high_water(self.plugins.home(), app);
        let mut details = json!({ "current": current });
        let Some(release) = latest_plugins(releases, app, installed.as_deref(), high_water) else {
            return details;
        };
        let version = release["tag_name"].as_str().expect("selected plugin tag");
        details["version"] = json!(version);
        details["url"] = json!(self.client.details(version));
        details["ready"] = json!(false);
        if !self.environment.resources.join(".git").exists()
            && has_assets(release, bundle::MANIFEST, bundle::ASSET)
        {
            match self
                .signed_offer(version, bundle::MANIFEST, bundle::ASSET, true)
                .await
            {
                Ok(offer) => {
                    self.state.lock().plugins = Some(offer);
                    details["ready"] = json!(true);
                }
                Err(error) => return json!({ "current": current, "error": error.to_string() }),
            }
        }
        details
    }

    async fn signed_offer(
        &self,
        version: &str,
        file: &str,
        asset: &str,
        plugins: bool,
    ) -> Result<Offer> {
        let bytes = self
            .client
            .get(&self.client.asset(version, file), MANIFEST_LIMIT)
            .await?;
        let envelope: Value = serde_json::from_slice(&bytes)?;
        let kind = if plugins { "plugin" } else { "update" };
        let signed = verified_manifest(&envelope, &self.key)
            .ok_or_else(|| anyhow!("Invalid Storybench {kind} signature."))?;
        let signed: Value = serde_json::from_str(signed)?;
        let hash = signed["assets"][asset].as_str().filter(|hash| {
            hash.len() == 64
                && hash
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        });
        if signed["repository"] != REPOSITORY
            || signed["version"] != version
            || (plugins && (signed["kind"] != "plugins" || signed["app"] != self.app_version()))
            || hash.is_none()
        {
            bail!("Invalid Storybench {kind} manifest.");
        }
        Ok(Offer {
            version: version.into(),
            hash: hash.expect("validated asset hash").into(),
            url: self.client.asset(version, asset),
        })
    }

    async fn install_app(&self, offer: Offer, busy: impl Fn() -> bool) -> Result<Value> {
        let install = self
            .environment
            .installer()
            .context("Reopen the current installed app before updating.")?;
        ensure!(!busy(), "Finish active work before updating.");
        let bytes = self.client.get(&offer.url, APP_LIMIT).await?;
        ensure!(
            storybench_core::sha256(&bytes) == offer.hash,
            "Update checksum mismatch. The download was discarded."
        );
        ensure!(!busy(), "Finish active work before updating.");
        install.run(bytes, &offer).await?;
        self.state.lock().app = None;
        Ok(json!({
            "installed": offer.version,
            "windows": self.environment.platform.is_windows(),
        }))
    }

    async fn install_plugins(&self, offer: Offer, busy: impl Fn() -> bool) -> Result<Value> {
        ensure!(!busy(), "Finish active work before updating plugins.");
        let bytes = self.client.get(&offer.url, BUNDLE_LIMIT).await?;
        ensure!(
            storybench_core::sha256(&bytes) == offer.hash,
            "Plugin checksum mismatch. The download was discarded."
        );
        let version = offer.version.clone();
        let files = tokio::task::spawn_blocking(move || bundle::read(&bytes, &version)).await??;
        ensure!(!busy(), "Finish active work before updating plugins.");
        bundle::install(&self.plugins, &files, &offer.version)?;
        self.state.lock().plugins = None;
        Ok(json!({ "plugins": offer.version }))
    }
}

fn ensure_idle(state: &State) -> Result<()> {
    if state.installing {
        return Err(storybench_core::error(
            409,
            "An update is already in progress.",
        ));
    }
    Ok(())
}

fn has_assets(release: &Value, manifest: &str, asset: &str) -> bool {
    release["assets"].as_array().is_some_and(|assets| {
        [manifest, asset]
            .iter()
            .all(|name| assets.iter().any(|asset| asset["name"] == *name))
    })
}

fn verified_manifest<'a>(envelope: &'a Value, key: &VerifyingKey) -> Option<&'a str> {
    let manifest = envelope["manifest"].as_str()?;
    let signature = Signature::from_slice(&decode_base64(envelope["signature"].as_str()?)).ok()?;
    key.verify_strict(manifest.as_bytes(), &signature).ok()?;
    Some(manifest)
}

// Node's Buffer accepts unpadded and URL-safe base64, skipping other characters.
fn decode_base64(text: &str) -> Vec<u8> {
    if let Ok(bytes) = STANDARD.decode(text) {
        return bytes;
    }
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = Vec::with_capacity(text.len() / 4 * 3);
    let mut bits = 0;
    let mut value = 0u16;
    for byte in text.bytes().take_while(|byte| *byte != b'=') {
        let byte = match byte {
            b'-' => b'+',
            b'_' => b'/',
            byte => byte,
        };
        if let Some(position) = ALPHABET.iter().position(|candidate| *candidate == byte) {
            value = (value << 6) | position as u16;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                result.push((value >> bits) as u8);
            }
        }
    }
    result
}

fn app_tag(tag: &str) -> Option<[u32; 4]> {
    static TAG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^v(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})(?:-alpha\.(0|[1-9][0-9]{0,7}))?$")
            .expect("application tag pattern")
    });
    let groups = TAG.captures(tag)?;
    Some([
        groups[1].parse().ok()?,
        groups[2].parse().ok()?,
        groups[3].parse().ok()?,
        groups
            .get(4)
            .map_or(Some(u32::MAX), |alpha| alpha.as_str().parse().ok())?,
    ])
}

fn latest_release<'a>(releases: &'a [Value], current: &str) -> Option<&'a Value> {
    let installed = app_tag(current)?;
    let alpha = installed[3] != u32::MAX;
    releases
        .iter()
        .rev()
        .filter(|release| !truthy(&release["draft"]))
        .filter_map(|release| Some((release, app_tag(release["tag_name"].as_str()?)?)))
        .filter(|(release, version)| {
            *version > installed
                && (alpha || (!truthy(&release["prerelease"]) && version[3] == u32::MAX))
        })
        .max_by_key(|(_, version)| *version)
        .map(|(release, _)| release)
}

fn latest_plugins<'a>(
    releases: &'a [Value],
    app: &str,
    installed: Option<&str>,
    high_water: u64,
) -> Option<&'a Value> {
    let active = installed
        .and_then(bundle::tag)
        .map_or(0, |(_, revision)| revision);
    releases
        .iter()
        .rev()
        .filter(|release| !truthy(&release["draft"]) && !truthy(&release["prerelease"]))
        .filter_map(|release| {
            let (target, revision) = bundle::tag(release["tag_name"].as_str()?)?;
            (target == app && revision > active && revision >= high_water)
                .then_some((release, revision))
        })
        .max_by_key(|(_, revision)| *revision)
        .map(|(release, _)| release)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

#[cfg(test)]
mod tests;
