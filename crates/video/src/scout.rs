use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};
use storybench_core::{Result, error};
use tokio_util::sync::CancellationToken;

use crate::input::{assert_video_input, valid_path, valid_ref, video_format};
use crate::{allowed, check, check_cancel, number, text};

mod cache;
mod media;
mod selection;

use media::{CELL_HEIGHT, CELL_WIDTH, Frame, GAP};

const MAX_SOURCES: usize = 50;
const MAX_CANDIDATES: usize = 44;
const GRID_SIZE: usize = 10;
const GRID_INTERVAL: usize = 10;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Overview,
    Grid,
}

struct Focus {
    source: String,
    start: f64,
    end: f64,
}

struct Args {
    mode: Mode,
    page: usize,
    limit: usize,
    focus: Option<Focus>,
    focus_value: Option<Value>,
    preview: bool,
}

fn time_in_range(time: f64) -> bool {
    (0.0..=86_400.0).contains(&time)
}

fn bounded_integer(value: Option<&Value>, max: usize, message: &str) -> Result<Option<usize>> {
    value
        .map(|value| {
            let count = value
                .as_f64()
                .filter(|&count| count >= 1.0 && count <= max as f64 && count.fract() == 0.0)
                .ok_or_else(|| error(400, message))?;
            Ok(count as usize)
        })
        .transpose()
}

impl Args {
    fn parse(options: &Value, refs: &[Value]) -> Result<Self> {
        check(
            allowed(options, &["mode", "page", "limit", "focus", "preview"]),
            "Invalid visual scout options.",
        )?;
        let mode = match options.get("mode") {
            None => Mode::Overview,
            Some(value) if value == "overview" => Mode::Overview,
            Some(value) if value == "grid" => Mode::Grid,
            _ => return Err(error(400, "Choose overview or grid mode.")),
        };
        let page = bounded_integer(options.get("page"), 432_000, "Invalid grid page.")?;
        let limit = bounded_integer(options.get("limit"), 16, "Invalid overview limit.")?;
        let preview = match options.get("preview") {
            None => false,
            Some(value) => value
                .as_bool()
                .ok_or_else(|| error(400, "Preview must be a boolean."))?,
        };
        let parsed_focus = match options.get("focus") {
            None => None,
            Some(input) => {
                check(
                    allowed(input, &["source", "start", "end"]),
                    "Invalid visual scout focus.",
                )?;
                let start = input["start"].as_f64().filter(|&time| time_in_range(time));
                let end = input["end"].as_f64().filter(|&time| time_in_range(time));
                let (Some(start), Some(end)) = (start, end) else {
                    return Err(error(400, "Invalid visual scout focus time."));
                };
                check(end > start, "The focus end must follow its start.")?;
                let source = input.get("source");
                check(
                    source.is_none_or(|value| valid_path(text(value))),
                    "Use a portable project-relative path",
                )?;
                Some((source.map(text), start, end))
            }
        };
        check(
            mode == Mode::Grid || page.is_none(),
            "Page applies to grid mode.",
        )?;
        check(
            mode == Mode::Overview || limit.is_none(),
            "Grid pages have ten cells.",
        )?;
        let (focus, focus_value) = if let Some((source, start, end)) = parsed_focus {
            let path = source.or_else(|| (refs.len() == 1).then(|| text(&refs[0]["path"])));
            let path = path
                .filter(|&path| refs.iter().any(|input| input["path"] == path))
                .ok_or_else(|| error(400, "Choose one scoped source for the focus range."))?;
            // Legacy focus serialization appends an inferred source after the times.
            let value = if source.is_some() {
                json!({"source": path, "start": number(start), "end": number(end)})
            } else {
                json!({"start": number(start), "end": number(end), "source": path})
            };
            (
                Some(Focus {
                    source: path.to_owned(),
                    start,
                    end,
                }),
                Some(value),
            )
        } else {
            (None, None)
        };
        Ok(Self {
            mode,
            page: page.unwrap_or(1),
            limit: limit.unwrap_or(10),
            focus,
            focus_value,
            preview,
        })
    }
}

#[derive(Clone, Copy)]
struct Source<'a> {
    input: &'a Value,
    start: f64,
    end: f64,
    duration: Option<f64>,
    stream: Option<usize>,
    issue: Option<SourceIssue>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Strategy {
    Scan,
    Seek,
    Grid,
    Omitted,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum SourceIssue {
    UnreadableVideo,
    NoVideoStream,
    UnsupportedDuration,
    NoSample,
}

fn present_field<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    de: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(de).map(Some)
}

fn serialize_time<S: Serializer>(value: &f64, ser: S) -> std::result::Result<S::Ok, S::Error> {
    number(*value).serialize(ser)
}

fn serialize_duration<S: Serializer>(
    value: &Option<f64>,
    ser: S,
) -> std::result::Result<S::Ok, S::Error> {
    value.map(number).serialize(ser)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceReport {
    path: String,
    #[serde(
        default,
        deserialize_with = "present_field",
        serialize_with = "serialize_duration",
        skip_serializing_if = "Option::is_none"
    )]
    duration: Option<f64>,
    samples: usize,
    candidates: usize,
    strategy: Strategy,
    #[serde(
        default,
        deserialize_with = "present_field",
        skip_serializing_if = "Option::is_none"
    )]
    issue: Option<SourceIssue>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sample {
    id: String,
    source: String,
    #[serde(serialize_with = "serialize_time")]
    time: f64,
    cell: usize,
    number: usize,
    row: usize,
    column: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grid {
    page: usize,
    pages: usize,
    total_slots: usize,
    interval_seconds: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    sources: Vec<SourceReport>,
    samples: Vec<Sample>,
    streams: Vec<Option<usize>>,
    #[serde(
        default,
        deserialize_with = "present_field",
        skip_serializing_if = "Option::is_none"
    )]
    grid: Option<Grid>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Geometry {
    columns: usize,
    rows: usize,
    cell_width: usize,
    cell_height: usize,
    gap: usize,
    width: usize,
    height: usize,
}

impl Geometry {
    fn new(mode: Mode, count: usize) -> Self {
        let (columns, rows) = if mode == Mode::Grid {
            (5, 2)
        } else {
            let columns = (count as f64).sqrt().ceil() as usize;
            (columns.min(4), count.div_ceil(columns.clamp(1, 4)))
        };
        Self {
            columns,
            rows,
            cell_width: CELL_WIDTH,
            cell_height: CELL_HEIGHT,
            gap: GAP,
            width: columns * CELL_WIDTH + (columns + 1) * GAP,
            height: rows * CELL_HEIGHT + (rows + 1) * GAP,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Coverage {
    sampled_sources: usize,
    omitted_sources: usize,
    partial: bool,
}

#[derive(Serialize)]
struct Metadata<'a> {
    mode: Mode,
    #[serde(skip_serializing_if = "Option::is_none")]
    focus: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    grid: Option<&'a Grid>,
    sources: &'a [SourceReport],
    samples: &'a [Sample],
    #[serde(skip_serializing_if = "Option::is_none")]
    sheet: Option<Geometry>,
    coverage: Coverage,
}

impl<'a> Metadata<'a> {
    fn new(plan: &'a Plan, args: &'a Args) -> Self {
        let sampled_sources = plan
            .sources
            .iter()
            .filter(|report| report.samples > 0)
            .count();
        Self {
            mode: args.mode,
            focus: args.focus_value.as_ref(),
            grid: plan.grid.as_ref(),
            sources: &plan.sources,
            samples: &plan.samples,
            sheet: (!plan.samples.is_empty()).then(|| Geometry::new(args.mode, plan.samples.len())),
            coverage: Coverage {
                sampled_sources,
                omitted_sources: plan.sources.len() - sampled_sources,
                partial: true,
            },
        }
    }
}

async fn map_two<T, R, F: Future<Output = R>>(
    items: impl IntoIterator<Item = T>,
    task: impl Fn(T) -> F,
) -> Vec<R> {
    let mut items = items.into_iter();
    let mut results = Vec::new();
    while let Some(left) = items.next() {
        let first = task(left);
        if let Some(right) = items.next() {
            let (left, right) = tokio::join!(first, task(right));
            results.extend([left, right]);
        } else {
            results.push(first.await);
        }
    }
    results
}

fn captured_refs(folder: &Path, inputs: &Value) -> Result<Vec<Value>> {
    let refs = inputs
        .as_array()
        .filter(|refs| (1..=MAX_SOURCES).contains(&refs.len()) && refs.iter().all(valid_ref))
        .ok_or_else(|| error(400, "Choose one to fifty captured video sources."))?;
    let unique: HashSet<_> = refs.iter().map(|input| text(&input["path"])).collect();
    check(unique.len() == refs.len(), "Choose each source once.")?;
    for input in refs {
        video_format(text(&input["path"]), "source")?;
        assert_video_input(folder, input)?;
    }
    Ok(refs
        .iter()
        .map(|input| json!({"path": input["path"], "fingerprint": input["fingerprint"]}))
        .collect())
}

async fn generate_plan(folder: &Path, refs: &[Value], args: &Args) -> Result<(Plan, Vec<Frame>)> {
    let mut sources = map_two(refs, |input| media::read_source(folder, input)).await;
    if let Some(focus) = &args.focus {
        for source in &mut sources {
            if source.input["path"] == focus.source {
                let duration = source
                    .duration
                    .filter(|duration| focus.end <= duration + 1e-6)
                    .ok_or_else(|| error(400, "The focus range is outside the scoped video."))?;
                source.start = focus.start;
                source.end = focus.end.min(duration);
            } else {
                source.end = 0.0;
            }
        }
    }
    check(
        sources.iter().any(|source| source.end > source.start),
        "Could not read a timed video stream from any scoped source.",
    )?;
    let mut reports: Vec<_> = sources
        .iter()
        .map(|source| SourceReport {
            path: text(&source.input["path"]).to_owned(),
            duration: source.duration,
            samples: 0,
            candidates: 0,
            strategy: Strategy::Omitted,
            issue: source.issue,
        })
        .collect();
    let mut selected = Vec::new();
    let grid = if args.mode == Mode::Grid {
        let (grid, slots) = selection::grid_plan(&sources, args.page)?;
        let decoded = map_two(slots.iter(), |slot| {
            selection::first_frame(folder, &sources[slot.source], slot.start, slot.end)
        })
        .await;
        for (slot, frame) in slots.into_iter().zip(decoded) {
            let report = &mut reports[slot.source];
            report.strategy = Strategy::Grid;
            if let Some(frame) = frame {
                report.samples += 1;
                report.candidates += 1;
                selected.push((slot.source, slot.cell, slot.number, frame));
            }
        }
        Some(grid)
    } else {
        let assignments = selection::overview_plan(&sources, args.limit);
        let decoded = map_two(assignments.iter(), |item| {
            selection::overview_frames(folder, sources[item.source], *item)
        })
        .await;
        for (item, (frames, strategy, candidates)) in assignments.into_iter().zip(decoded) {
            let report = &mut reports[item.source];
            report.strategy = strategy;
            report.samples = frames.len();
            report.candidates = candidates;
            for frame in frames {
                let cell = selected.len() + 1;
                selected.push((item.source, cell, cell, frame));
            }
        }
        None
    };
    for report in &mut reports {
        if report.strategy != Strategy::Omitted && report.samples == 0 {
            report.issue = Some(SourceIssue::NoSample);
        }
    }
    let columns = Geometry::new(args.mode, selected.len()).columns;
    let (samples, frames) = selected
        .into_iter()
        .map(|(index, cell, number, frame)| {
            let sample = Sample {
                id: cache::sample_id(sources[index].input, frame.time),
                source: reports[index].path.clone(),
                time: frame.time,
                cell,
                number,
                row: (cell - 1) / columns + 1,
                column: (cell - 1) % columns + 1,
            };
            (sample, frame)
        })
        .unzip();
    let plan = Plan {
        sources: reports,
        samples,
        streams: sources.iter().map(|source| source.stream).collect(),
        grid,
    };
    Ok((plan, frames))
}

async fn cached_frames(folder: &Path, refs: &[Value], plan: &Plan) -> Option<Vec<Frame>> {
    let sources: HashMap<_, _> = refs
        .iter()
        .zip(&plan.sources)
        .zip(&plan.streams)
        .map(|((input, report), &stream)| {
            (
                report.path.as_str(),
                Source {
                    input,
                    start: 0.0,
                    end: report.duration.unwrap_or_default(),
                    duration: report.duration,
                    stream,
                    issue: report.issue,
                },
            )
        })
        .collect();
    map_two(&plan.samples, |sample| async {
        let source = sources.get(sample.source.as_str())?;
        let start = (sample.time - 0.000002).max(0.0);
        let end = (sample.time + 0.000002).min(source.end);
        selection::first_frame(folder, source, start, end)
            .await
            .filter(|frame| frame.time == sample.time)
    })
    .await
    .into_iter()
    .collect()
}

async fn generate_and_cache(
    folder: &Path,
    key: &str,
    refs: &[Value],
    args: &Args,
) -> Result<(cache::Entry, Vec<Frame>)> {
    let (plan, frames) = generate_plan(folder, refs, args).await?;
    let plan = Arc::new(plan);
    if !plan.samples.is_empty() {
        let (folder, key, plan) = (folder.to_owned(), key.to_owned(), plan.clone());
        // Unavailable metadata storage must not prevent scouting.
        let _ = tokio::task::spawn_blocking(move || cache::write_disk(&folder, &key, &plan)).await;
    }
    Ok((cache::Entry { plan, image: None }, frames))
}

async fn scout(
    folder: &Path,
    inputs: &Value,
    options: &Value,
    cancel: &CancellationToken,
) -> Result<Value> {
    let refs = captured_refs(folder, inputs)?;
    let args = Args::parse(options, &refs)?;
    let key = cache::key(&refs, &args);
    let memory_key = folder.join(&key);
    let previous = match cache::recall(&memory_key) {
        Some(entry) => Some(entry),
        None => {
            let (folder, key) = (folder.to_owned(), key.clone());
            tokio::task::spawn_blocking(move || cache::read_disk(&folder, &key))
                .await
                .ok()
                .flatten()
                .map(|plan| cache::Entry {
                    plan: Arc::new(plan),
                    image: None,
                })
        }
    };
    let (mut entry, mut frames) = match previous {
        Some(entry) if cache::scoped(&entry.plan, &refs, &args) => (entry, None),
        _ => {
            let (entry, frames) = generate_and_cache(folder, &key, &refs, &args).await?;
            (entry, Some(frames))
        }
    };
    if args.preview && !entry.plan.samples.is_empty() && entry.image.is_none() {
        if frames.is_none() {
            frames = cached_frames(folder, &refs, &entry.plan).await;
        }
        let frames = match frames {
            Some(frames) => frames,
            None => {
                let (new_entry, frames) = generate_and_cache(folder, &key, &refs, &args).await?;
                entry = new_entry;
                frames
            }
        };
        if !frames.is_empty() {
            let metadata = Metadata::new(&entry.plan, &args);
            let image = media::make_sheet(&metadata, &frames).await?;
            entry.image = Some(STANDARD.encode(image).into());
        }
    }
    check_cancel(cancel)?;
    for input in &refs {
        assert_video_input(folder, input)?;
    }
    let mut output = json!({"metadata": serde_json::to_value(Metadata::new(&entry.plan, &args))?});
    if let Some(image) = entry.image.as_deref().filter(|_| args.preview) {
        output["image"] = json!(image);
    }
    cache::remember(memory_key, entry);
    Ok(output)
}

/// Scout pinned project sources. Returns coverage and sample evidence, plus a
/// base64 JPEG contact sheet when a preview was requested and frames decoded.
pub async fn scout_video(
    folder: &Path,
    inputs: &Value,
    options: &Value,
    cancel: CancellationToken,
) -> Result<Value> {
    // Dropping outstanding media operations on either timeout or cancellation
    // terminates their subprocesses via kill_on_drop.
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(error(499, "This operation was aborted")),
        result = tokio::time::timeout(Duration::from_secs(60), scout(folder, inputs, options, &cancel)) => {
            result.map_err(|_| error(408, "The operation was aborted due to timeout"))?
        }
    }
}
