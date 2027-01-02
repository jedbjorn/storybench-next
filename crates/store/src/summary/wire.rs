//! JS slices review titles by UTF-16 code unit. The index and serde_json
//! strings need valid UTF-8, so defer splitting the last pair until output.
use super::{Store, Value};

const LIMIT: usize = 120;

pub(super) fn title_prefix(title: &str) -> &str {
    let mut units = 0;
    for (at, ch) in title.char_indices() {
        units += ch.len_utf16();
        if units >= LIMIT {
            return &title[..at + ch.len_utf8()];
        }
    }
    title
}

// Only open containers on the known path. Serde handles all other fields,
// including full titles in the selected project's files and user text.
#[derive(Clone, Copy)]
enum Path {
    Field(&'static str, &'static Path),
    Rows(&'static Path),
    Title,
}
use Path::{Field, Rows, Title};

const SUMMARY: Path = Field("reviews", &Rows(&Field("title", &Title)));
const PROJECT: Path = Field("stats", &Field("feedback", &SUMMARY));
const CATALOG: Path = Field("projects", &Rows(&PROJECT));
const OVERVIEW: Path = Field("items", &Rows(&SUMMARY));

impl Store {
    /// Catalog response including compact and expanded project rows.
    pub fn catalog_json(state: &Value) -> Vec<u8> {
        encode(state, CATALOG)
    }

    /// Paged project summaries.
    pub fn overview_json(page: &Value) -> String {
        String::from_utf8(encode(page, OVERVIEW)).expect("UTF-8 JSON")
    }

    /// Feedback alone or spread into a project summary.
    pub fn feedback_json(summary: &Value) -> String {
        String::from_utf8(encode(summary, SUMMARY)).expect("UTF-8 JSON")
    }
}

fn encode(value: &Value, path: Path) -> Vec<u8> {
    let mut out = Vec::new();
    write(&mut out, value, path).expect("writing JSON values to memory");
    out
}

fn write(out: &mut Vec<u8>, value: &Value, path: Path) -> serde_json::Result<()> {
    match (path, value) {
        (Title, Value::String(title)) => {
            if let Some((at, ch)) = title.char_indices().next_back()
                && ch.len_utf16() == 2
                && title.encode_utf16().count() == LIMIT + 1
            {
                let high = ch.encode_utf16(&mut [0; 2])[0];
                serde_json::to_writer(&mut *out, &title[..at])?;
                out.pop(); // Closing quote of the escaped prefix.
                out.extend_from_slice(format!("\\u{high:04x}\"").as_bytes());
            } else {
                serde_json::to_writer(out, title)?;
            }
        }
        (Field(field, tail), Value::Object(map)) if map.contains_key(field) => {
            out.push(b'{');
            for (i, (key, child)) in map.iter().enumerate() {
                if i != 0 {
                    out.push(b',');
                }
                serde_json::to_writer(&mut *out, key)?;
                out.push(b':');
                if key == field {
                    write(out, child, *tail)?;
                } else {
                    serde_json::to_writer(&mut *out, child)?;
                }
            }
            out.push(b'}');
        }
        (Rows(tail), Value::Array(rows)) => {
            out.push(b'[');
            for (i, row) in rows.iter().enumerate() {
                if i != 0 {
                    out.push(b',');
                }
                write(out, row, *tail)?;
            }
            out.push(b']');
        }
        _ => return serde_json::to_writer(out, value),
    }
    Ok(())
}
