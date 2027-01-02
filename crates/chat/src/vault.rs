//! Optional managed OpenCode keys, scoped to the server's login home.
//! The whole index is encrypted. Each key inside it is separately sealed so
//! listing providers never opens a key and a launch cannot retarget one.
use crate::{Json, clients, private_dir, require};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fs, io, path::Path};
use storybench_core::{error, link_count, locked, read_json, sealed, status, write_text_mode};
use url::Url;
use zeroize::Zeroizing;

const STATE: &str = ".local/state/storybench-next";
const FILE: &str = "opencode-keys-v1.json";
const INDEX: &str = "opencode:index:v1";

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Entry {
    pub provider: String,
    pub kind: String,
    pub base_url: String,
    pub models: Vec<String>,
}

impl Entry {
    fn same_target(&self, other: &Self) -> bool {
        self.provider == other.provider
            && self.kind == other.kind
            && self.base_url == other.base_url
    }

    fn binding(&self) -> String {
        format!(
            "opencode:key:v1\0{}\0{}\0{}",
            self.provider, self.kind, self.base_url
        )
    }
}

#[derive(Deserialize, Serialize)]
struct Record {
    entry: Entry,
    envelope: Value,
}

pub(crate) struct Secret(sealed::Secret);

impl Secret {
    pub(crate) fn expose(&self) -> &str {
        std::str::from_utf8(self.0.as_bytes()).expect("validated OpenCode key")
    }
}

fn unavailable() -> anyhow::Error {
    error(500, "Could not access the saved OpenCode keys.")
}

// Match the desktop settings directory without creating it on discovery.
fn check_directory(home: &Path) -> Result<()> {
    let mut path = home.to_owned();
    for part in Path::new(STATE) {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(info) if info.is_dir() => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => break,
            _ => return Err(unavailable()),
        }
    }
    Ok(())
}

fn load(home: &Path) -> Result<Vec<Record>> {
    if !home.is_absolute() {
        return Err(unavailable());
    }
    let file = home.join(STATE).join(FILE);
    // A concurrent last removal can unlink the file between stat and read.
    let read = || {
        if link_count(&file)? != 1 {
            return Err(unavailable());
        }
        check_directory(home)?;
        read_json(&file)
    };
    let envelope = match read() {
        Ok(value) => value,
        Err(e) if status(&e) == 404 => return Ok(Vec::new()),
        Err(_) => return Err(unavailable()),
    };
    let index = sealed::open(home, INDEX, &envelope).map_err(|_| unavailable())?;
    serde_json::from_slice(index.as_bytes()).map_err(|_| unavailable())
}

pub(crate) fn entries(home: &Path) -> Result<Vec<Entry>> {
    Ok(load(home)?.into_iter().map(|record| record.entry).collect())
}

/// Only the local proxy needs plaintext. Look up the current envelope by
/// provider and authenticate against the *launch's* kind and target.
pub(crate) fn resolve(home: &Path, entry: &Entry) -> Result<Secret> {
    let record = load(home)?
        .into_iter()
        .find(|r| r.entry.same_target(entry))
        .ok_or_else(unavailable)?;
    let secret =
        sealed::open(home, &entry.binding(), &record.envelope).map_err(|_| unavailable())?;
    std::str::from_utf8(secret.as_bytes()).map_err(|_| unavailable())?;
    Ok(Secret(secret))
}

fn target(raw: &str, key: &str) -> Result<String> {
    const INVALID: &str = "Use an HTTP or HTTPS base URL without credentials, query or fragment.";
    let raw = raw.trim();
    let url = Url::parse(raw).map_err(|_| error(400, INVALID))?;
    let authority = raw
        .split_once("://")
        .and_then(|(_, rest)| rest.split('/').next());
    let base = url.as_str().trim_end_matches('/');
    require(
        matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && authority.is_some_and(|host| !host.is_empty() && !host.contains('@'))
            && !raw.chars().any(|c| c.is_whitespace() || c.is_control())
            && !raw.contains(['\\', '{', '}'])
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && !raw.contains(key)
            && !base.contains(key),
        INVALID,
    )?;
    Ok(base.to_owned())
}

fn entry(data: &Value, provider: &str, key: &str) -> Result<Entry> {
    require(
        !key.is_empty() && key.bytes().all(|b| b.is_ascii_graphic()),
        "Enter an OpenCode API key without whitespace.",
    )?;
    require(
        !provider.contains(key),
        "Use a provider ID without the API key.",
    )?;
    let kind = if provider == "ollama-cloud" {
        "ollama-cloud"
    } else {
        "openai-compatible"
    };
    require(
        data.get("kind").is_none_or(|value| value == kind),
        "Invalid OpenCode provider kind.",
    )?;
    let base_url = target(data["baseUrl"].s(), key)?;
    let mut models = Vec::new();
    if let Some(list) = data.get("models") {
        const INVALID: &str = "Use an array of OpenCode model IDs.";
        for model in list.as_array().ok_or_else(|| error(400, INVALID))? {
            let id = model.s();
            require(
                !id.is_empty() && clients::valid_model(model) && !id.contains(key),
                INVALID,
            )?;
            crate::unique(&mut models, id.to_owned());
        }
    }
    Ok(Entry {
        provider: provider.to_owned(),
        kind: kind.to_owned(),
        base_url,
        models,
    })
}

fn public(records: &[Record]) -> Value {
    let keys: Vec<_> = records
        .iter()
        .map(|r| {
            json!({
                "provider": r.entry.provider, "baseUrl": r.entry.base_url,
            })
        })
        .collect();
    json!({ "keys": keys })
}

/// Settings API. An empty object lists public metadata. Save with provider,
/// baseUrl and write-only key, or delete with provider and remove=true.
pub fn action(home: &Path, mut data: Value) -> Result<Value> {
    if data.fields(&[]) {
        return Ok(public(&load(home)?));
    }
    let key = match data.get_mut("key").map(Value::take) {
        Some(Value::String(key)) => Some(Zeroizing::new(key)),
        None => None,
        _ => return Err(error(400, "Enter an OpenCode API key.")),
    };
    let provider = data["provider"].s().trim();
    require(
        provider
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
            && provider
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')),
        "Enter an OpenCode provider ID without a model.",
    )?;
    let change = match (data.get("remove"), key.as_deref()) {
        (Some(Value::Bool(true)), None) => None,
        (None | Some(Value::Bool(false)), Some(key)) => {
            let key = key.trim();
            Some((entry(&data, provider, key)?, key))
        }
        _ => return Err(error(400, "Supply an API key or remove the saved key.")),
    };

    if !home.is_absolute() {
        return Err(unavailable());
    }
    let dir = home.join(STATE);
    let file = dir.join(FILE);
    if change.is_none() && !file.try_exists().map_err(|_| unavailable())? {
        return Ok(json!({"keys":[]}));
    }
    check_directory(home)?;
    private_dir(&dir).map_err(|_| unavailable())?;
    locked(&dir.join("opencode-keys.lock"), || {
        let mut records = load(home)?;
        let previous = records
            .iter()
            .position(|r| r.entry.provider == provider)
            .map(|index| records.remove(index));
        if let Some((mut entry, key)) = change {
            // A key-only rotation from the settings form omits model IDs.
            if !data.has("models")
                && let Some(old) = previous
                && old.entry.same_target(&entry)
            {
                if old.entry.models.iter().any(|id| id.contains(key)) {
                    return Err(unavailable());
                }
                entry.models = old.entry.models;
            }
            let envelope = sealed::seal(home, &entry.binding(), key.as_bytes())?;
            records.push(Record { entry, envelope });
            records.sort_by(|a, b| a.entry.provider.cmp(&b.entry.provider));
        } else if previous.is_none() {
            return Ok(public(&records));
        }
        if records.is_empty() {
            fs::remove_file(&file)?;
        } else {
            let index = sealed::seal(home, INDEX, &serde_json::to_vec(&records)?)?;
            write_text_mode(&file, &index.to_string(), 0o600)?;
        }
        Ok(public(&records))
    })
    .map_err(|_| unavailable())
}

#[cfg(test)]
mod tests;
