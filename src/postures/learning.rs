use std::{collections::HashSet, path::Path};

use serde_json::{Value, json};
use storybench_core::{Result, error, now, uuid};
use storybench_store::Store;

use crate::admin::{array, check, length_is, text};

use super::{
    Location, OBSERVATION_LIMIT, line, preference_key, project_id, revision, strict, topic_key,
    trigger, uuid_field, visible,
};

pub fn host(store: &Store, op: &str, data: Value) -> Result<Value> {
    if op == "record-observation" {
        let id = uuid_field(&data["id"])?;
        return record_observation(store, &data["input"], id, |_, _| Ok(()));
    }
    let folder = Path::new(text(&data["folder"]));
    let id = project_id(&data["projectId"])?;
    match op {
        "posture-context" => super::posture_context(folder, id),
        "observations" => {
            let state = Location::new(folder, id, false)?.load()?;
            Ok(json!({"items":state["items"], "revision":state["revision"]}))
        }
        "compact-observations" => compact(folder, id, &data),
        _ => Err(error(400, "Unknown posture host operation.")),
    }
}

fn active_observation(item: &Value) -> bool {
    item.get("learning").is_some() && item["status"] == "active"
}

fn learned_entry(topic: &str, decision: &str, id: &str, learning: Value) -> Value {
    json!({
        "topic":topic, "decision":decision, "scope":"production", "rationale":"",
        "source":if learning.get("trigger").is_some() { "Learned" } else { "Distilled" },
        "id":id, "lineage": id, "learning":learning, "status":"active", "createdAt":now()
    })
}

pub(super) fn record_observation(
    store: &Store,
    request: &Value,
    id: &str,
    capture: impl FnOnce(&str, &str) -> Result<()>,
) -> Result<Value> {
    strict(request, &["projectId", "topic", "decision", "trigger"])?;
    let project = project_id(&request["projectId"])?;
    let topic = line(&request["topic"], 64, true)?;
    let decision = line(&request["decision"], 500, true)?;
    trigger(&request["trigger"])?;
    let target = Location::new(&store.project_folder(project)?, project, true)?;
    target.lock(|| {
        let mut data = target.load()?;
        let next = learned_entry(topic, decision, id, json!({"trigger":request["trigger"]}));
        let rows = data["items"].as_array_mut().expect("validated decisions");
        let visible = rows
            .iter()
            .filter(|item| visible(item, project))
            .collect::<Vec<_>>();
        let key = preference_key(&next);
        if visible.iter().any(|item| preference_key(item) == key) {
            return Ok(json!({"result":"dedup"}));
        }
        let topic = topic_key(topic);
        if visible.iter().any(|item| {
            item["scope"] == "output"
                && item["status"] == "active"
                && topic_key(text(&item["topic"])) == topic
        }) {
            return Ok(json!({"result":"skipped"}));
        }
        if visible
            .iter()
            .filter(|item| active_observation(item))
            .count()
            >= OBSERVATION_LIMIT
        {
            return Ok(json!({"result":"full"}));
        }
        rows.insert(0, next);
        target.save(&mut data, true, || capture(project, id))?;
        Ok(json!({"result":"recorded"}))
    })
}

fn compact(folder: &Path, id: &str, input: &Value) -> Result<Value> {
    let target = Location::new(folder, id, false)?;
    let expected = revision(&input["revision"])?;
    if !target.dir.is_dir() {
        return Ok(json!(false));
    }
    target.lock(|| {
        let current = Location::new(folder, id, false)?;
        if target.dir != current.dir || target.id != current.id {
            return Ok(json!(false));
        }
        let mut data = target.load()?;
        if data["revision"] != expected {
            return Ok(json!(false));
        }
        let rows = data["items"].as_array_mut().expect("validated decisions");
        let active = rows
            .iter()
            .filter(|item| active_observation(item))
            .collect::<Vec<_>>();
        if active.len() < OBSERVATION_LIMIT {
            return Ok(json!(false));
        }
        check(
            length_is(&input["preferences"], 1, 20)
                && length_is(&input["covered"], 1, OBSERVATION_LIMIT),
            "Invalid distilled preferences.",
        )?;
        let number = |value: &Value| {
            value
                .as_u64()
                .filter(|&n| (1..=OBSERVATION_LIMIT as u64).contains(&n))
                .map(|n| n as usize)
                .ok_or_else(|| error(400, "Invalid observation number."))
        };
        let covered = array(&input["covered"])
            .iter()
            .map(number)
            .collect::<Result<HashSet<_>>>()?;
        let mut next = Vec::new();
        let mut keys = HashSet::new();
        for preference in array(&input["preferences"]) {
            strict(preference, &["topic", "decision", "sources"])?;
            let topic = line(&preference["topic"], 64, true)?;
            let decision = line(&preference["decision"], 500, true)?;
            check(
                length_is(&preference["sources"], 1, OBSERVATION_LIMIT),
                "Invalid distilled preference sources.",
            )?;
            let sources = array(&preference["sources"])
                .iter()
                .map(|n| Ok(active[number(n)? - 1]["id"].clone()))
                .collect::<Result<Vec<_>>>()?;
            let row = learned_entry(topic, decision, &uuid(), json!({"sources":sources}));
            let key = preference_key(&row);
            check(
                !rows.iter().any(|item| {
                    item.get("outputId").is_none()
                        && (item["status"] == "retired"
                            || (item["status"] == "active" && item.get("learning").is_none()))
                        && preference_key(item) == key
                }),
                "Distillation conflicts with a creator decision.",
            )?;
            check(keys.insert(key), "Duplicate distilled preference.")?;
            next.push(row);
        }
        let replaced = covered
            .into_iter()
            .map(|n| text(&active[n - 1]["id"]).to_owned())
            .collect::<HashSet<_>>();
        for item in rows.iter_mut() {
            if replaced.contains(text(&item["id"])) {
                item["status"] = json!("superseded");
            }
        }
        rows.splice(0..0, next);
        target.save(&mut data, true, || Ok(()))?;
        Ok(json!(true))
    })
}
