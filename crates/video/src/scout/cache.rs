use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};
use storybench_core::{Result, checked_path, link_count, locked, sha256, write_text};

use crate::input::{capture_video_input, read_video_json, video_metadata};

use super::{Args, GRID_INTERVAL, GRID_SIZE, MAX_CANDIDATES, Mode, Plan, time_in_range};

const MAX_DISK_PLANS: usize = 32;
const MAX_MEMORY_PLANS: usize = 8;

struct EvidenceJson;

impl serde_json::ser::Formatter for EvidenceJson {
    fn write_f64<W: ?Sized + Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        // Keep the JSON.stringify number spelling used by existing evidence IDs and cache keys.
        if value == 0.0 {
            writer.write_all(b"0")
        } else if (1e-6..1e21).contains(&value.abs()) {
            write!(writer, "{value}")
        } else {
            let exponential = format!("{value:e}");
            let (mantissa, exponent) = exponential.split_once('e').expect("f64 exponent");
            let exponent: i32 = exponent.parse().expect("decimal exponent");
            write!(writer, "{mantissa}e{exponent:+}")
        }
    }
}

fn evidence_json(value: &Value) -> Vec<u8> {
    let mut buffer = Vec::new();
    value
        .serialize(&mut serde_json::Serializer::with_formatter(
            &mut buffer,
            EvidenceJson,
        ))
        .expect("serializing a JSON value to memory");
    buffer
}

fn stamp(value: &Value) -> String {
    sha256(evidence_json(value))
}

pub(super) fn key(refs: &[Value], args: &Args) -> String {
    stamp(&json!([
        2,
        refs,
        args.mode,
        args.page,
        args.limit,
        args.focus_value
    ]))
}

pub(super) fn sample_id(input: &Value, time: f64) -> String {
    let digest = stamp(&json!([input["path"], input["fingerprint"], time]));
    format!("v-{}", &digest[..20])
}

pub(super) fn scoped(plan: &Plan, refs: &[Value], args: &Args) -> bool {
    if plan.sources.len() != refs.len() || plan.streams.len() != refs.len() {
        return false;
    }
    let columns = match (args.mode, &plan.grid) {
        (Mode::Grid, Some(grid))
            if grid.page == args.page
                && grid.pages > 0
                && grid.total_slots > 0
                && grid.interval_seconds == GRID_INTERVAL
                && plan.samples.len() <= GRID_SIZE =>
        {
            5
        }
        (Mode::Overview, None) if plan.samples.len() <= args.limit => {
            super::Geometry::new(args.mode, plan.samples.len()).columns
        }
        _ => return false,
    };
    let mut sources = HashMap::new();
    for (input, report) in refs.iter().zip(&plan.sources) {
        if input["path"] != report.path
            || report
                .duration
                .is_some_and(|time| !time_in_range(time) || time == 0.0)
            || report.samples > 16
            || report.candidates > MAX_CANDIDATES
        {
            return false;
        }
        sources.insert(report.path.as_str(), (input, report.duration));
    }
    let mut cells = HashSet::new();
    let max_cell = if args.mode == Mode::Grid {
        GRID_SIZE
    } else {
        plan.samples.len().div_ceil(columns.max(1)) * columns
    };
    for sample in &plan.samples {
        let Some((input, Some(duration))) = sources.get(sample.source.as_str()).copied() else {
            return false;
        };
        if !time_in_range(sample.time)
            || sample.time >= duration
            || sample.id != sample_id(input, sample.time)
            || args.focus.as_ref().is_some_and(|focus| {
                sample.source != focus.source
                    || sample.time < focus.start
                    || sample.time >= focus.end
            })
            || !(1..=max_cell).contains(&sample.cell)
            || !cells.insert(sample.cell)
        {
            return false;
        }
        let number = if args.mode == Mode::Grid {
            (args.page - 1) * GRID_SIZE + sample.cell
        } else {
            sample.cell
        };
        if sample.number != number
            || sample.row != (sample.cell - 1) / columns + 1
            || sample.column != (sample.cell - 1) % columns + 1
        {
            return false;
        }
    }
    true
}

#[derive(Clone)]
pub(super) struct Entry {
    pub plan: Arc<Plan>,
    pub image: Option<Arc<str>>,
}

static MEMORY: LazyLock<Mutex<VecDeque<(PathBuf, Entry)>>> = LazyLock::new(Mutex::default);

pub(super) fn recall(key: &Path) -> Option<Entry> {
    MEMORY
        .lock()
        .iter()
        .find(|(path, _)| path == key)
        .map(|(_, entry)| entry.clone())
}

fn insert(memory: &mut VecDeque<(PathBuf, Entry)>, key: PathBuf, entry: Entry) {
    memory.retain(|(path, _)| *path != key);
    memory.push_back((key, entry));
    if memory.len() > MAX_MEMORY_PLANS {
        memory.pop_front();
    }
}

pub(super) fn remember(key: PathBuf, entry: Entry) {
    insert(&mut MEMORY.lock(), key, entry);
}

pub(super) fn read_disk(folder: &Path, key: &str) -> Option<Plan> {
    let base = video_metadata(folder, "scout", false).ok()??;
    let relative = format!("{key}.json");
    let file = checked_path(&base, &relative).ok()?;
    let info = file.symlink_metadata().ok()?;
    if !info.is_file() {
        return None;
    }
    let input = capture_video_input(&base, &relative, "json").ok()?;
    if link_count(&file).ok()? != 1 {
        return None;
    }
    let value = read_video_json(&base, &input, 256 * 1024).ok()?;
    let plan = value.get("plan")?;
    if value["digest"] != stamp(plan) {
        return None;
    }
    serde_json::from_value(plan.clone()).ok()
}

fn cache_name(name: &str) -> bool {
    name.strip_suffix(".json").is_some_and(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

pub(super) fn write_disk(folder: &Path, key: &str, plan: &Plan) -> Result<()> {
    let Some(base) = video_metadata(folder, "scout", true)? else {
        return Ok(());
    };
    let file = checked_path(&base, &format!("{key}.json"))?;
    locked(&base.join("lock.db"), || {
        let value = serde_json::to_value(plan)?;
        let data = json!({ "digest": stamp(&value), "plan": value });
        let mut line = String::from_utf8(evidence_json(&data))?;
        line.push('\n');
        write_text(&file, &line)?;

        let mut cached = Vec::new();
        for entry in fs::read_dir(&base)? {
            let entry = entry?;
            if cache_name(&entry.file_name().to_string_lossy()) && entry.file_type()?.is_file() {
                cached.push((entry.metadata()?.modified()?, entry.path()));
            }
        }
        cached.sort_by_key(|entry| std::cmp::Reverse(entry.0));
        for (_, path) in cached.into_iter().skip(MAX_DISK_PLANS) {
            match fs::remove_file(path) {
                Err(cause) if cause.kind() != io::ErrorKind::NotFound => return Err(cause.into()),
                _ => {}
            }
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evidence_spelling_matches_legacy_json() {
        let stamp_input = json!(["Source/silent.mp4", "fixture", 3.0]);
        assert_eq!(
            evidence_json(&stamp_input),
            br#"["Source/silent.mp4","fixture",3]"#
        );
        assert_eq!(
            evidence_json(&json!([0.000001, 0.0000001, -0.0])),
            b"[0.000001,1e-7,0]"
        );
        assert_eq!(
            sample_id(
                &json!({"path": "Source/silent.mp4", "fingerprint": "fixture"}),
                3.0
            ),
            format!(
                "v-{}",
                &sha256(br#"["Source/silent.mp4","fixture",3]"#)[..20]
            )
        );
    }

    #[test]
    fn replacing_an_entry_refreshes_recency_and_evicts_the_oldest() {
        let entry = Entry {
            plan: Arc::new(Plan {
                sources: vec![],
                samples: vec![],
                streams: vec![],
                grid: None,
            }),
            image: None,
        };
        let mut memory = VecDeque::new();
        for number in 0..MAX_MEMORY_PLANS {
            insert(
                &mut memory,
                PathBuf::from(number.to_string()),
                entry.clone(),
            );
        }
        insert(&mut memory, PathBuf::from("0"), entry.clone());
        insert(&mut memory, PathBuf::from("new"), entry);
        assert_eq!(memory.len(), MAX_MEMORY_PLANS);
        assert_eq!(memory.front().unwrap().0, Path::new("2"));
        assert_eq!(memory[MAX_MEMORY_PLANS - 2].0, Path::new("0"));
    }

    #[test]
    fn disk_cache_is_bounded_and_ignores_corrupt_or_unscoped_plans() {
        use super::super::{Sample, SourceReport, Strategy};

        let folder = tempfile::TempDir::new().unwrap();
        let refs = [json!({"path": "source.mp4", "fingerprint": "fixture"})];
        let args = Args::parse(&json!({}), &refs).unwrap();
        let mut plan = Plan {
            sources: vec![SourceReport {
                path: "source.mp4".to_owned(),
                duration: Some(5.0),
                strategy: Strategy::Seek,
                samples: 1,
                candidates: 1,
                issue: None,
            }],
            samples: vec![Sample {
                id: sample_id(&refs[0], 1.5),
                source: "source.mp4".to_owned(),
                time: 1.5,
                cell: 1,
                number: 1,
                row: 1,
                column: 1,
            }],
            streams: vec![Some(0)],
            grid: None,
        };
        for index in 0..MAX_DISK_PLANS + 1 {
            write_disk(folder.path(), &format!("{index:064x}"), &plan).unwrap();
        }
        let key = key(&refs, &args);
        write_disk(folder.path(), &key, &plan).unwrap();
        assert!(scoped(
            &read_disk(folder.path(), &key).unwrap(),
            &refs,
            &args
        ));
        let directory = video_metadata(folder.path(), "scout", false)
            .unwrap()
            .unwrap();
        assert_eq!(
            fs::read_dir(&directory)
                .unwrap()
                .filter(|entry| {
                    cache_name(&entry.as_ref().unwrap().file_name().to_string_lossy())
                })
                .count(),
            MAX_DISK_PLANS
        );

        plan.samples[0].number = 2;
        write_disk(folder.path(), &key, &plan).unwrap();
        assert!(!scoped(
            &read_disk(folder.path(), &key).unwrap(),
            &refs,
            &args
        ));
        fs::write(
            directory.join(format!("{key}.json")),
            b"{\"digest\":\"damaged\",\"plan\":{}}",
        )
        .unwrap();
        assert!(read_disk(folder.path(), &key).is_none());
    }
}
