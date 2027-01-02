use super::*;
pub use crate::media::{Signal, load_video_signal};
use crate::{
    input::page,
    media::{FLOOR, STEP, probe_video_source, tenth_db},
    transcript::{self, Transcript},
};

struct Evidence {
    threshold: f64,
    min_silence: f64,
    radius: f64,
}
impl Evidence {
    fn new(args: &Value) -> Self {
        Self {
            threshold: args["thresholdDb"].as_f64().unwrap_or(-42.),
            min_silence: args["minSilence"].as_f64().unwrap_or(0.12),
            radius: args["radius"].as_f64().unwrap_or(0.6),
        }
    }
}

fn bounds(signal: &Signal, start: f64, end: f64) -> (usize, usize) {
    (
        (start / STEP).floor() as usize,
        (signal.levels.len() / 2).min((end / STEP).ceil() as usize),
    )
}

fn quiet_runs(signal: &Signal, start: f64, end: f64, options: &Evidence) -> Vec<[f64; 2]> {
    let (first, stop) = bounds(signal, start, end);
    let mut runs = Vec::new();
    let mut began = first;
    for i in first..=stop {
        if i < stop
            && f64::from(signal.levels[2 * i]) <= options.threshold * 10.
            && f64::from(signal.levels[2 * i + 1]) <= (options.threshold + 9.) * 10.
        {
            continue;
        }
        let from = start.max(began as f64 * STEP);
        let to = end.min(signal.duration).min(i as f64 * STEP);
        if to - from + 1e-8 >= options.min_silence {
            runs.push([round(from * 1000.) / 1000., round(to * 1000.) / 1000.]);
        }
        began = i + 1;
    }
    runs
}

pub fn measure_level(signal: &Signal, start: f64, end: f64) -> Value {
    let (first, stop) = bounds(signal, start, end);
    let mut peak = FLOOR;
    let mut power = 0.;
    let mut seconds = 0.;
    for i in first..stop {
        let duration =
            end.min(signal.duration).min((i + 1) as f64 * STEP) - start.max(i as f64 * STEP);
        if duration <= 0. {
            continue;
        }
        let rms = signal.levels[2 * i];
        if rms > FLOOR {
            power += duration * 10f64.powf(f64::from(rms) / 100.);
        }
        peak = peak.max(signal.levels[2 * i + 1]);
        seconds += duration;
    }
    if seconds == 0. {
        return Value::Null;
    }
    json!({"rmsDb":number(f64::from(tenth_db((power/seconds).sqrt()))/10.),"peakDb":number(f64::from(peak)/10.)})
}

pub fn measure_cut(signal: &Signal, time: f64) -> Value {
    if time > signal.duration {
        return Value::Null;
    }
    measure_level(signal, time - STEP, time + STEP)
}

fn word_at_cut(transcript: Option<&Transcript>, time: f64) -> Option<&Value> {
    transcript?
        .words
        .range(time, time)
        .find(|row| num(&row["start"]) < time && num(&row["end"]) > time)
}

fn suggest(
    signal: &Signal,
    transcript: Option<&Transcript>,
    time: f64,
    options: &Evidence,
) -> Value {
    let start = (time - options.radius).max(0.);
    let stop = (time + options.radius).min(signal.duration);
    let mut best: Option<(f64, f64, f64, f64)> = None;
    for [from, to] in quiet_runs(signal, start, stop, options) {
        let first = from + STEP;
        let last = to - STEP;
        if first > last {
            continue;
        }
        let mut points = vec![time.clamp(first, last), first, last];
        if let Some(script) = transcript {
            points.extend(
                script
                    .words
                    .range(first, last)
                    .flat_map(|w| [num(&w["start"]) - 0.01, num(&w["end"]) + 0.01]),
            );
        }
        for point in points {
            let cut = round(point * 1000.) / 1000.;
            if cut < first - 1e-8 || cut > last + 1e-8 || word_at_cut(transcript, cut).is_some() {
                continue;
            }
            let shift = round((cut - time) * 1000.) / 1000.;
            if best.is_none_or(|(t, s, _, _)| (shift.abs(), cut) < (s.abs(), t)) {
                best = Some((cut, shift, from, to));
            }
        }
    }
    best.map(|(t,shift,a,b)|json!({"time":number(t),"shift":number(shift),"silence":[number(a),number(b)]})).unwrap_or(Value::Null)
}

pub fn query_video_audio(
    signal: &Signal,
    transcript: Option<&Transcript>,
    args: &Value,
) -> Result<Value> {
    let options = Evidence::new(args);
    let start = num(&args["start"]);
    let stop = signal
        .duration
        .min(args["end"].as_f64().unwrap_or(signal.duration));
    check(
        stop > start,
        "The audio query has no duration inside the input.",
    )?;
    let runs = quiet_runs(signal, start, stop, &options)
        .into_iter()
        .map(|[a, b]| json!({"start":number(a),"end":number(b)}))
        .collect::<Vec<_>>();
    let mut result = json!({"duration":round_time(signal.duration),"step":STEP,"range":[number(start),round_time(stop)],
        "thresholdDb":number(options.threshold),"minSilence":number(options.min_silence)});
    extend(&mut result, measure_level(signal, start, stop));
    extend(&mut result, page(&runs, args));
    if !rows(&args["targets"]).is_empty() {
        result["cuts"]=Value::Array(rows(&args["targets"]).iter().map(|target|{
            let time=num(target);
            let mut item=json!({"time":target,"energy":measure_cut(signal,time),"suggested":suggest(signal,transcript,time,&options)});
            if transcript.is_some(){item["word"]=json!(word_at_cut(transcript,time));}
            item
        }).collect());
    }
    Ok(result)
}

pub async fn tool(folder: &Path, args: &Value, cancel: &CancellationToken) -> Result<Value> {
    check(
        present(&args["timeline"]) != present(&args["audio"]),
        "Choose a timeline or an audio path.",
    )?;
    check(
        !present(&args["timeline"]) || !present(&args["transcript"]),
        "Use the transcript bound to this timeline revision.",
    )?;
    let version = timeline::read_optional(folder, args)?;
    check(
        !present(&version["sources"]),
        "This visual-only timeline has no audio analysis.",
    )?;
    let input = if present(&version) {
        version.get("audio").unwrap_or(&version["source"]).clone()
    } else {
        capture_video_input(folder, text(&args["audio"]), "audio")?
    };
    let words = if let Some(path) = args["transcript"].as_str() {
        capture_video_input(folder, path, "json")?
    } else {
        version["transcript"].clone()
    };
    let script = present(&words)
        .then(|| transcript::load(folder, &words))
        .transpose()?;
    let (signal, reused) = load_video_signal(folder, &input, cancel).await?;
    if present(&words) {
        assert_video_input(folder, &words)?;
    }
    let mut report = json!({"path":input["path"],"reused":reused});
    extend(
        &mut report,
        query_video_audio(&signal, script.as_deref(), args)?,
    );
    Ok(report)
}

pub async fn validate_video_timeline(
    folder: &Path,
    version: &Value,
    args: &Value,
    cancel: &CancellationToken,
) -> Result<Value> {
    let options = Evidence::new(args);
    let sources = timeline::sources(version);
    let assert_inputs = || -> Result<()> {
        for input in sources
            .iter()
            .chain([&version["audio"], &version["transcript"]])
            .filter(|v| present(v))
        {
            assert_video_input(folder, input)?;
        }
        Ok(())
    };
    assert_inputs()?;
    let mut media = Vec::new();
    for input in sources {
        media.push(probe_video_source(folder, input, cancel).await?);
    }
    let multi = present(&version["sources"]);
    let analysis = if multi {
        None
    } else {
        version
            .get("audio")
            .or_else(|| media[0].has_audio.then_some(&version["source"]))
    };
    let transcript = version
        .get("transcript")
        .map(|input| transcript::load(folder, input))
        .transpose()?;
    let script = transcript.as_deref();
    let (signal, audio_analysis) = if let Some(input) = analysis {
        let (signal, reused) = load_video_signal(folder, input, cancel).await?;
        let report = json!({"path":input["path"],"duration":round_time(signal.duration),"reused":reused,"thresholdDb":number(options.threshold)});
        (Some(signal), report)
    } else {
        (None, Value::Null)
    };
    let audio_required = analysis.is_some() || script.is_some();
    assert_inputs()?;
    let mut counts = json!({"outsideSource":0,"insideWord":0,"activeAudio":0,"audioUnavailable":0,"quiet":0,"continuous":0,"endpoint":0});
    let mut issues = Vec::new();
    let segments = rows(&version["segments"]);
    for (index, row) in segments.iter().enumerate() {
        if !present(&row["src"]) {
            continue;
        }
        let duration = media[uint(&row["sourceIndex"]) as usize].duration;
        let adjacent = [
            index.checked_sub(1).and_then(|i| segments.get(i)),
            segments.get(index + 1),
        ];
        for (side, boundary) in rows(&row["src"]).iter().enumerate() {
            let time = num(boundary);
            let mut item = compact(
                json!({"id":row["id"],"boundary":if side==0{"start"}else{"end"},
                "time":boundary,"sourceIndex":row["sourceIndex"]}),
            );
            let code = if time > duration + 1e-6 {
                "outsideSource"
            } else if adjacent[side].is_some_and(|other| {
                other["sourceIndex"] == row["sourceIndex"]
                    && other["src"][1 - side].as_f64() == Some(time)
            }) {
                "continuous"
            } else if time == 0. || (time - duration).abs() < 0.001 {
                "endpoint"
            } else if !audio_required {
                continue;
            } else {
                let word = word_at_cut(script, time);
                let energy = signal
                    .as_ref()
                    .map(|s| measure_cut(s, time))
                    .unwrap_or(Value::Null);
                let code = if word.is_some() {
                    "insideWord"
                } else if energy.is_null() {
                    "audioUnavailable"
                } else if num(&energy["rmsDb"]) > options.threshold
                    || num(&energy["peakDb"]) > options.threshold + 9.
                {
                    "activeAudio"
                } else {
                    "quiet"
                };
                if let Some(word) = word {
                    item["word"] = word.clone();
                }
                if present(&energy) {
                    item["energy"] = energy;
                }
                if code != "quiet"
                    && let Some(signal) = &signal
                {
                    let suggestion = suggest(signal, script, time, &options);
                    let t = num(&suggestion["time"]);
                    if present(&suggestion)
                        && t <= duration
                        && if side == 0 {
                            t < num(&row["src"][1])
                        } else {
                            t > num(&row["src"][0])
                        }
                    {
                        item["suggested"] = suggestion;
                    }
                }
                code
            };
            counts[code] = json!(uint(&counts[code]) + 1);
            if matches!(code, "continuous" | "endpoint" | "quiet")
                || (code == "audioUnavailable" && signal.is_none())
            {
                continue;
            }
            item["code"] = json!(code);
            issues.push(item);
        }
    }
    issues.sort_by_key(|item| item["code"] != "outsideSource");
    let mut result = timeline::summary(version);
    result["sourceDuration"] = round_time(media[0].duration);
    if multi {
        result["sourceDurations"] =
            Value::Array(media.iter().map(|m| round_time(m.duration)).collect());
    }
    extend(
        &mut result,
        json!({"audioRequired":audio_required,"audioAnalysis":audio_analysis,
        "transcriptWords":script.map(|script|script.words.len()),"boundsValid":counts["outsideSource"]==0,"boundaries":counts}),
    );
    extend(&mut result, page(&issues, args));
    Ok(result)
}
