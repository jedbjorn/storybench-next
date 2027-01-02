#[path = "postures/learning.rs"]
mod learning;
#[path = "postures/receipt.rs"]
mod receipt;

use std::{
    collections::HashSet,
    fs::{self, Metadata},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::LazyLock,
};

use regex::Regex;
use serde_json::{Map, Value, json};
use storybench_core::{
    Result, directory, error, fingerprint_handle, fingerprint_path, link_count, locked, now, uuid,
    write_json,
};
use storybench_store::shared_scope;
use unicode_normalization::UnicodeNormalization;

use crate::admin::{
    array, check, length_is, read_handle, text, trim, truthy, valid_uuid, value_type, whitespace,
};

pub use learning::host;
pub use receipt::PostureSession;

const MAX_BYTES: usize = 8 * 1024 * 1024;
const OBSERVATION_LIMIT: usize = 40;
const LINE_PATTERN: &str = r"^[^\x00-\x1f\x7f]*$";
const FIELDS: &[&str] = &["scope", "topic", "decision", "rationale", "source"];
const VARIANTS: [&str; 8] = [
    r"(?i-u)\b(hook|intro|introduction|opening|opener)\b",
    r"(?i-u)\b(close|conclusion|ending|closing|outro)\b",
    r"(?i-u)\b(narration|voice[- ]?over|vo)\b",
    r"(?i-u)\b(sfx|sound effects?)\b",
    r"(?i-u)\b(cta|call[- ]to[- ]action)\b",
    r"(?i-u)\b(captions?|subtitles?)\b",
    r"(?i-u)\b(fonts?|typefaces?|typography)\b",
    r"(?i-u)\b(pace|pacing|tempo|rhythm)\b",
];
static TOPIC_VARIANTS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    VARIANTS
        .iter()
        .map(|pattern| Regex::new(pattern).expect("topic pattern"))
        .collect()
});

#[derive(PartialEq, Eq, Hash, Clone)]
enum Topic {
    Variant(usize),
    Text(String),
}

fn key(value: &str) -> String {
    value
        .nfc()
        .collect::<String>()
        .to_lowercase()
        .split(whitespace)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn topic_key(topic: &str) -> Topic {
    TOPIC_VARIANTS
        .iter()
        .position(|pattern| pattern.is_match(topic))
        .map(Topic::Variant)
        .unwrap_or_else(|| Topic::Text(key(topic)))
}

fn preference_key(item: &Value) -> String {
    trim(key(text(&item["decision"])).trim_end_matches(['.', '!', '?', '…'])).into()
}

fn visible(item: &Value, id: &str) -> bool {
    item.get("outputId").is_none() || item["outputId"] == id
}

fn same_decision(a: &Value, b: &Value) -> bool {
    a["scope"] == b["scope"]
        && key(text(&a["topic"])) == key(text(&b["topic"]))
        && key(text(&a["decision"])) == key(text(&b["decision"]))
}

fn project_id(value: &Value) -> Result<&str> {
    let value = value
        .as_str()
        .ok_or_else(|| error(400, "Invalid project ID."))?;
    check(
        (1..=128).contains(&value.encode_utf16().count()),
        "Invalid project ID.",
    )?;
    Ok(value)
}

fn revision(value: &Value) -> Result<u64> {
    crate::admin::safe_integer(value).ok_or_else(|| error(400, "Invalid decision revision."))
}

fn uuid_field(value: &Value) -> Result<&str> {
    let id = text(value);
    check(valid_uuid(id), "Invalid UUID")?;
    Ok(id)
}

fn strict(value: &Value, allowed: &[&str]) -> Result<()> {
    let object = value.as_object().ok_or_else(|| {
        error(
            400,
            format!(
                "Invalid input: expected object, received {}",
                value_type(Some(value))
            ),
        )
    })?;
    let unknown = object
        .keys()
        .filter(|key| !allowed.contains(&key.as_str()))
        .map(|key| json!(key).to_string())
        .collect::<Vec<_>>();
    let plural = if unknown.len() == 1 { "" } else { "s" };
    check(
        unknown.is_empty(),
        format!("Unrecognized key{plural}: {}", unknown.join(", ")),
    )
}

fn line(value: &Value, max: usize, required: bool) -> Result<&str> {
    let value = value.as_str().ok_or_else(|| {
        error(
            400,
            format!(
                "Invalid input: expected string, received {}",
                value_type(Some(value))
            ),
        )
    })?;
    let value = trim(value);
    check(
        !required || !value.is_empty(),
        "Too small: expected string to have >=1 characters",
    )?;
    check(
        value.encode_utf16().count() <= max,
        format!("Too big: expected string to have <={max} characters"),
    )?;
    check(
        !value.chars().any(|ch| ch <= '\u{1f}' || ch == '\u{7f}'),
        format!("Invalid string: must match pattern /{LINE_PATTERN}/"),
    )?;
    Ok(value)
}

fn fields(value: &Value, required: bool) -> Result<Value> {
    let mut result = json!({});
    if let Some(scope) = value.get("scope") {
        check(
            matches!(scope.as_str(), Some("production" | "output")),
            r#"Invalid option: expected one of "production"|"output""#,
        )?;
        result["scope"] = scope.clone();
    }
    for (field, max, mandatory) in [
        ("topic", 64, true),
        ("decision", 500, true),
        ("rationale", 500, false),
        ("source", 180, false),
    ] {
        if let Some(input) = value.get(field) {
            result[field] = json!(line(input, max, mandatory)?);
        } else {
            check(
                !required || !mandatory,
                "Invalid input: expected string, received undefined",
            )?;
        }
    }
    Ok(result)
}

fn trigger(value: &Value) -> Result<()> {
    check(
        matches!(
            value.as_str(),
            Some("repeated_correction" | "reasoned_reaction" | "deliberate_rejection")
        ),
        "Invalid observation trigger.",
    )
}

fn history_item(item: &mut Value) -> Result<()> {
    let allowed = [
        FIELDS,
        &[
            "id",
            "lineage",
            "restoredFrom",
            "outputId",
            "learning",
            "status",
            "createdAt",
        ],
    ]
    .concat();
    strict(item, &allowed)?;
    let parsed = fields(item, true)?;
    for field in FIELDS {
        check(parsed.get(field).is_some(), "Invalid decision history.")?;
        item[*field] = parsed[*field].clone();
    }
    uuid_field(&item["id"])?;
    uuid_field(&item["lineage"])?;
    if let Some(from) = item.get("restoredFrom") {
        uuid_field(from)?;
    }
    if let Some(id) = item.get("outputId") {
        project_id(id)?;
    }
    let output = item["scope"] == "output";
    check(
        output == item.get("outputId").is_some(),
        "Invalid decision history.",
    )?;
    if let Some(learning) = item.get("learning") {
        check(!output, "Invalid decision history.")?;
        if learning.get("trigger").is_some() {
            strict(learning, &["trigger"])?;
            trigger(&learning["trigger"])?;
        } else {
            strict(learning, &["sources"])?;
            check(
                length_is(&learning["sources"], 1, OBSERVATION_LIMIT),
                "Invalid observation history.",
            )?;
            for source in array(&learning["sources"]) {
                uuid_field(source)?;
            }
        }
    }
    check(
        matches!(
            item["status"].as_str(),
            Some("active" | "retired" | "superseded")
        ),
        "Invalid decision history.",
    )?;
    let timestamp = text(&item["createdAt"]);
    check(
        timestamp.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(timestamp).is_ok(),
        "Invalid decision history.",
    )
}

fn lstat(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

struct Location {
    dir: PathBuf,
    id: String,
}

impl Location {
    fn new(folder: &Path, id: &str, create: bool) -> Result<Self> {
        project_id(&json!(id))?;
        let (primary, id) = shared_scope(folder, id)?;
        if !lstat(&primary)?.is_some_and(|info| info.is_dir()) {
            return Err(error(404, "Production unavailable."));
        }
        let name = ".storybench-postures";
        let dir = if create {
            directory(&primary, name)?
        } else {
            primary.join(name)
        };
        check(
            lstat(&dir)?.is_none_or(|info| info.is_dir()),
            "Invalid decision directory.",
        )?;
        Ok(Self { dir, id })
    }

    fn load(&self) -> Result<Value> {
        let path = self.dir.join("index.json");
        let Some(info) = lstat(&path)? else {
            return Ok(json!({"format":1, "projectId":self.id, "revision":0, "items":[]}));
        };
        check(
            info.is_file() && link_count(&path)? == 1 && info.len() <= MAX_BYTES as u64,
            "Invalid decision history.",
        )?;
        let stamp = fingerprint_path(&path)?;
        let mut file = read_handle(&path)?;
        check(
            file.metadata()?.is_file() && fingerprint_handle(&file)? == stamp,
            "Video input changed: index.json",
        )?;
        let mut bytes = vec![0; info.len() as usize];
        file.read_exact(&mut bytes)
            .map_err(|_| error(409, "Video input changed: index.json"))?;
        if fingerprint_handle(&file)? != stamp || fingerprint_path(&path)? != stamp {
            return Err(error(409, "Video input changed: index.json"));
        }
        let mut data: Value =
            serde_json::from_str(String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}'))
                .map_err(|_| error(400, "Invalid video JSON: index.json"))?;
        strict(&data, &["format", "projectId", "revision", "items"])?;
        check(data["format"] == 1, "Invalid decision history.")?;
        project_id(&data["projectId"])?;
        data["revision"] = json!(revision(&data["revision"])?);
        for item in data["items"]
            .as_array_mut()
            .ok_or_else(|| error(400, "Invalid decision history."))?
        {
            history_item(item)?;
        }
        if data["projectId"] != self.id {
            return Err(error(
                409,
                "Decision history belongs to another production.",
            ));
        }
        Ok(data)
    }

    fn save(
        &self,
        data: &mut Value,
        learned: bool,
        before_write: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        data["revision"] = json!(revision(&data["revision"])? + 1);
        check(
            serde_json::to_vec_pretty(data)?.len() < MAX_BYTES,
            "Decision history is full.",
        )?;
        if learned {
            let observations = array(&data["items"])
                .iter()
                .filter(|item| item.get("learning").is_some())
                .collect::<Vec<_>>();
            check(
                serde_json::to_vec_pretty(&observations)?.len() <= MAX_BYTES / 2,
                "Learned history is full.",
            )?;
        }
        before_write()?;
        write_json(&self.dir.join("index.json"), data)
    }

    fn lock<T>(&self, action: impl FnOnce() -> Result<T>) -> Result<T> {
        locked(&self.dir.join("lock.db"), action)
    }
}

fn view(data: &Value, id: &str, options: &Value) -> Value {
    let history = truthy(&options["history"]);
    let rows = array(&data["items"])
        .iter()
        .filter(|item| visible(item, id) && (history || item["status"] == "active"))
        .collect::<Vec<_>>();
    let topic = text(&options["topic"]);
    let threads = (!topic.is_empty()).then(|| {
        let matches = |s: &str| {
            if history {
                key(s) == key(topic)
            } else {
                topic_key(s) == topic_key(topic)
            }
        };
        rows.iter()
            .filter(|item| matches(text(&item["topic"])))
            .map(|item| text(&item["lineage"]))
            .collect::<HashSet<_>>()
    });
    let items = rows
        .iter()
        .filter(|item| {
            threads
                .as_ref()
                .is_none_or(|threads| threads.contains(text(&item["lineage"])))
        })
        .map(|item| {
            let mut row = item.as_object().expect("decision row").clone();
            row.shift_remove("outputId");
            let lineage = row.shift_remove("lineage");
            let restored = row.shift_remove("restoredFrom");
            if row.shift_remove("learning").is_some() {
                row.insert("learned".into(), json!(true));
            }
            if history {
                if let Some(lineage) = lineage {
                    row.insert("lineage".into(), lineage);
                }
                if let Some(restored) = restored {
                    row.insert("restoredFrom".into(), restored);
                }
            }
            Value::Object(row)
        })
        .collect::<Vec<_>>();
    json!({"revision":data["revision"], "items":items})
}

pub fn read_postures(folder: &Path, id: &str, options: &Value) -> Result<Value> {
    let state = Location::new(folder, id, false)?.load()?;
    Ok(view(&state, id, options))
}

pub fn change_posture(folder: &Path, id: &str, request: &Value) -> Result<Value> {
    if !request.is_object() {
        return Err(error(
            400,
            format!(
                "Invalid input: expected object, received {}",
                value_type(Some(request))
            ),
        ));
    }
    let action = text(&request["action"]);
    let allowed = match action {
        "add" => [&["action", "revision"][..], FIELDS].concat(),
        "edit" => [&["action", "revision", "id"][..], FIELDS].concat(),
        "retire" | "restore" => vec!["action", "revision", "id"],
        _ => {
            return Err(error(
                400,
                "Invalid discriminator value. Expected 'add' | 'edit' | 'retire' | 'restore'",
            ));
        }
    };
    let number = request["revision"].as_f64().ok_or_else(|| {
        error(
            400,
            format!(
                "Invalid input: expected number, received {}",
                value_type(request.get("revision"))
            ),
        )
    })?;
    check(
        number.fract() == 0.0,
        "Invalid input: expected int, received number",
    )?;
    check(number >= 0.0, "Too small: expected number to be >=0")?;
    let expected = revision(&request["revision"])
        .map_err(|_| error(400, "Too big: expected int to be <=9007199254740991"))?;
    let target_id = if action == "add" {
        None
    } else {
        check(
            request["id"].is_string(),
            format!(
                "Invalid input: expected string, received {}",
                value_type(request.get("id"))
            ),
        )?;
        Some(uuid_field(&request["id"])?)
    };
    let changes = if matches!(action, "add" | "edit") {
        fields(request, action == "add")?
    } else {
        json!({})
    };
    strict(request, &allowed)?;
    let target = Location::new(folder, id, true)?;
    target.lock(|| {
        let mut data = target.load()?;
        if data["revision"] != expected {
            return Err(error(409, "Decisions changed. Refresh and retry."));
        }
        let rows = data["items"].as_array_mut().expect("validated decisions");
        let prior = if let Some(target_id) = target_id {
            let index = rows
                .iter()
                .position(|item| item["id"] == target_id && visible(item, id))
                .ok_or_else(|| error(404, "Decision not found."))?;
            let active = rows[index]["status"] == "active";
            if active == (action == "restore") {
                return Err(error(409, "Decision is not in the expected state."));
            }
            check(
                changes.get("scope").is_none() || changes["scope"] == rows[index]["scope"],
                "Add a separate decision to change scope.",
            )?;
            Some(index)
        } else {
            None
        };
        if action == "retire" {
            rows[prior.expect("retire target")]["status"] = json!("retired");
        } else {
            let row = prior.map(|index| &rows[index]).unwrap_or(&Value::Null);
            let fresh = uuid();
            let field = |key| changes.get(key).unwrap_or(&row[key]);
            let scope = row["scope"]
                .as_str()
                .or_else(|| changes["scope"].as_str())
                .unwrap_or("production");
            let source = changes["source"]
                .as_str()
                .or_else(|| {
                    row.get("learning")
                        .is_none()
                        .then(|| row["source"].as_str())
                        .flatten()
                })
                .filter(|value| !value.is_empty())
                .unwrap_or("Creator");
            let mut next =
                json!({"topic":field("topic"), "decision":field("decision"), "scope":scope});
            if scope == "output" {
                next["outputId"] = json!(id);
            }
            next["rationale"] = json!(text(field("rationale")));
            next["source"] = json!(source);
            next["id"] = json!(fresh);
            next["lineage"] = json!(row["lineage"].as_str().unwrap_or(&fresh));
            if action == "restore" {
                next["restoredFrom"] = json!(target_id);
            }
            next["status"] = json!("active");
            next["createdAt"] = json!(now());
            for item in rows.iter_mut() {
                if item["status"] != "active" || item["outputId"] != next["outputId"] {
                    continue;
                }
                if item["lineage"] == next["lineage"]
                    || (item.get("learning").is_some()
                        && preference_key(item) == preference_key(&next))
                {
                    item["status"] = json!("superseded");
                } else if same_decision(item, &next) {
                    return Err(error(409, "That decision is already active."));
                }
            }
            rows.insert(0, next);
        }
        target.save(&mut data, false, || Ok(()))?;
        Ok(view(&data, id, &Value::Null))
    })
}

pub fn posture_context(folder: &Path, id: &str) -> Result<Value> {
    let Ok(state) = read_postures(folder, id, &Value::Null) else {
        return Ok(json!({"unavailable":true}));
    };
    let items = array(&state["items"]);
    if items.is_empty() {
        return Ok(Value::Null);
    }
    let explicit = items
        .iter()
        .filter(|item| !truthy(&item["learned"]))
        .collect::<Vec<_>>();
    let learned = items
        .iter()
        .filter(|item| truthy(&item["learned"]))
        .collect::<Vec<_>>();
    let ranked = learned
        .iter()
        .copied()
        .find(|item| item["source"] == "Distilled");
    let cues = ranked
        .into_iter()
        .chain(learned.iter().copied().filter(|item| Some(*item) != ranked))
        .take(2);
    let mut recent = explicit
        .iter()
        .take(3)
        .copied()
        .chain(cues)
        .collect::<Vec<_>>();
    let max_recent = recent.len() + 3;
    let mut exceptions: Vec<(Topic, Vec<&Value>)> = Vec::new();
    for item in &recent {
        if item["scope"] == "production" {
            let topic = topic_key(text(&item["topic"]));
            if !exceptions.iter().any(|(name, _)| *name == topic) {
                exceptions.push((topic, Vec::new()));
            }
        }
    }
    let mut topics: Vec<(Topic, Value)> = Vec::new();
    let mut seen = HashSet::new();
    for item in recent.iter().copied().chain(explicit).chain(learned) {
        if !seen.insert(text(&item["id"])) {
            continue;
        }
        let topic = topic_key(text(&item["topic"]));
        let index = topics
            .iter()
            .position(|(name, _)| *name == topic)
            .unwrap_or_else(|| {
                topics.push((topic.clone(), json!({"topic":item["topic"], "count":0})));
                topics.len() - 1
            });
        let row = &mut topics[index].1;
        row["count"] = json!(row["count"].as_u64().unwrap_or_default() + 1);
        if item["scope"] == "output" {
            row["output"] = json!(row["output"].as_u64().unwrap_or_default() + 1);
            if !recent.contains(&item)
                && let Some((_, rows)) = exceptions.iter_mut().find(|(name, _)| *name == topic)
            {
                rows.push(item);
            }
        }
    }
    for index in 0..3 {
        for (_, rows) in &exceptions {
            if recent.len() < max_recent
                && let Some(item) = rows.get(index)
            {
                recent.push(item);
            }
        }
    }
    for (topic, rows) in exceptions {
        let missing = rows.iter().filter(|item| !recent.contains(item)).count();
        if missing > 0
            && let Some((_, row)) = topics.iter_mut().find(|(name, _)| *name == topic)
        {
            row["moreExceptions"] = json!(missing);
        }
    }
    let total = topics.len();
    let recent = recent
        .into_iter()
        .map(|item| {
            Value::Object(
                ["topic", "decision", "scope", "learned"]
                    .iter()
                    .filter_map(|&key| item.get(key).map(|value| (key.into(), value.clone())))
                    .collect::<Map<_, _>>(),
            )
        })
        .collect::<Vec<_>>();
    let mut result = json!({"recent":recent, "topics":topics.into_iter().take(16).map(|(_, row)| row).collect::<Vec<_>>()});
    if total > 16 {
        result["moreTopics"] = json!(total - 16);
    }
    Ok(result)
}

#[cfg(test)]
#[path = "postures/tests.rs"]
mod tests;
