use std::{
    io::{self, Cursor, Read},
    time::Duration,
};

use anyhow::{Result, anyhow, ensure};
use reqwest::{Method, Url, header};
use serde_json::{Value, json};
use storybench_core::{checked_path, file_name};
use storybench_store::Store;
use tokio::io::AsyncReadExt;

use super::{
    CallCancellation, Turn,
    http::{Http, https_host},
    present, text,
};

const HOSTS: &[&str] = &[
    "media.canva.com",
    "export-download.canva.com",
    "download.canva.com",
];
const MAX_BYTES: usize = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) fn replace_refs(result: &mut Value, turn: &Turn) {
    fn replace(value: &mut Value, pages: &mut Vec<String>) {
        match value {
            Value::String(url) if signed_url(url) => {
                pages.push(std::mem::take(url));
                *url = format!("canva-page-{}", pages.len());
            }
            Value::Array(values) => values.iter_mut().for_each(|item| replace(item, pages)),
            Value::Object(values) => values.values_mut().for_each(|item| replace(item, pages)),
            _ => {}
        }
    }

    fn signed_url(value: &str) -> bool {
        let Some((scheme, rest)) = value.split_once("://") else {
            return false;
        };
        let Some((host, _)) = rest.split_once('/') else {
            return false;
        };
        scheme.eq_ignore_ascii_case("https")
            && HOSTS.iter().any(|name| host.eq_ignore_ascii_case(name))
    }

    let mut pages = turn.pages.lock();
    replace(result, &mut pages);
    if let Some(content) = result.get_mut("content").and_then(Value::as_array_mut) {
        for item in content {
            if item["type"] == "text"
                && let Some(text) = item["text"].as_str()
                && let Ok(mut parsed) = serde_json::from_str(text)
            {
                replace(&mut parsed, &mut pages);
                item["text"] = json!(parsed.to_string());
            }
        }
    }
}

pub(super) fn page_url(turn: &Turn, reference: &Value) -> Result<String> {
    let index = text(reference)
        .strip_prefix("canva-page-")
        .and_then(|index| {
            let number = index.parse::<usize>().ok()?;
            (index == number.to_string()).then_some(number)
        })
        .and_then(|index| index.checked_sub(1));
    index
        .and_then(|index| turn.pages.lock().get(index).cloned())
        .ok_or_else(|| anyhow!("Choose a page returned by Canva in this turn."))
}

pub(super) fn save_schema() -> Value {
    json!({
        "description": "Save one returned Canva image in Assets. Supply url (canva-page-... from this turn) and a fresh name.",
        "inputSchema": {
            "type": "object",
            "properties": { "url": { "type": "string" }, "name": { "type": "string" } },
            "required": ["url", "name"]
        }
    })
}

pub(super) fn upload_schema() -> Value {
    json!({
        "description": "Upload a single approved PNG, JPEG or WebP layer from Assets to Canva. Returns mediaId for native editing.",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "properties": { "fileId": { "type": "string" } },
            "required": ["fileId"]
        }
    })
}

pub(super) async fn save(
    http: &Http,
    store: &Store,
    project_id: &str,
    name: &Value,
    url: &str,
    cancel: CallCancellation<'_>,
) -> Result<Value> {
    let name = file_name(text(name))?;
    let stem = match name.rsplit_once('.') {
        Some((stem, ext)) if known_image_extension(ext) => stem,
        _ => name,
    };
    let bytes = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(anyhow!("Canva page download stopped.")),
        response = tokio::time::timeout(DOWNLOAD_TIMEOUT, download(http, url)) => match response {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(_)) => return Err(anyhow!("Could not download the Canva page. Use a fresh Canva image URL up to 20 MiB.")),
            Err(_) => return Err(anyhow!("Canva page download stopped.")),
        }
    };
    let name = format!("{stem}{}", image_extension(&bytes)?);
    ensure!(!cancel.is_cancelled(), "Canva page download stopped.");
    let asset = store.add_file(
        project_id,
        &json!({ "kind": "asset", "name": name }),
        DownloadReader {
            bytes: Cursor::new(bytes),
            cancel,
        },
        "agent",
    )?;
    Ok(json!({ "path": asset["path"], "id": asset["id"] }))
}

struct DownloadReader<'a> {
    bytes: Cursor<Vec<u8>>,
    cancel: CallCancellation<'a>,
}

impl Read for DownloadReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.cancel.is_cancelled() {
            return Err(io::Error::other("Canva page download stopped."));
        }
        Read::read(&mut self.bytes, buffer)
    }
}

async fn download(http: &Http, source: &str) -> Result<Vec<u8>> {
    let mut url = Url::parse(source)?;
    for _ in 0..=3 {
        ensure!(
            HOSTS.iter().any(|host| https_host(&url, host)),
            "Invalid Canva page URL."
        );
        let mut response = http.send(http.request(Method::GET, url.clone())?).await?;
        if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            let location = response
                .headers()
                .get(header::LOCATION)
                .ok_or_else(|| anyhow!("Missing Canva page redirect."))?;
            url = url.join(location.to_str()?)?;
            continue;
        }
        ensure!(
            response.status() == 200
                && response
                    .headers()
                    .get(header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.parse::<u64>().ok())
                    .is_none_or(|length| length <= MAX_BYTES as u64),
            "Invalid Canva page response."
        );
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                chunk.len() <= MAX_BYTES - bytes.len(),
                "Canva page too large."
            );
            bytes.extend_from_slice(&chunk);
        }
        return Ok(bytes);
    }
    Err(anyhow!("Too many Canva page redirects."))
}

pub(super) async fn artwork(store: &Store, project_id: &str, file_id: &Value) -> Result<Vec<u8>> {
    let project = store.get(project_id)?;
    let file = project["files"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|file| file["id"].as_str().is_some_and(|id| file_id == id));
    let image = file
        .filter(|file| {
            file["kind"] == "asset"
                && !present(&file["missing"])
                && text(&file["path"]).starts_with("Assets/")
                && text(&file["name"])
                    .rsplit_once('.')
                    .is_some_and(|(_, ext)| known_image_extension(ext))
        })
        .ok_or_else(|| anyhow!("Choose an approved image from Assets."))?;
    let path = checked_path(&store.project_folder(project_id)?, text(&image["path"]))?;
    let stat = tokio::fs::symlink_metadata(&path).await?;
    ensure!(
        stat.is_file() && stat.len() <= MAX_BYTES as u64,
        "Choose an image up to 20 MiB."
    );
    let file = tokio::fs::File::open(path).await?;
    let mut bytes = Vec::with_capacity(stat.len() as usize);
    file.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    ensure!(bytes.len() <= MAX_BYTES, "Choose an image up to 20 MiB.");
    image_extension(&bytes)?;
    Ok(bytes)
}

pub(super) async fn upload(http: &Http, result: &Value, bytes: Vec<u8>) -> Result<Value> {
    send_artwork(http, result, bytes).await.map_err(|_| {
        anyhow!("Could not confirm the Canva artwork upload. Check existing media before retrying.")
    })
}

async fn send_artwork(http: &Http, result: &Value, bytes: Vec<u8>) -> Result<Value> {
    let decoded;
    let data = if result["structuredContent"].is_null() {
        decoded = serde_json::from_str(text(&result["content"][0]["text"]))?;
        &decoded
    } else {
        &result["structuredContent"]
    };
    let url = Url::parse(text(&data["uploadUrl"]))?;
    ensure!(
        !present(&result["isError"])
            && data["httpMethod"] == "POST"
            && https_host(&url, "www.canva.com"),
        "Invalid Canva artwork upload URL."
    );
    let response = http
        .send(
            http.request(Method::POST, url)?
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .body(bytes),
        )
        .await?;
    ensure!(
        response.status().is_success(),
        "Canva artwork upload failed."
    );
    let body: Value = response.json().await?;
    let media_id = text(&body["mediaId"]);
    ensure!(!media_id.is_empty(), "Canva media ID missing.");
    Ok(json!({ "mediaId": media_id }))
}

fn known_image_extension(ext: &str) -> bool {
    ["png", "jpg", "jpeg", "webp"]
        .iter()
        .any(|image| ext.eq_ignore_ascii_case(image))
}

fn image_extension(bytes: &[u8]) -> Result<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok(".png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok(".jpg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Ok(".webp")
    } else {
        Err(anyhow!("Expected a PNG, JPEG or WebP page from Canva."))
    }
}
