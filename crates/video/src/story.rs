use super::*;

pub fn story_for(project: &Value, format: Option<&str>, episode: Option<u64>) -> Value {
    let mut selected = project.clone();
    if format == Some("short") {
        selected["template"] = json!("blank");
        selected["beats"] = json!(rows(&project["shortBeats"]));
    }
    if let Some(episode) = episode {
        selected["beats"] = json!(
            rows(&selected["beats"])
                .iter()
                .filter(|beat| beat["episode"] == episode)
                .collect::<Vec<_>>()
        );
    }
    selected
}

pub fn has_authored_beats(project: &Value) -> bool {
    let beats = rows(&project["beats"]);
    if beats.is_empty() {
        return false;
    }
    let templates = storybench_store::templates();
    let defaults = rows(&templates[text(&project["template"])]["beats"]);
    beats.len() != defaults.len()
        || beats.iter().zip(defaults).any(|(beat, title)| {
            beat["title"] != *title
                || uint(&beat["episode"]) != 0
                || !rows(&beat["assets"]).is_empty()
                || ["body", "visualIdea", "speakerNotes"]
                    .iter()
                    .any(|&k| !text(&beat[k]).is_empty())
        })
}

fn clip(text: &str, limit: usize, truncated: &mut bool) -> String {
    if text.encode_utf16().count() <= limit {
        return text.to_owned();
    }
    *truncated = true;
    let units = text.encode_utf16().take(limit - 1).collect::<Vec<_>>();
    String::from_utf16_lossy(&units) + "…"
}

pub fn video_story(project: &Value) -> Value {
    let brief = text(&project["brief"]).trim();
    let beats = if has_authored_beats(project) {
        rows(&project["beats"])
    } else {
        &[]
    };
    if brief.is_empty() && beats.is_empty() {
        return Value::Null;
    }
    // Preserve the author's ordering by trimming prose first, including its JSON escaping.
    let mut truncated = beats.len() > 20;
    let mut limit = 6000;
    while limit > 0 {
        let mut story = json!({});
        if !brief.is_empty() {
            story["brief"] = json!(clip(brief, limit.min(2000), &mut truncated));
        }
        if !beats.is_empty() {
            story["beats"] = Value::Array(
                beats
                    .iter()
                    .take(20)
                    .map(|beat| {
                        let mut row =
                            json!({"title":clip(text(&beat["title"]),limit,&mut truncated)});
                        if uint(&beat["episode"]) != 0 {
                            row["episode"] = beat["episode"].clone();
                        }
                        for k in ["body", "visualIdea", "speakerNotes"] {
                            if !text(&beat[k]).is_empty() {
                                row[k] = json!(clip(text(&beat[k]), limit, &mut truncated));
                            }
                        }
                        let assets = rows(&beat["assets"]);
                        if !assets.is_empty() {
                            row["assets"] = json!(&assets[..2.min(assets.len())]);
                            truncated |= assets.len() > 2;
                        }
                        row
                    })
                    .collect(),
            );
        }
        if truncated {
            story["truncated"] = json!(true);
        }
        if story.to_string().encode_utf16().count() <= 10000 {
            return story;
        }
        limit /= 2;
    }
    json!({"truncated":true})
}
