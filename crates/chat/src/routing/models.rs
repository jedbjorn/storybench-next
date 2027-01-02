use super::*;
use std::{cmp::Ordering, sync::LazyLock};

const LEAD_ORDER: [&str; 3] = ["codex", "claude", "opencode"];

pub(super) fn catalog(client: &Value, info: &Value) -> Value {
    let signed_out = info["signInRequired"].yes();
    let mut models = Vec::new();
    if !signed_out {
        for item in info["models"].rows() {
            let id = &item["id"];
            if !id.yes() || !valid_model(id) {
                continue;
            }
            let efforts: Vec<_> = item["efforts"]
                .rows()
                .iter()
                .filter(|effort| effort.yes() && valid_effort(effort))
                .collect();
            let name = if item["name"].yes() {
                &item["name"]
            } else {
                id
            };
            let mut model = json!({"id": id, "name": name, "efforts": efforts});
            if item["default"].yes() {
                model["default"] = json!(true);
            }
            if efforts.contains(&&item["defaultEffort"]) {
                model["defaultEffort"] = item["defaultEffort"].clone();
            }
            models.push(model);
        }
    }
    let mut output = client.only(&["id", "name"]);
    if info["version"].yes() {
        output["version"] = info["version"].clone();
    }
    if signed_out {
        output["signInRequired"] = json!(true);
    }
    if info["error"].yes() {
        output["error"] = info["error"].clone();
    }
    output["models"] = json!(models);
    output
}

pub(crate) fn model<'a>(catalog: &'a Value, id: &str) -> Option<&'a Value> {
    catalog["models"].rows().iter().find(|row| {
        if id.is_empty() {
            row["default"].yes()
        } else {
            row["id"] == id
        }
    })
}

struct Family {
    name: &'static str,
    native: &'static str,
    word: Regex,
    before: Regex,
    after: Regex,
}

impl Family {
    fn new(name: &'static str, native: &'static str) -> Self {
        let family = name.to_ascii_lowercase();
        let version = r"([0-9]{1,2}(?:[. _-][0-9]{1,2}){0,2})";
        Self {
            name,
            native,
            word: Regex::new(&format!(r"(?-u:\b){family}(?-u:\b)")).unwrap(),
            before: Regex::new(&format!(r"(?:^|[^a-z0-9]){version}[ ._-]+{family}(?-u:\b)"))
                .unwrap(),
            after: Regex::new(&format!(r"(?-u:\b){family}[ ._-]+{version}(?:[^0-9]|$)")).unwrap(),
        }
    }

    fn version(&self, name: &str, id: &str) -> u32 {
        [name, id]
            .into_iter()
            .find_map(|value| {
                let version = self
                    .before
                    .captures(value)
                    .or_else(|| self.after.captures(value))?;
                Some(
                    version[1]
                        .split(['.', ' ', '_', '-'])
                        .zip([10000, 100, 1])
                        .map(|(part, weight)| part.parse::<u32>().unwrap() * weight)
                        .sum(),
                )
            })
            .unwrap_or(0)
    }
}

static ASTRA: LazyLock<Family> = LazyLock::new(|| Family::new("Astra", "codex"));
static SOL: LazyLock<Family> = LazyLock::new(|| Family::new("Sol", "codex"));
static FABLE: LazyLock<Family> = LazyLock::new(|| Family::new("Fable", "claude"));
static OPUS: LazyLock<Family> = LazyLock::new(|| Family::new("Opus", "claude"));
static SONNET: LazyLock<Family> = LazyLock::new(|| Family::new("Sonnet", "claude"));
static PARENTHESES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\([^)]*\)").unwrap());
static SPECIALIZED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?-u:\b)(pro|healthcare|mini|nano|fast|thinking|preview|beta|retired)(?-u:\b)")
        .unwrap()
});

struct Match<'a> {
    provider: &'a str,
    id: &'a str,
    version: u32,
    effort: &'a str,
}

fn advertised_effort<'a>(model: &'a Value, wanted: &str) -> Option<&'a str> {
    model["efforts"]
        .rows()
        .iter()
        .map(Json::s)
        .find(|effort| effort.eq_ignore_ascii_case(wanted))
}

// Rank by identifier, then accents, then case. Most IDs are ASCII. For
// accented aliases, compare canonical spellings with the same base letters.
fn compare_ids(a: &str, b: &str) -> Ordering {
    use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
    fn primary(c: char) -> u32 {
        const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%\x60^+<=>|~$";
        match PUNCTUATION.find(c) {
            Some(rank) => rank as u32,
            None => c.to_ascii_lowercase() as u32 + 32,
        }
    }
    if a.is_ascii() && b.is_ascii() {
        return a
            .chars()
            .map(primary)
            .cmp(b.chars().map(primary))
            .then_with(|| b.cmp(a));
    }
    fn key(text: &str) -> (Vec<u32>, Vec<u32>, Vec<bool>) {
        // Standard Latin accents in the desktop's default collation.
        const ACCENTS: [char; 15] = [
            '\u{301}', '\u{300}', '\u{306}', '\u{302}', '\u{30c}', '\u{30a}', '\u{308}', '\u{30b}',
            '\u{303}', '\u{307}', '\u{338}', '\u{327}', '\u{328}', '\u{304}', '\u{309}',
        ];
        let mut letters = vec![];
        let mut accents = vec![];
        let mut case = vec![];
        for c in text.nfd() {
            if is_combining_mark(c) {
                let rank = ACCENTS
                    .iter()
                    .position(|&a| a == c)
                    .map_or(c as u32, |v| v as u32);
                accents.push(rank + 1);
            } else {
                letters.extend(c.to_lowercase().map(primary));
                accents.push(0);
                case.push(c.is_uppercase());
            }
        }
        (letters, accents, case)
    }
    key(a).cmp(&key(b))
}

fn selector(provider: &str, model: &str, effort: &str) -> Value {
    json!({"provider": provider, "model": model, "effort": effort})
}

fn family_choice<'a>(
    entries: impl Iterator<Item = (&'a str, &'a Value)>,
    family: &Family,
    effort: &str,
) -> Result<Value, &'static str> {
    let mut found_family = false;
    let best = entries
        .filter_map(|(provider, row)| {
            let id = row["id"].s();
            let suffix = id.rsplit('/').next().unwrap_or(id).to_ascii_lowercase();
            let name = row["name"].s().to_ascii_lowercase();
            let searchable = format!("{suffix} {}", PARENTHESES.replace_all(&name, ""));
            if id == "default"
                || !family.word.is_match(&searchable)
                || SPECIALIZED.is_match(&searchable)
            {
                return None;
            }
            found_family = true;
            let effort = if effort.is_empty() {
                ""
            } else {
                advertised_effort(row, effort)?
            };
            Some(Match {
                provider,
                id,
                effort,
                version: family.version(&name, &suffix),
            })
        })
        .min_by(|a, b| {
            b.version
                .cmp(&a.version)
                .then_with(|| (b.provider == family.native).cmp(&(a.provider == family.native)))
                .then_with(|| {
                    b.id.eq_ignore_ascii_case(family.name)
                        .cmp(&a.id.eq_ignore_ascii_case(family.name))
                })
                .then_with(|| compare_ids(a.provider, b.provider))
                .then_with(|| compare_ids(a.id, b.id))
        });
    match best {
        Some(row) => Ok(selector(row.provider, row.id, row.effort)),
        None if found_family => Err("Effort unavailable"),
        None => Err("Model unavailable"),
    }
}

fn account(id: &str) -> &str {
    id.split('/').next().unwrap_or(id)
}

pub(crate) fn lead_model(catalog: &Value) -> String {
    let models = catalog["models"].rows();
    if catalog["signInRequired"].yes() || models.is_empty() {
        return String::new();
    }
    let provider = catalog["id"].s();
    let (families, prefix): (&[&Family], _) = match provider {
        "codex" => (&[&SOL], None),
        "claude" => (&[&SONNET], None),
        "opencode" => {
            let first = account(models[0]["id"].s());
            let selected = match model(catalog, "") {
                Some(default) => account(default["id"].s()),
                None if models.iter().all(|row| account(row["id"].s()) == first) => first,
                None => return String::new(),
            };
            (&[&SOL, &SONNET], Some(format!("{selected}/")))
        }
        _ => return String::new(),
    };
    for family in families {
        let eligible = models
            .iter()
            .filter(|row| {
                prefix
                    .as_ref()
                    .is_none_or(|prefix| row["id"].s().starts_with(prefix))
            })
            .map(|row| (provider, row));
        if let Ok(choice) = family_choice(eligible, family, "") {
            return choice["model"].s().to_owned();
        }
    }
    String::new()
}

pub(super) fn preferred_lead(catalog: &Value) -> Option<Value> {
    let id = lead_model(catalog);
    if id.is_empty() {
        return None;
    }
    let effort = model(catalog, &id).and_then(|row| advertised_effort(row, "high"));
    Some(selector(catalog["id"].s(), &id, effort.unwrap_or_default()))
}

pub(super) fn ordered_lead(clients: &[Value]) -> impl Iterator<Item = &Value> {
    LEAD_ORDER
        .into_iter()
        .filter_map(|id| clients.iter().find(|row| row["id"] == id))
}

pub(super) fn lead_defaults(catalogs: &[Value]) -> Vec<Value> {
    let (with_models, empty): (Vec<_>, Vec<_>) = catalogs
        .iter()
        .partition(|catalog| !catalog["models"].rows().is_empty());
    with_models
        .into_iter()
        .chain(empty)
        .map(|row| selector(row["id"].s(), "", ""))
        .collect()
}

type Route = (&'static LazyLock<Family>, &'static str);
const DESIGN: &[Route] = &[(&ASTRA, "high"), (&FABLE, "high"), (&OPUS, "high")];
const STANDARD: &[Route] = &[(&SONNET, "high"), (&SOL, "high")];
const BALANCED_EDIT: &[Route] = &[(&OPUS, "medium"), (&SONNET, "high"), (&SOL, "high")];
const FINISHING: &[Route] = &[(&OPUS, "high"), (&ASTRA, "medium")];

pub(super) fn recommendations(catalogs: &[Value], preset: &str, role: &str) -> Vec<Value> {
    if role == "lead" {
        let available: Vec<_> = ordered_lead(catalogs)
            .filter(|row| !row["signInRequired"].yes())
            .cloned()
            .collect();
        let preferred: Vec<_> = available.iter().filter_map(preferred_lead).collect();
        let choices = if preferred.is_empty() {
            lead_defaults(&available)
        } else {
            preferred
        };
        return choices
            .into_iter()
            .map(|choice| json!({"choice": choice}))
            .collect();
    }
    let routes: &[Route] = match (preset, role) {
        ("eco", "design") => &[(&OPUS, "medium"), (&ASTRA, "medium"), (&FABLE, "medium")],
        ("eco", _) => STANDARD,
        ("quality", "research") => &[(&FABLE, "medium"), (&ASTRA, "high")],
        ("quality", "bulk" | "review") => FINISHING,
        (_, "design") => DESIGN,
        (_, "review") => &[(&OPUS, "medium"), (&ASTRA, "high"), (&FABLE, "high")],
        _ => BALANCED_EDIT,
    };
    routes
        .iter()
        .map(|(family, effort)| {
            let entries = catalogs.iter().flat_map(|catalog| {
                catalog["models"]
                    .rows()
                    .iter()
                    .map(|model| (catalog["id"].s(), model))
            });
            match family_choice(entries, family, effort) {
                Ok(choice) => json!({"family": family.name, "effort": effort, "choice": choice}),
                Err(reason) => {
                    json!({"family": family.name, "effort": effort, "unavailable": reason})
                }
            }
        })
        .collect()
}
