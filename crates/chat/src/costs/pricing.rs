use super::*;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn count(value: f64) -> u64 {
    if value > 0.0 && value <= MAX_SAFE_INTEGER && value.fract() == 0.0 {
        value as u64
    } else {
        0
    }
}

fn token(value: &Value) -> u64 {
    count(value.as_f64().unwrap_or_default())
}

// Usage totals include both cache reads and writes in the input. Claude Code
// uses one-hour writes on subscriptions when no duration is reported.
fn totals(usage: &Value, provider: &str) -> [u64; 5] {
    let cached = token(&usage["cachedInput"]);
    let write = token(&usage["cacheWrite"]);
    let input = match usage.get("input") {
        Some(value) => count(number(value) - cached as f64 - write as f64),
        None => {
            let derived = count(number(&usage["uncachedInput"]) - write as f64);
            if derived == 0 {
                token(&usage["directInput"])
            } else {
                derived
            }
        }
    };
    let (write, write1h) = if provider == "claude" {
        (0, write)
    } else {
        (write, 0)
    };
    [input, cached, write, write1h, token(&usage["output"])]
}

pub(super) fn price_of(tokens: &Value, rates: &Value) -> f64 {
    KINDS
        .iter()
        .map(|kind| number(&tokens[*kind]) * number(&rates[*kind]))
        .sum::<f64>()
        / 1e6
}

#[derive(Default)]
pub(super) struct Price {
    pub lines: Vec<Value>,
    pub usd: Option<f64>,
    pub unpriced: i64,
    pub approximate: bool,
}

impl Price {
    pub fn settle(lines: Vec<Value>, imported: bool) -> Self {
        let mut unpriced = 0;
        let mut usd = None;
        let mut guessed = 0.0;
        for line in &lines {
            if let Some(amount) = line["usd"].as_f64() {
                *usd.get_or_insert(0.0) += amount;
                if line["approximate"].yes() {
                    guessed += amount;
                }
            } else {
                unpriced += 1;
            }
        }
        // Small rounding differences in provider totals do not relabel a run.
        Self {
            lines,
            usd,
            unpriced,
            approximate: imported || guessed > usd.unwrap_or_default() * 0.01,
        }
    }

    pub fn dominant_model(&self) -> &str {
        // Reverse ties so the earliest line wins, as in the stable JS sort.
        self.lines
            .iter()
            .rev()
            .max_by(|a, b| number(&a["usd"]).total_cmp(&number(&b["usd"])))
            .map_or("", |line| line["model"].s())
    }

    pub fn lines_json(&self) -> Result<String> {
        Ok(serde_json::to_string(&self.lines)?)
    }
}

pub(super) fn price_run(
    provider: &str,
    requests: &[Value],
    usage: &Value,
    at: i64,
    imported: bool,
    mut lookup: impl FnMut(&str) -> Option<Value>,
) -> Price {
    let mut lines: Vec<Value> = Vec::new();
    let mut positions = HashMap::new();
    let mut sums = [0u64; KINDS.len()];
    let mut add =
        |tokens: [u64; KINDS.len()], context: &Value, at: Option<i64>, approximate: bool, size| {
            if tokens.iter().all(|count| *count == 0) {
                return;
            }
            let model = context["model"].s();
            let speed = &context["speed"];
            let rate = rate_key(provider, model).and_then(|key| lookup(&key));
            let terms = rate
                .as_ref()
                .map(|rate| applied(rate, provider, size, at.unwrap_or(i64::MAX), speed));
            let mut line = json!({"model": model});
            if speed.yes() {
                line["speed"] = speed.clone();
            }
            if let Some(terms) = &terms {
                if terms.long {
                    line["long"] = json!(true);
                }
                if terms.peak {
                    line["peak"] = json!(true);
                }
            }
            if approximate || terms.as_ref().is_some_and(|terms| !terms.known) {
                line["approximate"] = json!(true);
            }
            // Rates distinguish peak and off-peak calls and any other terms that
            // change within one run. Keep pricing terms with the original counts.
            let id = json!([line, terms.as_ref().map(|terms| &terms.rates)]).to_string();
            let position = positions.entry(id).or_insert(lines.len());
            if *position == lines.len() {
                for (kind, count) in KINDS.into_iter().zip(tokens) {
                    line[kind] = json!(count);
                }
                line["requests"] = json!(1);
                line["usd"] = Value::Null;
                if let (Some(rate), Some(terms)) = (rate, &terms) {
                    line["rates"] = terms.rates.clone();
                    line["asOf"] = rate["asOf"].clone();
                    line["source"] = rate["source"].clone();
                }
                lines.push(line);
            } else {
                let line = &mut lines[*position];
                line["requests"] = json!(line["requests"].n() + 1);
                for (kind, count) in KINDS.into_iter().zip(tokens) {
                    line[kind] = json!(
                        line[kind]
                            .as_u64()
                            .unwrap_or_default()
                            .saturating_add(count)
                    );
                }
            }
            if let Some(terms) = terms {
                let line = &mut lines[*position];
                line["usd"] = json!(price_of(line, &terms.rates));
            }
        };
    for request in requests {
        let tokens = KINDS.map(|kind| token(&request[kind]));
        for (sum, count) in sums.iter_mut().zip(tokens) {
            *sum = sum.saturating_add(count);
        }
        let size = tokens[..4].iter().sum::<u64>();
        let at = request
            .get("at")
            .map(number)
            .filter(|time| time.is_finite())
            .map(|time| time as i64);
        add(tokens, request, at, request["approximate"].yes(), size);
    }
    if usage.yes() {
        let total = totals(usage, provider);
        // Both cache-write durations are one total in the final usage report.
        let extra_write = (total[2] + total[3]).saturating_sub(sums[2].saturating_add(sums[3]));
        let (write, write1h) = if provider == "claude" {
            (0, extra_write)
        } else {
            (extra_write, 0)
        };
        let rest = [
            total[0].saturating_sub(sums[0]),
            total[1].saturating_sub(sums[1]),
            write,
            write1h,
            total[4].saturating_sub(sums[4]),
        ];
        let model = if usage["models"].yes() {
            ""
        } else {
            usage["model"].s()
        };
        add(rest, &json!({"model": model}), Some(at), true, 0);
    }
    Price::settle(lines, imported)
}
