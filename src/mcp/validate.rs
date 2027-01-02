//! Interpreter for the input vocabulary used by the Storybench tool catalog.
//! $trim and $check retain Zod operations not representable in draft 7.
//! They are never exposed to MCP clients.
use super::{array, string};
use anyhow::{Result, bail};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::LazyLock;
use storybench_core::relative_path;

pub(super) fn public(mut schema: Value) -> Value {
    fn clean(v: &mut Value) {
        match v {
            Value::Object(m) => {
                m.shift_remove("$check");
                m.shift_remove("$trim");
                m.shift_remove("$priorMinimum");
                m.shift_remove("$maxLength");
                m.values_mut().for_each(clean);
            }
            Value::Array(a) => a.iter_mut().for_each(clean),
            _ => {}
        }
    }
    clean(&mut schema);
    schema
}

static PATTERNS: LazyLock<HashMap<String, Regex>> = LazyLock::new(|| {
    fn visit(v: &Value, out: &mut HashMap<String, Regex>) {
        match v {
            Value::Object(m) => {
                if let Some(pattern) = v["pattern"].as_str() {
                    out.entry(pattern.to_owned())
                        .or_insert_with(|| Regex::new(pattern).expect("catalog pattern"));
                }
                m.values().for_each(|v| visit(v, out));
            }
            Value::Array(a) => a.iter().for_each(|v| visit(v, out)),
            _ => {}
        }
    }
    let mut patterns = HashMap::new();
    visit(&super::CATALOG, &mut patterns);
    patterns
});

pub(super) fn parse(schema: &Value, input: &Value, manual: bool) -> Result<Value> {
    let mut errors = Errors::default();
    let result = validate(schema, Some(input), "", &mut errors);
    let errors = errors.issues;
    if !errors.is_empty() {
        if manual {
            let text = errors
                .iter()
                .take(5)
                .map(|(path, msg)| format!("{} {msg}", path.replace('[', ".").replace(']', "")))
                .collect::<Vec<_>>()
                .join("\n");
            bail!("{}", super::truncate(&text, 1200));
        }
        let text = errors
            .into_iter()
            .map(|(path, msg)| {
                if path.is_empty() {
                    msg
                } else {
                    format!("{msg} at {path}")
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        bail!("{text}");
    }
    Ok(result)
}

// Zod continues with refinements after a size or strictness issue, but
// skips them when a member could not be decoded at the expected type.
#[derive(Default)]
struct Errors {
    issues: Vec<(String, String)>,
    type_errors: usize,
}

fn member(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.to_owned()
    } else {
        format!("{path}.{key}")
    }
}

fn validate(schema: &Value, input: Option<&Value>, path: &str, errors: &mut Errors) -> Value {
    let before = errors.type_errors;
    let received = received(input);
    let value = input.unwrap_or(&Value::Null);
    let issue = |errors: &mut Errors, msg: String| errors.issues.push((path.to_owned(), msg));
    if let Some(options) = schema["anyOf"].as_array() {
        // Every anyOf in the catalog is a nullable field.
        if input.is_some() && value.is_null() {
            return Value::Null;
        }
        return validate(&options[0], input, path, errors);
    }
    if let Some(options) = schema["oneOf"].as_array() {
        if !value.is_object() {
            issue(
                errors,
                format!("Invalid input: expected object, received {received}"),
            );
            return Value::Null;
        }
        let key = if options[0]["properties"].get("op").is_some() {
            "op"
        } else {
            "kind"
        };
        if let Some(variant) = options
            .iter()
            .find(|s| s["properties"][key]["const"] == value[key])
        {
            return validate(variant, input, path, errors);
        }
        let values = options
            .iter()
            .map(|s| format!("'{}'", string(&s["properties"][key]["const"])))
            .collect::<Vec<_>>()
            .join(" | ");
        errors.issues.push((
            member(path, key),
            format!("Invalid discriminator value. Expected {values}"),
        ));
        return Value::Null;
    }
    if let Some(literal) = schema.get("const") {
        if value != literal {
            issue(errors, format!("Invalid input: expected {literal}"))
        }
        return value.clone();
    }
    if let Some(options) = schema["enum"].as_array() {
        if !options.contains(value) {
            let expected = options
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("|");
            issue(
                errors,
                format!("Invalid option: expected one of {expected}"),
            );
        }
        return value.clone();
    }
    let expected = if let Some(types) = schema["type"].as_array() {
        if input.is_some() && value.is_null() && types.iter().any(|t| t == "null") {
            return Value::Null;
        }
        string(&types[0])
    } else {
        string(&schema["type"])
    };
    if expected.is_empty() {
        return value.clone();
    }
    let kind = if expected == "integer" {
        "number"
    } else {
        expected
    };
    if kind != received {
        errors.type_errors += 1;
        let kind = if schema.get("propertyNames").is_some() {
            "record"
        } else {
            kind
        };
        issue(
            errors,
            format!("Invalid input: expected {kind}, received {received}"),
        );
        // Zod's length checks run whenever the received value has a length.
        if matches!(kind, "string" | "array") {
            if let Some(s) = value.as_str() {
                length(schema, s.encode_utf16().count(), "string", path, errors)
            }
            if let Some(items) = value.as_array() {
                length(schema, items.len(), "array", path, errors)
            }
        }
        return Value::Null;
    }
    let normalized = match value {
        Value::Object(obj) => {
            let mut out = json!({});
            let props = &schema["properties"];
            if let Some(fields) = props.as_object() {
                for (key, sub) in fields {
                    if let Some(v) = obj.get(key) {
                        out[key] = validate(sub, Some(v), &member(path, key), errors);
                    } else if let Some(fallback) = sub.get("default") {
                        out[key] = fallback.clone();
                    } else if array(&schema["required"]).iter().any(|k| k == key) {
                        validate(sub, None, &member(path, key), errors);
                    }
                }
            }
            let mut unknown = vec![];
            for (key, v) in obj {
                if props.get(key).is_some() {
                    continue;
                }
                let additional = &schema["additionalProperties"];
                if additional == false
                    || schema["propertyNames"]["enum"]
                        .as_array()
                        .is_some_and(|keys| !keys.iter().any(|k| k == key))
                {
                    unknown.push(format!("\"{key}\""));
                } else if additional.is_object() && key != "__proto__" {
                    out[key] = validate(additional, Some(v), &member(path, key), errors);
                }
            }
            if !unknown.is_empty() {
                issue(
                    errors,
                    format!(
                        "Unrecognized key{}: {}",
                        if unknown.len() > 1 { "s" } else { "" },
                        unknown.join(", ")
                    ),
                );
            }
            out
        }
        Value::Array(items) => {
            let result = items
                .iter()
                .enumerate()
                .map(|(i, item)| {
                    validate(
                        &schema["items"],
                        Some(item),
                        &format!("{path}[{i}]"),
                        errors,
                    )
                })
                .collect();
            length(schema, items.len(), "array", path, errors);
            Value::Array(result)
        }
        Value::String(s) => {
            let text = if schema["$trim"] == true {
                super::trim(s)
            } else {
                s
            };
            length(schema, text.encode_utf16().count(), "string", path, errors);
            if let Some(pattern) = schema["pattern"].as_str()
                && !PATTERNS[pattern].is_match(text)
            {
                let flags = if pattern.contains("\\p{") { "u" } else { "" };
                issue(
                    errors,
                    if schema["format"] == "uuid" {
                        "Invalid UUID".into()
                    } else {
                        format!("Invalid string: must match pattern /{pattern}/{flags}")
                    },
                );
            }
            json!(text)
        }
        Value::Number(n) => {
            let num = n.as_f64().unwrap();
            if expected == "integer" && num.fract() != 0.0 {
                errors.type_errors += 1;
                issue(
                    errors,
                    "Invalid input: expected int, received number".into(),
                );
                return Value::Null;
            }
            for (key, op, size) in [
                ("$priorMinimum", ">=", "small"),
                ("minimum", ">=", "small"),
                ("exclusiveMinimum", ">", "small"),
                ("maximum", "<=", "big"),
            ] {
                if let Some(limit) = schema[key].as_f64()
                    && match key {
                        "minimum" | "$priorMinimum" => num < limit,
                        "maximum" => num > limit,
                        _ => num <= limit,
                    }
                {
                    let label = if limit.abs() == 9007199254740991. {
                        "int"
                    } else {
                        "number"
                    };
                    issue(
                        errors,
                        format!("Too {size}: expected {label} to be {op}{limit}"),
                    );
                }
            }
            if let Some(divisor) = schema["multipleOf"].as_f64()
                && num % divisor != 0.0
            {
                issue(
                    errors,
                    format!("Invalid number: must be a multiple of {divisor}"),
                );
            }
            if num.fract() == 0. && num.abs() <= 9007199254740991. {
                json!(num as i64)
            } else {
                value.clone()
            }
        }
        _ => value.clone(),
    };
    if let Some(rule) = schema["$check"].as_str()
        && errors.type_errors == before
        && let Some(message) = refinement(rule, &normalized)
    {
        issue(errors, message.into());
    }
    normalized
}

fn length(schema: &Value, count: usize, kind: &str, path: &str, errors: &mut Errors) {
    let units = if kind == "string" {
        "characters"
    } else {
        "items"
    };
    let (lo, hi) = if schema["type"] == "string" {
        (
            "minLength",
            if schema.get("$maxLength").is_some() {
                "$maxLength"
            } else {
                "maxLength"
            },
        )
    } else {
        ("minItems", "maxItems")
    };
    // Arc submissions extend an input with an existing minimum. Both
    // issues are reported for an empty list in the original schema.
    for (key, size, op) in [
        ("$priorMinimum", "small", ">="),
        (lo, "small", ">="),
        (hi, "big", "<="),
    ] {
        if let Some(limit) = schema[key].as_u64()
            && if key != hi {
                (count as u64) < limit
            } else {
                count as u64 > limit
            }
        {
            let op = if schema[lo] == schema[hi] {
                "exactly "
            } else {
                op
            };
            errors.issues.push((
                path.to_owned(),
                format!("Too {size}: expected {kind} to have {op}{limit} {units}"),
            ));
        }
    }
}

fn refinement(rule: &str, v: &Value) -> Option<&'static str> {
    let field = |k: &str| v[k].as_f64().unwrap_or(f64::NAN);
    let num = v.as_f64().unwrap_or_default();
    let timing = v["src"].is_array();
    let duration = v["duration"].as_f64().is_some_and(|d| d != 0.);
    let (valid, message) = match rule {
        "path" => (
            relative_path(string(v)).is_ok(),
            "Use a portable project-relative path",
        ),
        "focus" => (
            field("end") > field("start"),
            "The focus end must follow its start.",
        ),
        "citation" => (
            (0.0..=60.).contains(&(field("end") - field("start"))) && field("end") > field("start"),
            "Invalid input",
        ),
        "range" => (v[1].as_f64() > v[0].as_f64(), "End must be after start"),
        "timing" => (
            timing != duration,
            "Provide either a source range or an insert duration.",
        ),
        "patch" => (!(timing && duration), "Choose one timing type."),
        "fps" => (
            (1.0..=60.).contains(&num) && 48000. % num == 0.,
            "Use a frame rate from 1 to 60 that divides 48000, such as 24, 25, 30, 50 or 60",
        ),
        "divisor" => (48000. % num == 0., "Invalid input"),
        "dimension" => (num % 2. == 0., "Use an even canvas dimension"),
        "role" => (v != "lead", "Choose a worker role from the active preset."),
        "glossary" => (!string(v).contains('\0'), "Invalid input"),
        "box" => (
            field("x") + field("w") <= 1.00001 && field("y") + field("h") <= 1.00001,
            "Invalid input",
        ),
        _ => unreachable!("unknown catalog refinement"),
    };
    (!valid).then_some(message)
}

pub(super) fn received(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
        Some(Value::Number(_)) => "number",
    }
}
