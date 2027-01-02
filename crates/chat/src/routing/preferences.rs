use super::*;
use std::io;
use storybench_core::{link_count, read_json, write_text_mode};

const FORMAT: u64 = 2;
const FILE: &str = "delegation-presets-v2.json";
const INVALID: &str = "Invalid delegation settings. Check the preset, role IDs and model choices.";

fn preset(value: &Value) -> bool {
    matches!(value.s(), "balanced" | "eco" | "quality")
}

pub(super) fn key(value: &Value) -> bool {
    let bytes = value.s().as_bytes();
    bytes.len() <= 64
        && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn trimmed(text: &str, max: usize) -> Option<&str> {
    let text = text.trim_matches(js_whitespace);
    (!text.is_empty() && len(text) <= max && !text.bytes().any(|b| b.is_ascii_control()))
        .then_some(text)
}

pub(super) fn agent(value: &Value) -> Option<&str> {
    trimmed(value.as_str()?, 120)
}

pub(super) fn choice(value: &Value) -> Result<Value> {
    const KEYS: &[&str] = &["provider", "model", "effort"];
    require(
        value.fields(KEYS)
            && key(&value["provider"])
            && valid_model(&value["model"])
            && valid_effort(&value["effort"]),
        INVALID,
    )?;
    Ok(value.only(KEYS))
}

fn roles(value: &Value) -> Result<Value> {
    let rows = value.rows();
    require((1..=LABELS.len()).contains(&rows.len()), INVALID)?;
    let mut ids = HashSet::new();
    let mut result = Vec::with_capacity(rows.len());
    for row in rows {
        let id = row["id"].s();
        let label = row["label"].as_str().and_then(|label| trimmed(label, 100));
        require(
            row.fields(&["id", "label", "choices"]) && role_label(id).is_some() && ids.insert(id),
            INVALID,
        )?;
        let label = label.ok_or_else(|| error(400, INVALID))?;
        let mut normalized = json!({"id": id, "label": label});
        if let Some(choices) = row.get("choices") {
            let choices = choices
                .as_array()
                .filter(|choices| choices.len() <= 12)
                .ok_or_else(|| error(400, INVALID))?;
            normalized["choices"] = json!(choices.iter().map(choice).collect::<Result<Vec<_>>>()?);
        }
        result.push(normalized);
    }
    Ok(json!(result))
}

fn normalize(value: &Value) -> Result<Value> {
    require(
        value.fields(&["format", "preset", "edits"])
            && value["format"].as_f64() == Some(FORMAT as f64)
            && preset(&value["preset"])
            && value["edits"].fields(&["balanced", "eco", "quality"]),
        INVALID,
    )?;
    let mut edits = json!({});
    for (id, rows) in value["edits"].as_object().into_iter().flatten() {
        edits[id] = roles(rows)?;
    }
    Ok(json!({"format": FORMAT, "preset": value["preset"], "edits": edits}))
}

fn metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(stat) => Ok(Some(stat)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn file(home: &Path) -> Result<(PathBuf, bool)> {
    let mut path = home.to_owned();
    for part in [".local", "state", "storybench-next"] {
        path.push(part);
        require(
            metadata(&path)?.is_none_or(|stat| stat.is_dir()),
            "Invalid Storybench settings directory",
        )?;
    }
    path.push(FILE);
    let stat = metadata(&path)?;
    if let Some(stat) = stat {
        require(
            stat.is_file() && stat.len() <= 1024 * 1024 && link_count(&path)? == 1,
            "Invalid delegation settings file",
        )?;
        Ok((path, true))
    } else {
        Ok((path, false))
    }
}

pub(super) fn load(home: &Path) -> Result<Value> {
    let (path, exists) = file(home)?;
    if !exists {
        return Ok(json!({"format": FORMAT, "preset": "balanced", "edits": {}}));
    }
    read_json(&path)
        .and_then(|value| normalize(&value))
        .map_err(|_| {
            error(
                400,
                format!("Unreadable delegation settings. Check {}.", path.display()),
            )
        })
}

pub(super) fn save(home: &Path, value: &Value) -> Result<()> {
    let (path, _) = file(home)?;
    private_dir(path.parent().expect("settings file has a parent"))?;
    write_text_mode(&path, &(value.to_string() + "\n"), 0o600)
}

pub(super) fn current(value: &Value) -> Value {
    let mut settings = json!({"preset": value["preset"]});
    if let Some(roles) = value["edits"].get(value["preset"].s()) {
        settings["roles"] = roles.clone();
    }
    settings
}

fn revision(settings: &Value) -> String {
    sha256(settings.to_string())
}

pub(super) fn state(settings: &Value) -> Value {
    json!({"preset": settings["preset"], "revision": revision(settings)})
}

pub(super) fn configured<'a>(settings: &'a Value, role: &str) -> Option<&'a [Value]> {
    settings["roles"]
        .rows()
        .iter()
        .find(|row| row["id"] == role)?
        .get("choices")
        .map(Json::rows)
}

pub(super) fn request(value: &Value) -> Result<()> {
    let valid_preset = preset(&value["preset"]);
    let valid_expected = value.get("expected").is_none_or(digest_ok);
    let valid = match value["action"].s() {
        "read" => {
            value.fields(&["action", "refresh"])
                && value.get("refresh").is_none_or(Value::is_boolean)
        }
        "select" => {
            value.fields(&["action", "preset", "compact"])
                && valid_preset
                && value.get("compact").is_none_or(Value::is_boolean)
        }
        "save" => {
            value.fields(&["action", "preset", "roles", "expected"])
                && valid_preset
                && valid_expected
                && roles(&value["roles"]).is_ok()
        }
        "reset" => {
            value.fields(&["action", "preset", "expected"]) && valid_preset && valid_expected
        }
        _ => false,
    };
    require(valid, INVALID)
}

fn choices(settings: &Value) -> Vec<Option<&[Value]>> {
    LABELS
        .iter()
        .map(|(id, _)| configured(settings, id))
        .collect()
}

pub(super) fn edit(value: &mut Value, input: &Value) -> Result<Option<Value>> {
    let before = current(value);
    let preset = input["preset"].s();
    if let Some(expected) = input.get("expected") {
        check(
            before["preset"] == preset && *expected == revision(&before),
            "This preset changed in another window. Cancel to see the latest settings before editing again.",
            409,
        )?;
    }
    match input["action"].s() {
        "save" => {
            let mut rows = roles(&input["roles"])?;
            for row in rows.as_array_mut().expect("validated role list") {
                row["label"] = json!(role_label(row["id"].s()));
            }
            value["edits"][preset] = rows;
        }
        "reset" => value["edits"].drop_key(preset),
        _ => {}
    }
    value["preset"] = json!(preset);
    let after = current(value);
    Ok(
        (after["preset"] != before["preset"] || choices(&after) != choices(&before)).then(|| {
            let mut event = json!({"action": input["action"], "preset": preset});
            event.set("roles", after["roles"].clone());
            event
        }),
    )
}
