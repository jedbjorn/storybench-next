use anyhow::{Result, anyhow, ensure};
use serde_json::{Value, json};
use storybench_store::{normalize_edit_url, release_info};
use unicode_normalization::UnicodeNormalization;

use super::{CallCancellation, Canva, Turn, js_whitespace, page, present, text};

fn schema() -> Value {
    json!({
        "description": "Attach a saved three-page Canva board to a staged video. Give the release fileId, design_id and the three exact editable headlines in page order. Keeps existing images and selections.",
        "inputSchema": {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "fileId": { "type": "string", "minLength": 1 },
                "design_id": { "type": "string", "pattern": "^[A-Za-z0-9_-]+$" },
                "headlines": {
                    "type": "array", "minItems": 3, "maxItems": 3,
                    "items": { "type": "string", "minLength": 1, "maxLength": 300 }
                }
            },
            "required": ["fileId", "design_id", "headlines"]
        }
    })
}

pub(super) async fn attach(
    canva: &Canva,
    turn: &Turn,
    parameters: &Value,
    cancel: CallCancellation<'_>,
) -> Result<Value> {
    if !present(parameters) {
        return Ok(schema());
    }
    let file_id = text(&parameters["fileId"]);
    let design = text(&parameters["design_id"]);
    let headlines: Vec<_> = parameters["headlines"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|line| text(line).trim_matches(js_whitespace))
        .collect();
    ensure!(
        parameters
            .as_object()
            .is_some_and(|fields| fields.len() == 3)
            && !file_id.is_empty()
            && !design.is_empty()
            && design
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            && headlines.len() == 3
            && headlines
                .iter()
                .all(|line| !line.is_empty() && line.encode_utf16().count() <= 300),
        "Give a release fileId, Canva design_id and three editable headlines."
    );

    let store = &canva.0.store;
    let project = store.get(&turn.project)?;
    let file = release(&project, file_id);
    ensure!(
        release_info(file).is_some_and(|info| info["releaseState"] == "staged")
            && file["mode"] == "video",
        "Choose a staged video."
    );

    let result = canva.execute(turn, &json!({
        "operation": "read-design",
        "parameters": {
            "design_id": design,
            "filter": {
                "fields": ["design_metadata", "design_content", "page_metadata", "thumbnails"],
                "thumbnail_pages": [1, 2, 3]
            },
            "user_intent": "Verify the saved editable thumbnail board and attach its previews to Storybench."
        }
    }), cancel).await?;
    ensure!(
        !present(&result["isError"]) && !present(&result["error"]),
        "Could not read the saved Canva board."
    );
    let parsed;
    let board = if present(&result["structuredContent"]["design_metadata"]) {
        &result["structuredContent"]
    } else {
        let reply = result["content"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|item| item["type"] == "text")
            .and_then(|item| item["text"].as_str())
            .and_then(|line| serde_json::from_str::<Value>(line).ok());
        parsed = reply.ok_or_else(|| anyhow!("Canva did not return saved design metadata."))?;
        &parsed
    };

    let meta = &board["design_metadata"];
    ensure!(
        meta["id"] == design && meta["page_count"].as_f64() == Some(3.0),
        "Expected the saved three-page Canva design."
    );
    let link = normalize_edit_url(&meta["urls"]["edit_url"])?;
    ensure!(
        !present(&file["canvaUrl"]) || file["canvaUrl"] == link,
        "This release already links to another Canva design."
    );
    let design_text = normalize(&design_text(&board["design_content"]));
    ensure!(
        headlines
            .iter()
            .all(|headline| design_text.contains(&normalize(headline))),
        "The saved board is missing editable headline text. Check that the edits were saved."
    );

    let mut ids = thumbnail_ids(file).to_vec();
    let start = ids.len();
    let previews = board["thumbnails"].as_array().into_iter().flatten();
    cancel.check()?;
    if !present(&file["canvaUrl"]) {
        let patch = json!({ "canvaUrl": link });
        store.update_release(&turn.project, file_id, &patch, project["revision"].as_u64())?;
    }
    for page_number in start + 1..=3 {
        let Some(preview) = previews
            .clone()
            .find(|item| item["page"].as_f64() == Some(page_number as f64))
            .map(|item| &item["url"])
            .filter(|url| present(url))
        else {
            break;
        };
        cancel.check()?;
        let url = page::page_url(turn, preview)?;
        let name = json!(format!("Canva-{design}-{page_number}"));
        let asset = page::save(&canva.0.http, store, &turn.project, &name, &url, cancel).await?;
        ids.push(asset["id"].clone());
    }

    let latest = store.get(&turn.project)?;
    let current = release(&latest, file_id);
    ensure!(
        current["canvaUrl"] == link && thumbnail_ids(current) == thumbnail_ids(file),
        "Release changed. Review the current thumbnails before retrying."
    );
    cancel.check()?;
    if ids.len() > start {
        store.update_release(
            &turn.project,
            file_id,
            &json!({ "thumbnailIds": ids }),
            latest["revision"].as_u64(),
        )?;
    }
    Ok(json!({
        "fileId": file_id, "canvaUrl": link, "previewCount": ids.len(), "missingPreviews": 3 - ids.len() as i64
    }))
}

fn release<'a>(project: &'a Value, file_id: &str) -> &'a Value {
    project["files"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|file| file["id"] == file_id)
        .unwrap_or(&Value::Null)
}

fn thumbnail_ids(file: &Value) -> &[Value] {
    file["thumbnailIds"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn normalize(line: &str) -> String {
    line.nfkc()
        .collect::<String>()
        .to_lowercase()
        .chars()
        .filter(|ch| !js_whitespace(*ch))
        .collect()
}

fn design_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(line) => line.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(values) => values.iter().map(design_text).collect::<Vec<_>>().join(","),
        _ => value.to_string(),
    }
}
