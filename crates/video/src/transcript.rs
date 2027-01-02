use super::*;
use crate::{
    input::page,
    timeline::{MAX_REVISION, check_timing, read_optional, valid_time},
};
use indexmap::IndexMap;
use parking_lot::Mutex;
use regex::Regex;
use std::{path::PathBuf, sync::LazyLock};
use unicode_normalization::UnicodeNormalization;

type Cache = IndexMap<PathBuf, (String, Arc<Transcript>)>;
static TRANSCRIPTS: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);
pub static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{M}\p{N}]+").unwrap());

pub fn valid_transcript(data: &Value, strict: bool) -> bool {
    if strict && (data["model"] != "large-v3-turbo" || !valid_time(&data["duration"])) {
        return false;
    }
    if data.get("duration").is_some_and(|v| !valid_time(v)) {
        return false;
    }
    let segments = if data.is_array() && !strict {
        data
    } else {
        &data["segments"]
    };
    let timed = |row: &Value| {
        valid_time(&row["start"])
            && valid_time(&row["end"])
            && num(&row["start"]) <= num(&row["end"])
    };
    segments.is_array()
        && rows(segments).len() <= 40000
        && rows(segments).iter().all(|row| {
            timed(row)
                && row["text"]
                    .as_str()
                    .is_some_and(|s| s.encode_utf16().count() <= 6000)
                && ((row.get("words").is_none() && !strict)
                    || (row["words"].is_array()
                        && rows(&row["words"]).len() <= 2000
                        && rows(&row["words"]).iter().all(|word| {
                            timed(word)
                                && word["word"]
                                    .as_str()
                                    .is_some_and(|s| s.encode_utf16().count() <= 512)
                                && ((!strict && word.get("p").is_none())
                                    || word["p"].as_f64().is_some_and(|p| (0.0..=1.0).contains(&p)))
                        })))
        })
}

pub struct Timed {
    rows: Vec<Value>,
    max_ends: Vec<f64>,
}

impl Timed {
    fn new(mut rows: Vec<Value>) -> Self {
        rows.sort_by(|a, b| num(&a["start"]).total_cmp(&num(&b["start"])));
        let mut end = 0f64;
        let max_ends = rows
            .iter()
            .map(|row| {
                end = end.max(num(&row["end"]));
                end
            })
            .collect();
        Self { rows, max_ends }
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    // Prefix maxima retain long overlapping passages before the query.
    pub fn range(&self, start: f64, end: f64) -> impl Iterator<Item = &Value> {
        let first = self.max_ends.partition_point(|&v| v < start);
        self.rows[first..]
            .iter()
            .take_while(move |row| num(&row["start"]) <= end)
            .filter(move |row| num(&row["end"]) >= start)
    }
}

pub struct Transcript {
    pub duration: f64,
    pub segments: Timed,
    pub words: Timed,
}

pub fn load(folder: &Path, input: &Value) -> Result<Arc<Transcript>> {
    let path = assert_video_input(folder, input)?;
    let stamp = text(&input["fingerprint"]);
    if let Some((saved, transcript)) = TRANSCRIPTS.lock().get(&path)
        && saved == stamp
    {
        return Ok(Arc::clone(transcript));
    }
    let data = read_video_json(folder, input, 32 * 1024 * 1024)?;
    check(
        valid_transcript(&data, false),
        "Invalid transcript. Expected segments with start, end, text and optional timed words.",
    )?;
    let mut duration = num(&data["duration"]);
    let mut segments = Vec::new();
    let mut words = Vec::new();
    for (index, row) in rows(if data.is_array() {
        &data
    } else {
        &data["segments"]
    })
    .iter()
    .enumerate()
    {
        segments.push(
            json!({"segmentIndex":index,"start":row["start"],"end":row["end"],"text":row["text"]}),
        );
        duration = duration.max(num(&row["end"]));
        for word in rows(&row["words"]) {
            if text(&word["word"]).trim().is_empty() {
                continue;
            }
            let mut item = pick(word, &["start", "end", "word", "p"]);
            item["segmentIndex"] = json!(index);
            words.push(item);
            duration = duration.max(num(&word["end"]));
        }
    }
    let transcript = Arc::new(Transcript {
        duration,
        segments: Timed::new(segments),
        words: Timed::new(words),
    });
    let mut cache = TRANSCRIPTS.lock();
    cache.shift_remove(&path);
    if cache.len() >= 4 {
        cache.shift_remove_index(0);
    }
    cache.insert(path, (stamp.into(), Arc::clone(&transcript)));
    Ok(transcript)
}

fn tokens(value: &str) -> Vec<String> {
    let normalized = value.nfkc().collect::<String>().to_lowercase();
    WORD.find_iter(&normalized)
        .map(|w| w.as_str().to_owned())
        .collect()
}

fn matches(transcript: &Transcript, start: f64, end: f64, phrase: &str) -> Result<Vec<Value>> {
    let query = tokens(phrase);
    check(!query.is_empty(), "Search with one or more spoken words.")?;
    if transcript.words.len() == 0 {
        return Ok(transcript
            .segments
            .range(start, end)
            .filter(|s| {
                tokens(text(&s["text"]))
                    .windows(query.len())
                    .any(|w| w == query)
            })
            .cloned()
            .collect());
    }
    let words = transcript.words.range(start, end).collect::<Vec<_>>();
    let stream = words
        .iter()
        .enumerate()
        .flat_map(|(i, w)| tokens(text(&w["word"])).into_iter().map(move |t| (i, t)))
        .collect::<Vec<_>>();
    let mut found = Vec::new();
    for block in stream.windows(query.len()) {
        if !block
            .iter()
            .zip(&query)
            .all(|((_, t), expected)| t == expected)
        {
            continue;
        }
        let group = &words[block[0].0..=block[block.len() - 1].0];
        let last = group
            .iter()
            .map(|word| num(&word["end"]))
            .fold(0., f64::max);
        let phrase = group
            .iter()
            .map(|word| text(&word["word"]).trim())
            .collect::<Vec<_>>()
            .join(" ");
        found.push(json!({"start":group[0]["start"],"end":number(last),"text":phrase}));
    }
    Ok(found)
}

pub fn query_video_transcript(folder: &Path, input: &Value, args: &Value) -> Result<Value> {
    let transcript = load(folder, input)?;
    let start = num(&args["start"]);
    let end = args["end"].as_f64().unwrap_or(transcript.duration);
    check(end >= start, "The query end is before the start.")?;
    let view = args["view"].as_str().unwrap_or("segments");
    let search = args["search"].as_str();
    let mut result = json!({"path":input["path"],"duration":number(transcript.duration),"wordCount":transcript.words.len(),
        "view":if search.is_some() {"matches"} else {view}});
    let data = if let Some(search) = search {
        page(&matches(&transcript, start, end, search)?, args)
    } else {
        let source = if view == "words" {
            &transcript.words
        } else {
            &transcript.segments
        };
        page(&source.range(start, end).collect::<Vec<_>>(), args)
    };
    extend(&mut result, data);
    Ok(result)
}

pub fn tool(folder: &Path, args: &Value) -> Result<Value> {
    check(
        present(&args["timeline"]) != present(&args["transcript"]),
        "Choose a timeline or a transcript path.",
    )?;
    let version = read_optional(folder, args)?;
    let input = if present(&version) {
        version["transcript"].clone()
    } else {
        capture_video_input(folder, text(&args["transcript"]), "json")?
    };
    check(present(&input), "This timeline has no transcript inputs.")?;
    let mut response = query_video_transcript(folder, &input, args)?;
    if let Some(path) = args["plan"].as_str() {
        let plan = read_video_json(
            folder,
            &capture_video_input(folder, path, "json")?,
            MAX_REVISION,
        )?;
        check(
            plan.is_array() && rows(&plan).len() <= 2000,
            "Invalid plan JSON array.",
        )?;
        let ranges = rows(&plan)
            .iter()
            .map(|row| {
                check_timing(row)?;
                Ok(row
                    .get("src")
                    .cloned()
                    .unwrap_or_else(|| json!({"duration":row["duration"]})))
            })
            .collect::<Result<Vec<_>>>()?;
        response["priorRanges"] = page(&ranges, args);
    }
    Ok(response)
}
