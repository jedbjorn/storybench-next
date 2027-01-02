use super::*;
pub(crate) const FIELDS: [&str; 8] = [
    "input",
    "uncachedInput",
    "directInput",
    "cachedInput",
    "cacheWrite",
    "output",
    "reasoning",
    "total",
];
pub(crate) fn count(v: &Value) -> Option<u64> {
    integer(v)?.try_into().ok()
}
pub(crate) fn add(values: &[&Value]) -> Value {
    let mut result = 0;
    for value in values {
        let Some(n) = count(value) else {
            return Value::Null;
        };
        result += n;
        if result > 9_007_199_254_740_991 {
            return Value::Null;
        }
    }
    json!(result)
}
pub(crate) fn sub(v: &Value, prev: &Value) -> Value {
    json!(
        count(v)
            .zip(count(prev))
            .and_then(|(a, b)| a.checked_sub(b))
    )
}
pub(crate) fn snapshot(tokens: &Value, model: &str, complete: bool) -> Value {
    let mut result = json!({});
    for k in FIELDS {
        if let Some(n) = count(&tokens[k]) {
            result[k] = json!(n)
        }
    }
    if result.as_object().unwrap().is_empty() {
        return Value::Null;
    }
    if !model.trim_matches(js_whitespace).is_empty() {
        result["model"] = json!(head(model.trim_matches(js_whitespace), 200))
    }
    result["complete"] = json!(complete);
    result
}
pub(crate) fn combine(parts: &[Value]) -> Value {
    let mut totals = json!({});
    let mut partial = vec![];
    for key in FIELDS {
        let mut total = None;
        let mut missing = false;
        for usage in parts {
            if let Some(n) = count(&usage[key]) {
                total = Some(total.unwrap_or(0u64).saturating_add(n))
            } else {
                missing = true
            }
            if usage["partial"].rows().iter().any(|k| k == key) {
                missing = true
            }
        }
        let Some(n) = total.filter(|n| *n <= 9_007_199_254_740_991) else {
            continue;
        };
        totals[key] = json!(n);
        if missing {
            partial.push(key)
        }
    }
    let mut models = vec![];
    for item in parts {
        if item["models"].is_array() {
            for m in item["models"].rows() {
                unique(&mut models, m.s())
            }
        } else if item["model"].yes() {
            unique(&mut models, item["model"].s())
        }
    }
    let mut data = snapshot(
        &totals,
        if models.len() == 1 { models[0] } else { "" },
        parts.iter().all(|p| p["complete"] == true),
    );
    if !data.is_null() {
        if models.len() > 1 {
            data["models"] = json!(models)
        }
        if !partial.is_empty() {
            data["partial"] = json!(partial)
        }
    }
    data
}
fn summary(parts: &[Value]) -> Value {
    let mut total = combine(parts);
    total["reported"] = json!(parts.iter().filter(|p| p.yes()).count());
    total["invocations"] = json!(parts.len());
    total
}
pub(crate) fn summarize(lead: &[Value], workers: &[Value]) -> Value {
    let mut result = summary(&[lead, workers].concat());
    result["lead"] = summary(lead);
    result["workers"] = summary(workers);
    result
}
pub(crate) fn idle_compaction(provider: &str, state: &Value, now: i64) -> Option<Value> {
    let minutes = match provider {
        "claude" => 50,
        "codex" => 20,
        _ => return None,
    };
    let tokens = count(&state["tokens"])?;
    let elapsed = now - count(&state["idle"])? as i64;
    (tokens >= 150000 && elapsed >= minutes * 60_000)
        .then(|| json!({"idleMinutes":elapsed/60_000,"before":tokens}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_fields_do_not_zero_known_counts() {
        let one = json!({"model":"one","input":20,"output":6,"complete":true});
        let two = json!({"model":"two","input":100,"complete":true});
        let total = combine(&[one.clone(), two]);
        assert_eq!(
            total,
            json!({"models":["one","two"],"input":120,"output":6,"partial":["output"],"complete":true})
        );
        assert_eq!(
            combine(&[one, Value::Null])["partial"],
            json!(["input", "output"])
        );
        assert_eq!(
            summarize(&[], &[])["workers"],
            json!({"reported":0,"invocations":0})
        );
    }
    #[test]
    fn compact_only_idle_native_clients() {
        let state = json!({"tokens":150000,"idle":100});
        assert!(idle_compaction("codex", &state, 1_200_099).is_none());
        assert_eq!(
            idle_compaction("codex", &state, 1_200_100).unwrap()["idleMinutes"],
            20
        );
        assert!(idle_compaction("claude", &state, 1_200_100).is_none());
        assert!(idle_compaction("claude", &state, 3_000_100).is_some());
        assert!(idle_compaction("opencode", &state, 50_000_000).is_none());
    }
}
