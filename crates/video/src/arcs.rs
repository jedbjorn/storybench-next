//! Saved Story proposals, creator choices, and worker-facing pitch operations.

mod choice;
mod document;
mod flow;
mod store;
#[cfg(test)]
mod tests;

pub use document::{ARC_TEMPLATE, render_arc};
pub use flow::{
    arc_context, browser_arcs, check_arc_choice, discuss_arcs, pitch_prompt, resolve_arcs,
    save_pitches, submit_pitches,
};
pub use store::{
    arc_index, assert_arc_inputs, capture_arc_draft, decide_arc, read_arc_state,
    read_story_options, save_arc_round,
};

use serde_json::Value;

fn equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| equal(v, w)))
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(v, w)| equal(v, w))
        }
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        _ => a == b,
    }
}

fn string_len(value: &str) -> usize {
    value.encode_utf16().count()
}
