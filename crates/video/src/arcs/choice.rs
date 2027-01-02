use crate::{rows, text};
use serde_json::{Value, json};

pub(super) fn chosen_indexes(chosen: &Value) -> Vec<usize> {
    if let Some(indexes) = chosen["indexes"].as_array() {
        return indexes.iter().filter_map(index).collect();
    }
    index(&chosen["index"]).into_iter().collect()
}

fn index(value: &Value) -> Option<usize> {
    value.as_u64().and_then(|n| usize::try_from(n).ok())
}

fn videos(doc: &Value) -> u64 {
    rows(&doc["beats"])
        .last()
        .and_then(|beat| beat["episode"].as_u64())
        .unwrap_or(1)
}

pub(super) fn combine_options(documents: &[&Value], separate: bool) -> (Value, String) {
    if let [doc] = documents {
        return (doc["beats"].clone(), text(&doc["title"]).to_owned());
    }
    let title = documents
        .iter()
        .map(|d| text(&d["title"]))
        .collect::<Vec<_>>()
        .join(" + ");
    let mut beats = Vec::new();
    let mut offset = 0;
    for doc in documents {
        for beat in rows(&doc["beats"]) {
            let mut beat = beat.clone();
            if separate {
                beat["episode"] = json!(offset + beat["episode"].as_u64().unwrap_or(1));
            }
            beats.push(beat);
        }
        offset += videos(doc);
    }
    (Value::Array(beats), title)
}

pub(super) fn option_for_episode<'a>(documents: &[&'a Value], episode: u64) -> Option<&'a Value> {
    let mut last = 0;
    documents.iter().copied().find(|doc| {
        last += videos(doc);
        episode <= last
    })
}
