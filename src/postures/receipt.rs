use std::{
    collections::{HashSet, VecDeque},
    sync::{LazyLock, Mutex, MutexGuard},
};

use regex::Regex;
use serde_json::{Value, json};
use storybench_core::{Result, error, uuid};
use storybench_store::Store;

use super::{
    FIELDS, TOPIC_VARIANTS, Topic, change_posture, fields, key, project_id, read_postures,
    same_decision, strict, topic_key,
};
use crate::admin::{array, check, text, truthy};

const MAX_PENDING: usize = 32;
const FILLER: &str = "an and are as at be by do for from has have in into is it no of on or our out so than that the their them then this to up we will with your all always any each every just keep must never only should use using video videos slide slides production output series episode episodes";
static TOKENS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]{2,}").expect("posture token pattern"));
static FILLER_WORDS: LazyLock<HashSet<&str>> =
    LazyLock::new(|| FILLER.split_whitespace().collect());

#[derive(Default)]
pub struct PostureSession {
    pending: Mutex<VecDeque<Pending>>,
}

struct Pending {
    receipt: String,
    root: std::path::PathBuf,
    id: String,
    revision: Value,
    matches: Vec<Value>,
    input: Value,
}

impl PostureSession {
    fn pending(&self) -> MutexGuard<'_, VecDeque<Pending>> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn call(&self, store: &Store, name: &str, args: &Value) -> Result<Value> {
        check(name == "record_posture", "Unknown posture tool.")?;
        let id = project_id(&args["projectId"])?;
        for field in ["receipt", "resolve"] {
            if let Some(value) = args.get(field) {
                check(value.is_string(), format!("Expected a string for {field}."))?;
            }
        }
        let allowed = [FIELDS, &["projectId", "receipt", "resolve"]].concat();
        strict(args, &allowed)?;
        let folder = store.project_folder(id)?;
        let state = read_postures(&folder, id, &Value::Null)?;
        let revision = &state["revision"];
        let items = array(&state["items"]);
        let propose = |input: Value,
                       result: &str,
                       pending: &mut VecDeque<Pending>|
         -> Result<Value> {
            let active = items
                .iter()
                .filter(|item| !truthy(&item["learned"]) && item["scope"] == input["scope"])
                .collect::<Vec<_>>();
            if active.iter().any(|item| same_decision(item, &input)) {
                return Ok(json!({"result":"dedup"}));
            }
            let matches = related(&active, &input);
            if matches.is_empty() {
                let mut next = input;
                next["revision"] = revision.clone();
                next["action"] = json!("add");
                change_posture(&folder, id, &next)?;
                return Ok(json!({"result":result}));
            }
            let token: String = uuid().chars().filter(|&ch| ch != '-').take(12).collect();
            if pending.len() >= MAX_PENDING {
                pending.pop_front();
            }
            let mut next = "Pending. Call record_posture with only projectId, receipt and resolve. Use \"dedup 1\" for equivalent, \"supersede 1\" for reversal, \"refine 1\" for a more precise replacement (use the matching number), or \"coexist\" for independent decisions.".to_owned();
            if input["scope"] == "production" {
                next.push_str(" Use \"exception\" if this applies only to this production.");
            }
            let candidates = matches.iter().enumerate().map(|(index, item)| json!({"number":index+1, "topic":item["topic"], "decision":item["decision"]})).collect::<Vec<_>>();
            let response = json!({"receipt":token, "scope":input["scope"], "candidates":candidates, "next":next});
            pending.push_back(Pending {
                receipt: token,
                root: store.root.clone(),
                id: id.into(),
                revision: revision.clone(),
                matches,
                input,
            });
            Ok(response)
        };
        let mut pending = self.pending();
        if args.get("receipt").is_none() && args.get("resolve").is_none() {
            let mut input = fields(args, true)?;
            if input.get("scope").is_none() {
                input["scope"] = json!("production");
            }
            if !truthy(&input["source"]) {
                input["source"] = json!("Lead chat");
            }
            return propose(input, "recorded", &mut pending);
        }
        let receipt = text(&args["receipt"]);
        let saved = pending
            .iter()
            .find(|saved| saved.receipt == receipt && saved.id == id && saved.root == store.root)
            .ok_or_else(|| error(400, "Unknown receipt. Record the decision again."))?;
        if saved.revision != *revision {
            return Err(error(
                409,
                "Decisions changed. Record the original proposal again with record_posture, omitting receipt and resolve.",
            ));
        }
        check(
            FIELDS.iter().all(|field| args.get(field).is_none()),
            "Supply only projectId, receipt and resolve.",
        )?;
        let resolve = text(&args["resolve"]);
        let mut input = saved.input.clone();
        let response = if resolve == "exception" && input["scope"] == "production" {
            input["scope"] = json!("output");
            propose(input, "exception", &mut pending)?
        } else {
            let mut prior = None;
            let mut choice = "coexist";
            if let Some((action, number)) = resolve.split_once(' ')
                && matches!(action, "dedup" | "supersede" | "refine")
            {
                let index = ["1", "2", "3", "4"].iter().position(|&n| n == number);
                prior = index.and_then(|index| saved.matches.get(index));
                choice = action;
            }
            check(
                resolve == "coexist" || prior.is_some(),
                "Use the receipt instructions and a listed candidate number.",
            )?;
            if choice != "dedup" {
                input["revision"] = revision.clone();
                if let Some(prior) = prior {
                    input["action"] = json!("edit");
                    input["id"] = prior["id"].clone();
                } else {
                    input["action"] = json!("add");
                }
                if choice == "supersede" && input.get("rationale").is_none() {
                    input["rationale"] = json!("");
                }
                change_posture(&folder, id, &input)?;
            }
            json!({"result":choice})
        };
        pending.retain(|saved| saved.receipt != receipt);
        Ok(response)
    }
}

fn words(value: &str) -> HashSet<&str> {
    TOKENS
        .find_iter(value)
        .map(|token| token.as_str())
        .filter(|word| !FILLER_WORDS.contains(word))
        .collect()
}

fn related(items: &[&Value], input: &Value) -> Vec<Value> {
    let topic = key(text(&input["topic"]));
    let variant = match topic_key(text(&input["topic"])) {
        Topic::Variant(index) => Some(&TOPIC_VARIANTS[index]),
        _ => None,
    };
    let terms = format!("{topic} {}", key(text(&input["decision"])));
    let tokens = words(&terms);
    let mut scores = items
        .iter()
        .filter_map(|item| {
            let name = text(&item["topic"]);
            let normalized = key(name);
            let terms = format!("{normalized} {}", key(text(&item["decision"])));
            let common = words(&terms).intersection(&tokens).count();
            let score = if topic == normalized {
                1000
            } else if variant.is_some_and(|pattern| pattern.is_match(name)) {
                500
            } else {
                0
            };
            (score + common > 0).then_some((*item, score + common))
        })
        .collect::<Vec<_>>();
    scores.sort_by(|(_, a), (_, b)| b.cmp(a));
    scores
        .into_iter()
        .take(4)
        .map(|(item, _)| item.clone())
        .collect()
}
