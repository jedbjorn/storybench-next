use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};
use storybench_core::{Result, error, relative_path};

use super::{text, trim};

const DRAFT: &str = "http://json-schema.org/draft-07/schema#";
const SAFE: u64 = 9_007_199_254_740_991;
const UUID: &str = "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$";
static UUID_PATTERN: LazyLock<Regex> = LazyLock::new(|| Regex::new(UUID).expect("UUID pattern"));

pub(crate) fn uuid(value: &str) -> bool {
    UUID_PATTERN.is_match(value)
}

pub const WORKSPACE_ADMIN_DESCRIPTION: &str = "Manage the current scope. Use edit_production to rename, edit the brief, archive or restore an archived production. Omit parameters to get an operation schema. Supply parameters ({} for defaults) to run it. Batch up to 100 items.";

fn object<const N: usize>(fields: [(&str, Value, bool); N]) -> Value {
    let properties = fields
        .iter()
        .map(|(key, value, _)| ((*key).into(), value.clone()))
        .collect::<serde_json::Map<_, _>>();
    let required = fields
        .iter()
        .filter_map(|(key, _, required)| required.then_some(*key))
        .collect::<Vec<_>>();
    let mut schema = json!({"type": "object", "properties": properties});
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    schema["additionalProperties"] = json!(false);
    schema
}

fn enumeration(values: &[&str]) -> Value {
    json!({"type": "string", "enum": values})
}

fn list(schema: Value, min: usize, max: usize) -> Value {
    let mut value = json!({"type": "array", "items": schema, "maxItems": max});
    if min > 0 {
        value["minItems"] = json!(min);
    }
    value
}

fn line(min: usize, max: usize) -> Value {
    let mut value = json!({"type": "string", "maxLength": max});
    if min > 0 {
        value["minLength"] = json!(min);
    }
    value
}

fn integer(min: u64, max: u64) -> Value {
    json!({"type": "integer", "minimum": min, "maximum": max})
}

fn default(schema: Value, value: impl Into<Value>) -> Value {
    let mut result = json!({"default": value.into()});
    result
        .as_object_mut()
        .unwrap()
        .extend(schema.as_object().unwrap().clone());
    result
}

fn literal(value: &str) -> Value {
    default(json!({"type": "string", "const": value}), value)
}

pub fn workspace_admin_schema(bound: &str, chat_mode: &str) -> Value {
    let library = bound.is_empty() || (bound == "library" && chat_mode == "library");
    let mut operations = vec![
        "edit_production",
        "inbox",
        "import_files",
        "releases",
        "edit_releases",
        "ingest",
    ];
    if library {
        operations.push("create_project");
    }
    if library || chat_mode == "project" {
        operations.extend([
            "discover",
            "create_productions",
            "project",
            "edit_project",
            "save_brief",
            "production",
            "copy_shared",
            "transcript",
            "propose",
        ]);
    }
    json!({"$schema": DRAFT, "type":"object", "properties": {
        "operation": enumeration(&operations),
        "parameters": {"type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}
    }, "required":["operation"], "additionalProperties": false})
}

pub(super) fn operation_schema(bound: &str, mode: &str, operation: &str) -> Result<Value> {
    let library = bound.is_empty() || (bound == "library" && mode == "library");
    let project = !bound.is_empty() && mode == "project";
    let wide = library || project;
    let id = || json!({"type": "string", "format": "uuid", "pattern": UUID});
    let key = if wide { id() } else { literal(bound) };
    let owner = if project { literal(bound) } else { id() };
    let p = || ("productionId", key.clone(), wide);
    let pr = || ("projectId", owner.clone(), !project);
    let rev = || ("revision", integer(0, SAFE), true);
    let offset = || ("offset", default(integer(0, SAFE), 0), false);
    let limit = || ("limit", default(integer(1, 100), 25), false);
    let name = || line(1, 140);
    let brief = || line(0, 16000);
    let boolean = || json!({"type":"boolean"});
    let file_id = || line(1, 128);
    let path = || line(1, 2048);
    let batch = |schema| ("items", list(schema, 1, 100), true);
    let fmt = || enumeration(&["long", "short"]);
    let (description, schema) = match operation {
        "edit_production" => (
            "Rename a production or edit its brief. On explicit request, archive one video or deck with archived=true, or restore with archived=false. This keeps all files and schedules no deletion. Use the current production revision.",
            object([
                p(),
                rev(),
                ("name", name(), false),
                ("brief", line(0, 100000), false),
                ("archived", boolean(), false),
            ]),
        ),
        "inbox" => (
            "List files attached in this scope. IDs are temporary.",
            object([offset(), limit()]),
        ),
        "import_files" => (
            "Copy selected inbox files into productions. For shared assets set productionId to the project ID and kind to asset. Exact duplicate content is skipped.",
            object([batch(object([
                ("id", id(), true),
                p(),
                ("kind", enumeration(&["asset", "source"]), true),
            ]))]),
        ),
        "releases" => (
            "List releases with format, revision and missing publishing materials. Omit productionId for this scope.",
            object([
                ("productionId", key.clone(), false),
                (
                    "state",
                    default(
                        enumeration(&["staged", "consumed", "retired", "all"]),
                        "staged",
                    ),
                    false,
                ),
                offset(),
                limit(),
            ]),
        ),
        "edit_releases" => (
            "Apply requested classifications and publishing materials to staged releases in one production. For Canva include both thumbnailIds and canvaUrl. Get the current revision from releases after registering assets. Never choose or publish.",
            object([
                p(),
                rev(),
                batch(object([
                    ("fileId", file_id(), true),
                    (
                        "format",
                        enumeration(&["long", "short", "presentation"]),
                        false,
                    ),
                    ("tags", list(line(0, 80), 0, 30), false),
                    ("titles", list(line(1, 300), 0, 3), false),
                    ("description", brief(), false),
                    ("thumbnailIds", list(file_id(), 0, 3), false),
                    ("canvaUrl", path(), false),
                    ("captionId", file_id(), false),
                ])),
            ]),
        ),
        "ingest" => (
            "Inspect videos already in a production. Set transcribe for local timed speech. Reuse existing transcripts.",
            object([batch(object([
                p(),
                ("source", path(), true),
                ("transcribe", boolean(), false),
                ("language", line(0, 3), false),
                ("glossary", line(0, 2000), false),
            ]))]),
        ),
        "create_project" if library => (
            "Create an empty project with an optional shared brief.",
            object([("name", name(), true), ("brief", brief(), false)]),
        ),
        "discover" if wide => (
            "Find projects and productions. Filter by name and project. Section or status returns productions only. Review has a draft that is unreleased, edited since its release or has open notes. Published has a staged release. Consumed has a release marked consumed. One production can match several. Pending includes work not yet consumed, open notes, staged releases or later drafts. Archived productions are hidden by default.",
            object([
                ("search", default(line(0, 200), ""), false),
                ("projectId", owner.clone(), false),
                (
                    "section",
                    enumeration(&["productions", "videos", "shorts", "decks"]),
                    false,
                ),
                (
                    "status",
                    enumeration(&["pending", "review", "published", "consumed"]),
                    false,
                ),
                ("includeArchived", default(boolean(), false), false),
                offset(),
                limit(),
            ]),
        ),
        "create_productions" if wide => (
            "Create videos or decks. Use sourceId for a duplicate or companion in the same project. A copy keeps the original brief and template.",
            object([
                pr(),
                batch(object([
                    ("name", name(), true),
                    ("mode", enumeration(&["video", "slides"]), true),
                    (
                        "template",
                        json!({"type": "string", "enum": storybench_store::templates().as_object().into_iter().flatten().map(|(name, _)| name).collect::<Vec<_>>()}),
                        false,
                    ),
                    ("brief", line(0, 100000), false),
                    ("sourceId", id(), false),
                ])),
            ]),
        ),
        "project" if wide => (
            "Read the project brief, style and shared assets. Set htmlOnly for interactive HTML pages.",
            object([pr(), ("htmlOnly", boolean(), false), offset(), limit()]),
        ),
        "edit_project" if wide => (
            "On explicit request, rename the project or merge style fields. Empty values clear overrides.",
            object([
                pr(),
                rev(),
                ("name", name(), false),
                (
                    "style",
                    json!({
                        "type": "object", "properties": storybench_store::fields().as_object().into_iter().flatten().map(|(name, _)| (name.clone(), brief())).collect::<serde_json::Map<_, _>>(),
                        "additionalProperties": false
                    }),
                    false,
                ),
            ]),
        ),
        "save_brief" if wide => (
            "Save a requested project brief. Supply the previous exact text from project.",
            object([pr(), ("previous", brief(), true), ("brief", brief(), true)]),
        ),
        "production" if wide => (
            "Read only the needed production scope. Story includes project guidance and baseRevision for that storyFormat. Read long and short separately.",
            object([
                p(),
                ("storyFormat", fmt(), false),
                (
                    "scope",
                    enumeration(&[
                        "summary", "style", "story", "files", "html", "feedback", "postures",
                    ]),
                    true,
                ),
                (
                    "kind",
                    enumeration(&["draft", "release", "source", "asset", "work"]),
                    false,
                ),
                ("fileId", file_id(), false),
                offset(),
                limit(),
            ]),
        ),
        "copy_shared" if wide => (
            "Copy shared project assets into productions in the same project. An HTML entry includes its whole indexed folder when html.folder is set.",
            object([batch(object([p(), ("fileId", file_id(), true)]))]),
        ),
        "transcript" if wide => (
            "Read a bounded section of a timed JSON transcript returned by ingest.",
            object([
                p(),
                ("transcript", path(), true),
                ("search", line(1, 200), false),
                offset(),
                limit(),
            ]),
        ),
        "propose" if wide => (
            "Save 2–3 alternative Story outlines for review. For video use storyFormat long or short. For both, send three long documents, three shortDocuments and the shortBaseRevision from reading short. Read production scope story first. Video needs a timed JSON transcript and optional matching source. For visual scouting use the video chat. Each Markdown pitch must use # Title then ## TLDR Summary, ## Open, ## Beats (2–8 list items), ## Close, ## Why this arc. For video series repeat Open, Beats and Close for each installment. No links or HTML.",
            object([
                p(),
                (
                    "storyFormat",
                    enumeration(&["long", "short", "both"]),
                    false,
                ),
                ("shortBaseRevision", integer(0, SAFE), false),
                ("shortDocuments", list(line(0, 6000), 3, 3), false),
                ("baseRevision", integer(0, SAFE), true),
                ("documents", list(line(0, 6000), 2, 3), true),
                ("transcript", path(), false),
                ("source", path(), false),
            ]),
        ),
        _ => return Err(error(400, "Invalid workspace administration operation.")),
    };
    let mut input_schema = json!({"$schema": DRAFT});
    input_schema
        .as_object_mut()
        .unwrap()
        .extend(schema.as_object().unwrap().clone());
    Ok(json!({"operation": operation, "description": description, "inputSchema": input_schema}))
}

pub(super) fn parse(value: &Value, schema: &Value) -> Result<Value> {
    let mut issues = Vec::new();
    let parsed = validate(Some(value), schema, &[], &mut issues);
    if issues.is_empty() {
        Ok(parsed)
    } else {
        Err(error(400, serde_json::to_string_pretty(&issues)?))
    }
}

fn add_issue(
    issues: &mut Vec<Value>,
    path: &[Value],
    mut detail: Value,
    message: impl Into<String>,
) {
    detail["path"] = json!(path);
    detail["message"] = json!(message.into());
    issues.push(detail);
}

fn validate(
    input: Option<&Value>,
    schema: &Value,
    path: &[Value],
    issues: &mut Vec<Value>,
) -> Value {
    let value = input.unwrap_or(&Value::Null);
    if let Some(expected) = schema.get("const") {
        if expected != value {
            add_issue(
                issues,
                path,
                json!({"code":"invalid_value","values":[expected]}),
                format!("Invalid input: expected {expected}"),
            );
        }
        return value.clone();
    }
    if let Some(allowed) = schema["enum"].as_array() {
        if !allowed.contains(value) {
            let options = allowed
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("|");
            add_issue(
                issues,
                path,
                json!({"code":"invalid_value","values":allowed}),
                format!("Invalid option: expected one of {options}"),
            );
        }
        return value.clone();
    }
    let kind = text(&schema["type"]);
    let expected = if kind == "integer" { "number" } else { kind };
    let received = super::value_type(input);
    if expected != received {
        add_issue(
            issues,
            path,
            json!({"expected":expected,"code":"invalid_type"}),
            format!("Invalid input: expected {expected}, received {received}"),
        );
        if matches!(expected, "string" | "array") {
            if let Some(s) = value.as_str() {
                validate_length(schema, s.encode_utf16().count(), expected, path, issues);
            }
            if let Some(items) = value.as_array() {
                validate_length(schema, items.len(), expected, path, issues);
            }
        }
        return Value::Null;
    }
    match value {
        Value::Object(input) => {
            let properties = schema["properties"]
                .as_object()
                .expect("object schema properties");
            let mut parsed = serde_json::Map::new();
            for (key, shape) in properties {
                if let Some(item) = input.get(key) {
                    let child = [path, &[json!(key)]].concat();
                    parsed.insert(key.clone(), validate(Some(item), shape, &child, issues));
                } else if let Some(default) = shape.get("default") {
                    parsed.insert(key.clone(), default.clone());
                } else if super::array(&schema["required"])
                    .iter()
                    .any(|name| name == key.as_str())
                {
                    let child = [path, &[json!(key)]].concat();
                    validate(None, shape, &child, issues);
                }
            }
            let keys = input
                .keys()
                .filter(|key| !properties.contains_key(*key))
                .collect::<Vec<_>>();
            if !keys.is_empty() {
                let names = keys
                    .iter()
                    .map(|name| json!(name).to_string())
                    .collect::<Vec<_>>()
                    .join(", ");
                let plural = if keys.len() == 1 { "" } else { "s" };
                add_issue(
                    issues,
                    path,
                    json!({"code":"unrecognized_keys","keys":keys}),
                    format!("Unrecognized key{plural}: {names}"),
                );
            }
            Value::Object(parsed)
        }
        Value::Array(input) => {
            let parsed = input
                .iter()
                .enumerate()
                .map(|(index, item)| {
                    let child = [path, &[json!(index)]].concat();
                    validate(Some(item), &schema["items"], &child, issues)
                })
                .collect();
            validate_length(schema, input.len(), kind, path, issues);
            Value::Array(parsed)
        }
        Value::String(input) => {
            let field = path.last().and_then(Value::as_str).unwrap_or_default();
            let input = if matches!(field, "name" | "search") {
                trim(input)
            } else {
                input
            };
            validate_length(schema, input.encode_utf16().count(), kind, path, issues);
            if schema["format"] == "uuid" && !uuid(input) {
                add_issue(
                    issues,
                    path,
                    json!({"origin":"string","code":"invalid_format","format":"uuid","pattern":format!("/{UUID}/")}),
                    "Invalid UUID",
                );
            }
            if matches!(field, "source" | "transcript") && relative_path(input).is_err() {
                add_issue(
                    issues,
                    path,
                    json!({"code":"custom"}),
                    "Use a portable project-relative path",
                );
            }
            json!(input)
        }
        Value::Number(n) => {
            let n = n.as_f64().expect("JSON number");
            if n.fract() != 0.0 {
                add_issue(
                    issues,
                    path,
                    json!({"expected":"int","format":"safeint","code":"invalid_type"}),
                    "Invalid input: expected int, received number",
                );
            } else {
                if n.abs() > SAFE as f64 {
                    let small = n.is_sign_negative();
                    let bound = if small { -(SAFE as i64) } else { SAFE as i64 };
                    limit_issue(issues, path, "int", bound, small, true);
                }
                for (key, small) in [("minimum", true), ("maximum", false)] {
                    if let Some(bound) = schema[key].as_u64()
                        && !(bound == SAFE && n > SAFE as f64)
                        && (if small {
                            n < bound as f64
                        } else {
                            n > bound as f64
                        })
                    {
                        limit_issue(issues, path, "number", bound as i64, small, false);
                    }
                }
            }
            super::safe_integer(value).map_or_else(|| value.clone(), |n| json!(n))
        }
        _ => value.clone(),
    }
}

fn validate_length(
    schema: &Value,
    len: usize,
    kind: &str,
    path: &[Value],
    issues: &mut Vec<Value>,
) {
    let (min, max) = if kind == "string" {
        ("minLength", "maxLength")
    } else {
        ("minItems", "maxItems")
    };
    for (key, small) in [(min, true), (max, false)] {
        if let Some(bound) = schema[key].as_u64()
            && (if small {
                (len as u64) < bound
            } else {
                (len as u64) > bound
            })
        {
            limit_issue(issues, path, kind, bound as i64, small, false);
        }
    }
}

fn limit_issue(
    issues: &mut Vec<Value>,
    path: &[Value],
    kind: &str,
    bound: i64,
    small: bool,
    safe: bool,
) {
    let (size, code, limit, compare) = if small {
        ("small", "too_small", "minimum", ">=")
    } else {
        ("big", "too_big", "maximum", "<=")
    };
    let mut detail = if safe {
        let mut detail = json!({"code":code});
        detail[limit] = json!(bound);
        detail["note"] = json!("Integers must be within the safe integer range.");
        detail["origin"] = json!(kind);
        detail
    } else {
        let mut detail = json!({"origin":kind,"code":code});
        detail[limit] = json!(bound);
        detail
    };
    detail["inclusive"] = json!(true);
    let expected = match kind {
        "string" => format!("string to have {compare}{bound} characters"),
        "array" => format!("array to have {compare}{bound} items"),
        _ => format!("{kind} to be {compare}{bound}"),
    };
    add_issue(
        issues,
        path,
        detail,
        format!("Too {size}: expected {expected}"),
    );
}
