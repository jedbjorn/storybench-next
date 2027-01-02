//! Draft 7 assertions used by the legacy MCP client's AJV provider.
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use anyhow::{Result, anyhow, ensure};
use regex::Regex;
use serde_json::{Map, Value};
use url::Url;

#[path = "schema_formats.rs"]
mod formats;

const INVALID: &str = "Invalid Canva output schema.";
const BASE: &str = "canva-schema:///";
const OBJECT_SCHEMAS: &[&str] = &["properties", "patternProperties", "dependencies"];
const SINGLE_SCHEMAS: &[&str] = &[
    "additionalProperties",
    "propertyNames",
    "additionalItems",
    "contains",
    "not",
    "if",
    "then",
    "else",
];
const ARRAY_SCHEMAS: &[&str] = &["allOf", "anyOf", "oneOf"];
const SIZES: &[&str] = &[
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
];
const LIMITS: &[&str] = &[
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
];

#[derive(Default)]
pub(super) struct Schemas {
    ids: HashMap<Url, Schema>,
    patterns: HashMap<String, Regex>,
}

#[derive(Clone)]
pub(super) struct Schema {
    document: Arc<Value>,
    path: String,
    base: Url,
}

impl Schema {
    fn value(&self) -> &Value {
        self.document
            .pointer(&self.path)
            .expect("known schema path")
    }

    fn child(&self, tokens: &[&str]) -> Self {
        let mut path = self.path.clone();
        for token in tokens {
            path.push('/');
            path.push_str(&token.replace('~', "~0").replace('/', "~1"));
        }
        Self {
            document: self.document.clone(),
            path,
            base: self.base.clone(),
        }
    }

    fn scoped(mut self) -> Result<Self> {
        if let Some(id) = self.value().get("$id") {
            self.base = schema_url(&self.base, id.as_str().ok_or_else(|| anyhow!(INVALID))?)?;
        }
        Ok(self)
    }

    fn children(&self, keywords: &[&str]) -> impl Iterator<Item = Self> {
        keywords
            .iter()
            .filter_map(|keyword| self.value().get(*keyword).map(|_| self.child(&[keyword])))
    }

    fn members(&self, keyword: &str) -> impl Iterator<Item = (&str, Self)> {
        fields(&self.value()[keyword])
            .map(move |(key, _)| (key.as_str(), self.child(&[keyword, key])))
    }

    fn items(&self, keyword: &str) -> impl Iterator<Item = Self> {
        (0..elements(&self.value()[keyword]).len())
            .map(move |index| self.child(&[keyword, &index.to_string()]))
    }

    fn subschemas(&self) -> impl Iterator<Item = Self> {
        self.children(SINGLE_SCHEMAS)
            .chain(
                ["properties", "patternProperties"]
                    .into_iter()
                    .flat_map(|key| self.members(key).map(|(_, child)| child)),
            )
            .chain(
                self.members("dependencies")
                    .filter(|(_, child)| !child.value().is_array())
                    .map(|(_, child)| child),
            )
            .chain(ARRAY_SCHEMAS.iter().flat_map(|key| self.items(key)))
            .chain(self.items("items"))
            .chain(
                self.children(&["items"])
                    .filter(|child| !child.value().is_array()),
            )
    }
}

impl Schemas {
    pub(super) fn compile(&mut self, value: &Value) -> Result<Schema> {
        ensure!(
            value["type"] == "object"
                && value.get("properties").is_none_or(|properties| {
                    properties
                        .as_object()
                        .is_some_and(|fields| fields.values().all(Value::is_object))
                })
                && value.get("required").is_none_or(|value| {
                    value
                        .as_array()
                        .is_some_and(|items| items.iter().all(Value::is_string))
                }),
            INVALID
        );

        // An AJV instance keeps named schemas registered across list pages.
        let root = Schema {
            document: Arc::new(value.clone()),
            path: String::new(),
            base: Url::parse(BASE)?,
        }
        .scoped()?;
        if root.base.as_str() != BASE {
            if let Some(existing) = self.ids.get(&root.base) {
                return Ok(existing.clone());
            }
            self.ids.insert(root.base.clone(), root.clone());
        }
        self.index(&root)?;
        self.prepare(root.clone(), &mut HashSet::new())?;
        Ok(root)
    }

    fn index(&mut self, schema: &Schema) -> Result<()> {
        // Definitions may contain references or IDs even when only used by another schema.
        for child in schema.subschemas().chain(
            ["definitions", "$defs"]
                .into_iter()
                .flat_map(|key| schema.members(key).map(|(_, child)| child)),
        ) {
            if child.value().is_boolean() || child.value().is_object() {
                let child = child.scoped()?;
                if child.value().get("$id").is_some() {
                    if let Some(existing) = self.ids.get(&child.base) {
                        ensure!(existing.value() == child.value(), INVALID);
                    } else {
                        self.ids.insert(child.base.clone(), child.clone());
                    }
                }
                self.index(&child)?;
            }
        }
        Ok(())
    }

    fn resolve(&self, schema: &Schema, reference: &str) -> Result<Schema> {
        let mut url = schema_url(&schema.base, reference)?;
        if let Some(target) = self.ids.get(&url) {
            return Ok(target.clone());
        }
        let pointer = url.fragment().map(decode_pointer).transpose()?;
        url.set_fragment(None);
        let mut target = if url.as_str() == BASE {
            Schema {
                document: schema.document.clone(),
                path: String::new(),
                base: url,
            }
        } else {
            self.ids
                .get(&url)
                .cloned()
                .ok_or_else(|| anyhow!(INVALID))?
        };
        if let Some(pointer) = pointer {
            for token in pointer[1..].split('/') {
                target = target.child(&[&token.replace("~1", "/").replace("~0", "~")]);
                let value = target
                    .document
                    .pointer(&target.path)
                    .ok_or_else(|| anyhow!(INVALID))?;
                if value.get("$id").is_some()
                    && let Some(scoped) = self.ids.values().find(|entry| {
                        Arc::ptr_eq(&entry.document, &target.document) && entry.path == target.path
                    })
                {
                    target.base = scoped.base.clone();
                }
            }
        }
        Ok(target)
    }

    fn prepare(&mut self, schema: Schema, visited: &mut HashSet<SchemaKey>) -> Result<()> {
        let value = schema.value();
        if value.is_boolean() || !visited.insert(SchemaKey::new(&schema)) {
            return Ok(());
        }
        ensure!(value.is_object(), INVALID);
        if let Some(kind) = value.get("type") {
            let valid = |kind: &Value| kind.as_str().is_some_and(known_type);
            ensure!(
                valid(kind) || kind.as_array().is_some_and(|kinds| kinds.iter().all(valid)),
                INVALID
            );
        }
        if let Some(nullable) = value.get("nullable") {
            ensure!(
                value.get("type").is_some()
                    && nullable.is_boolean()
                    && (nullable == true || !declares_type(&value["type"], "null")),
                INVALID
            );
        }
        for (keywords, accepts) in [
            (OBJECT_SCHEMAS, Value::is_object as fn(&Value) -> bool),
            (ARRAY_SCHEMAS, Value::is_array),
            (&["required", "enum"], Value::is_array),
            (LIMITS, Value::is_number),
            (SIZES, Value::is_number),
            (&["$ref", "format", "pattern"], Value::is_string),
            (&["uniqueItems"], Value::is_boolean),
        ] {
            ensure!(
                keywords
                    .iter()
                    .all(|key| value.get(*key).is_none_or(accepts)),
                INVALID
            );
        }
        ensure!(
            value["enum"]
                .as_array()
                .is_none_or(|options| !options.is_empty()),
            INVALID
        );
        formats::prepare_limits(value)?;
        for expression in value["pattern"]
            .as_str()
            .into_iter()
            .chain(fields(&value["patternProperties"]).map(|(key, _)| key.as_str()))
        {
            if !self.patterns.contains_key(expression) {
                self.patterns
                    .insert(expression.to_owned(), formats::pattern(expression)?);
            }
        }

        if let Some(reference) = value["$ref"].as_str() {
            self.prepare(self.resolve(&schema, reference)?, visited)?;
        }
        for child in schema.subschemas() {
            self.prepare(child.scoped()?, visited)?;
        }
        Ok(())
    }

    pub(super) fn matches(&self, schema: &Schema, input: &Value) -> bool {
        self.evaluate(schema, input, &mut HashSet::new())
            .unwrap_or(false)
    }

    fn evaluate(
        &self,
        schema: &Schema,
        input: &Value,
        active: &mut HashSet<(SchemaKey, *const Value)>,
    ) -> Result<bool> {
        match schema.value() {
            Value::Bool(valid) => return Ok(*valid),
            Value::Object(_) => {}
            _ => return Ok(false),
        }
        let key = (SchemaKey::new(schema), std::ptr::from_ref(input));
        // A recursive schema can recur on its children, never on the same instance.
        ensure!(active.insert(key.clone()), INVALID);
        let result = self.assertions(schema, input, active);
        active.remove(&key);
        result
    }

    fn assertions(
        &self,
        schema: &Schema,
        input: &Value,
        active: &mut HashSet<(SchemaKey, *const Value)>,
    ) -> Result<bool> {
        let value = schema.value();
        let kind = match input {
            Value::Object(_) => "object",
            Value::Array(_) => "array",
            Value::String(_) => "string",
            Value::Number(_) => "number",
            Value::Bool(_) => "boolean",
            Value::Null => "null",
        };
        if (value.get("type").is_some()
            && value["type"]
                .as_array()
                .is_none_or(|types| !types.is_empty())
            && !declares_type(&value["type"], kind)
            && !(kind == "null" && value["nullable"] == true)
            && !(kind == "number"
                && declares_type(&value["type"], "integer")
                && input.as_f64().is_some_and(|n| n.fract() == 0.0)))
            || value
                .get("const")
                .is_some_and(|expected| !equal(input, expected))
            || value["enum"]
                .as_array()
                .is_some_and(|options| !options.iter().any(|expected| equal(input, expected)))
            || value["format"]
                .as_str()
                .is_some_and(|name| !formats::matches(name, input))
        {
            return Ok(false);
        }

        if let Some(reference) = value["$ref"].as_str()
            && !self.evaluate(&self.resolve(schema, reference)?, input, active)?
        {
            return Ok(false);
        }

        let mut check =
            |child: Schema, input: &Value| self.evaluate(&child.scoped()?, input, active);
        for child in schema.items("allOf") {
            if !check(child, input)? {
                return Ok(false);
            }
        }
        for keyword in ["anyOf", "oneOf"] {
            if value.get(keyword).is_some() {
                let mut matching = 0;
                for child in schema.items(keyword) {
                    if check(child, input)? {
                        matching += 1;
                        if keyword == "anyOf" {
                            break;
                        }
                    }
                }
                if matching != 1 {
                    return Ok(false);
                }
            }
        }
        if value.get("not").is_some() && check(schema.child(&["not"]), input)? {
            return Ok(false);
        }
        if value.get("if").is_some() && (value.get("then").is_some() || value.get("else").is_some())
        {
            let branch = if check(schema.child(&["if"]), input)? {
                "then"
            } else {
                "else"
            };
            if value.get(branch).is_some() && !check(schema.child(&[branch]), input)? {
                return Ok(false);
            }
        }

        match input {
            Value::String(string) => {
                Ok(
                    in_bounds(value, "minLength", "maxLength", string.chars().count())
                        && value["pattern"]
                            .as_str()
                            .is_none_or(|p| self.patterns[p].is_match(string))
                        && formats::limits_match(value, string),
                )
            }
            Value::Number(number) => Ok(numeric(value, number.as_f64().unwrap())),
            Value::Array(items) => {
                if !in_bounds(value, "minItems", "maxItems", items.len())
                    || (value["uniqueItems"] == true
                        && items.iter().enumerate().any(|(index, item)| {
                            items[..index].iter().any(|prior| equal(prior, item))
                        }))
                {
                    return Ok(false);
                }
                let tuple = value["items"].as_array();
                for (index, item) in items.iter().enumerate() {
                    let child = match tuple {
                        Some(rules) if index < rules.len() => {
                            Some(schema.child(&["items", &index.to_string()]))
                        }
                        Some(_) => value
                            .get("additionalItems")
                            .map(|_| schema.child(&["additionalItems"])),
                        None => value.get("items").map(|_| schema.child(&["items"])),
                    };
                    if let Some(child) = child
                        && !check(child, item)?
                    {
                        return Ok(false);
                    }
                }
                if value.get("contains").is_some() {
                    for item in items {
                        if check(schema.child(&["contains"]), item)? {
                            return Ok(true);
                        }
                    }
                    return Ok(false);
                }
                Ok(true)
            }
            Value::Object(object) => {
                if !in_bounds(value, "minProperties", "maxProperties", object.len())
                    || !required(&value["required"], object)
                {
                    return Ok(false);
                }
                for (key, member) in object {
                    if value.get("propertyNames").is_some() {
                        let name = Value::String(key.clone());
                        // A property's name is an instance separate from its value.
                        if !check(schema.child(&["propertyNames"]), &name)? {
                            return Ok(false);
                        }
                    }
                    let mut matched = value["properties"].get(key).is_some();
                    if matched && !check(schema.child(&["properties", key]), member)? {
                        return Ok(false);
                    }
                    for (expression, child) in schema.members("patternProperties") {
                        if self.patterns[expression].is_match(key) {
                            matched = true;
                            if !check(child, member)? {
                                return Ok(false);
                            }
                        }
                    }
                    if !matched
                        && value.get("additionalProperties").is_some()
                        && !check(schema.child(&["additionalProperties"]), member)?
                    {
                        return Ok(false);
                    }
                }
                for (key, rule) in schema.members("dependencies") {
                    if object.contains_key(key) {
                        let valid = if rule.value().is_array() {
                            required(rule.value(), object)
                        } else {
                            check(rule, input)?
                        };
                        if !valid {
                            return Ok(false);
                        }
                    }
                }
                Ok(true)
            }
            _ => Ok(true),
        }
    }
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct SchemaKey {
    document: *const Value,
    path: String,
}

impl SchemaKey {
    fn new(schema: &Schema) -> Self {
        Self {
            document: Arc::as_ptr(&schema.document),
            path: schema.path.clone(),
        }
    }
}

fn schema_url(base: &Url, reference: &str) -> Result<Url> {
    let mut url = base.join(reference)?;
    if url.fragment() == Some("") {
        url.set_fragment(None);
    }
    Ok(url)
}

fn decode_pointer(fragment: &str) -> Result<String> {
    let mut bytes = fragment.bytes();
    let mut decoded = Vec::new();
    while let Some(byte) = bytes.next() {
        let byte = if byte == b'%' {
            let mut hex = || {
                bytes
                    .next()
                    .and_then(|byte| (byte as char).to_digit(16))
                    .ok_or_else(|| anyhow!(INVALID))
            };
            (hex()? * 16 + hex()?) as u8
        } else {
            byte
        };
        decoded.push(byte);
    }
    let pointer = String::from_utf8(decoded)?;
    ensure!(pointer.starts_with('/'), INVALID);
    Ok(pointer)
}

fn fields(value: &Value) -> impl Iterator<Item = (&String, &Value)> {
    value.as_object().into_iter().flatten()
}

fn elements(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn known_type(kind: &str) -> bool {
    matches!(
        kind,
        "object" | "array" | "string" | "number" | "integer" | "boolean" | "null"
    )
}

fn declares_type(types: &Value, kind: &str) -> bool {
    types == kind || elements(types).iter().any(|value| value == kind)
}

fn required(names: &Value, object: &Map<String, Value>) -> bool {
    elements(names)
        .iter()
        .all(|key| key.as_str().is_some_and(|key| object.contains_key(key)))
}

fn equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, value)| b.get(key).is_some_and(|other| equal(value, other)))
        }
        _ => left == right,
    }
}

fn in_bounds(schema: &Value, min: &str, max: &str, count: usize) -> bool {
    schema[min]
        .as_f64()
        .is_none_or(|limit| count as f64 >= limit)
        && schema[max]
            .as_f64()
            .is_none_or(|limit| count as f64 <= limit)
}

fn numeric(schema: &Value, n: f64) -> bool {
    schema["minimum"].as_f64().is_none_or(|limit| n >= limit)
        && schema["maximum"].as_f64().is_none_or(|limit| n <= limit)
        && schema["exclusiveMinimum"]
            .as_f64()
            .is_none_or(|limit| n > limit)
        && schema["exclusiveMaximum"]
            .as_f64()
            .is_none_or(|limit| n < limit)
        && schema["multipleOf"].as_f64().is_none_or(|divisor| {
            let quotient = n / divisor;
            quotient.is_finite() && quotient.fract() == 0.0
        })
}
