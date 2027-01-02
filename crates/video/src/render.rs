mod media;
mod settings;

use crate::brief::check_brief_cuts;
use crate::cache::{SegmentCache, create_private, hash_file, local_file};
use crate::input::{assert_video_input, capture_video_input, read_video_json, video_format};
use crate::timeline::{load_video_timeline, sources};
use crate::{Run, check, compact, conflict, num, present, rows, text, uint, video_metadata};
use indexmap::IndexMap;
use media::{CutMedia, Source};
use serde_json::{Value, json};
use settings::{Settings, by_segment, canvas, check_name, cut_end};
use std::collections::BTreeSet;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use storybench_core::{Result, checked_path, directory, error, file_name, locked, sha256};
use tokio_util::sync::CancellationToken;

fn relative_draft(name: &str) -> Result<String> {
    let file = format!("{name}.mp4");
    Ok(format!("Drafts/Video/{}", file_name(&file)?))
}

fn relative_proofs(name: &str) -> String {
    format!("Work/Video/Renders/{name}")
}

fn proof_file(frame: u64) -> String {
    format!("frame-{frame:07}.png")
}

// Existing timeline and part seals were computed with JSON.stringify. Keep
// its decimal thresholds and normalize integral numbers and negative zero.
fn json_number(number: &serde_json::Number) -> String {
    if number.as_f64() == Some(0.0) {
        return "0".into();
    }
    let raw = number.to_string();
    let (sign, raw) = raw
        .strip_prefix('-')
        .map_or(("", raw.as_str()), |n| ("-", n));
    let (mantissa, exponent) = raw
        .split_once(['e', 'E'])
        .map_or((raw, 0), |(m, e)| (m, e.parse::<i32>().unwrap()));
    let decimal = mantissa.find('.').unwrap_or(mantissa.len()) as i32;
    let digits = mantissa.replace('.', "");
    let leading = (digits.len() - digits.trim_start_matches('0').len()) as i32;
    let digits = digits.trim_start_matches('0').trim_end_matches('0');
    let position = decimal + exponent - leading;
    if position > 0 && position <= 21 {
        let position = position as usize;
        if position >= digits.len() {
            return format!("{sign}{digits}{}", "0".repeat(position - digits.len()));
        }
        let (left, right) = digits.split_at(position);
        return format!("{sign}{left}.{right}");
    }
    if position <= 0 && position > -6 {
        return format!("{sign}0.{}{digits}", "0".repeat((-position) as usize));
    }
    let (first, rest) = digits.split_at(1);
    let dot = if rest.is_empty() { "" } else { "." };
    format!("{sign}{first}{dot}{rest}e{:+}", position - 1)
}

fn stringify(value: &Value, out: &mut String) {
    match value {
        Value::Array(values) => {
            out.push('[');
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                stringify(value, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            out.push('{');
            for (index, (key, value)) in fields.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("JSON key"));
                out.push(':');
                stringify(value, out);
            }
            out.push('}');
        }
        Value::Number(number) => out.push_str(&json_number(number)),
        _ => out.push_str(&value.to_string()),
    }
}

pub(crate) fn json_hash(value: &Value) -> String {
    let mut buffer = String::new();
    stringify(value, &mut buffer);
    sha256(buffer)
}

fn same(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| same(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|((key, left), (other, right))| key == other && same(left, right))
        }
        _ => left == right,
    }
}

struct Paths {
    movie: PathBuf,
    proofs: PathBuf,
}

fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}

fn fresh_paths(folder: &Path, name: &str) -> Result<Paths> {
    check_name(name)?;
    let movie = checked_path(folder, &relative_draft(name)?)?;
    let proofs = checked_path(folder, &relative_proofs(name))?;
    conflict(
        !exists(&movie)? && !exists(&proofs)?,
        "Choose a new render name.",
    )?;
    Ok(Paths { movie, proofs })
}

pub fn require_fresh_render(folder: &Path, name: &str) -> Result<()> {
    fresh_paths(folder, name).map(|_| ())
}

fn saved_timeline(folder: &Path, settings: &Value) -> Result<Value> {
    load_video_timeline(
        folder,
        text(&settings["timeline"]),
        Some(uint(&settings["revision"])),
    )
}

fn check_timeline(folder: &Path, manifest: &Value) -> Result<Value> {
    let timeline = saved_timeline(folder, &manifest["settings"])?;
    check(
        manifest["timelineFingerprint"] == json_hash(&timeline),
        "The rendered timeline revision changed.",
    )?;
    Ok(timeline)
}

struct Manifest {
    reference: Value,
    value: Value,
    timeline: Value,
}

fn read_manifest(folder: &Path, name: &str) -> Result<Manifest> {
    check_name(name)?;
    let reference = local_file(folder, &format!("{}/render.json", relative_proofs(name)))?;
    let value = settings::parse_manifest(&read_video_json(folder, &reference, 16 * 1024 * 1024)?)?;
    let settings = &value["settings"];
    check(
        settings["name"] == name,
        "Render manifest belongs to a different draft.",
    )?;
    let timeline = check_timeline(folder, &value)?;
    check(
        same(&value["sources"], &timeline["sources"]),
        "Render manifest sources do not match the saved timeline.",
    )?;
    let multi = present(&timeline["sources"]);
    if multi {
        check(
            settings["audio"] == "mute"
                && value["audio"] == "silence"
                && !present(&settings["brief"]),
            "Invalid visual-only render settings.",
        )?;
        for source in sources(&timeline) {
            assert_video_input(folder, source)?;
        }
    }

    let layouts = by_segment(&settings["layouts"]);
    let picture_paths = rows(&settings["layouts"])
        .iter()
        .filter_map(|layout| layout.get("picture"));
    let recorded_paths = rows(&value["pictures"])
        .iter()
        .map(|reference| &reference["path"]);
    check(
        picture_paths.eq(recorded_paths),
        "Invalid render picture list.",
    )?;

    let mut seconds = 0.0;
    let mut frame = 0;
    let cuts = rows(&value["cuts"]);
    let segments = rows(&timeline["segments"]);
    check(cuts.len() == segments.len(), "Invalid render cut count.")?;
    for (segment, cut) in segments.iter().zip(cuts) {
        let id = text(&segment["id"]);
        let end = cut_end(&mut seconds, segment, uint(&settings["fps"]));
        let layout = layouts.get(id).copied().unwrap_or(&Value::Null);
        let mute = !present(&segment["src"]) || layout["mute"] == true || multi;
        let timing = ["src", "sourceIndex", "duration"];
        check(
            cut["id"] == id
                && timing
                    .into_iter()
                    .all(|field| same(&cut[field], &segment[field]))
                && end > frame
                && cut["frames"] == json!([frame, end])
                && same(&cut["crop"], &layout["crop"])
                && same(&cut["masks"], layout.get("masks").unwrap_or(&json!([])))
                && cut["mute"] == mute,
            format!("Render manifest has inconsistent settings or timing for {id}"),
        )?;
        frame = end;
    }
    check(
        value["frames"] == frame
            && rows(&value["proofs"])
                .iter()
                .all(|proof| uint(&proof["frame"]) < frame),
        "Invalid render manifest frame range.",
    )?;
    let reuse = &value["reuse"];
    check(
        !present(reuse)
            || (reuse["total"] == cuts.len()
                && uint(&reuse["encoded"]) + uint(&reuse["reused"]) == uint(&reuse["total"])),
        "Invalid render reuse counts.",
    )?;
    Ok(Manifest {
        reference,
        value,
        timeline,
    })
}

pub fn read_video_render_manifest(folder: &Path, name: &str) -> Result<Value> {
    Ok(read_manifest(folder, name)?.value)
}

pub fn validate_render_settings(folder: &Path, timeline: &Value, input: &Value) -> Result<()> {
    settings::resolve(folder, &settings::parse_request(input)?, timeline).map(|_| ())
}

fn cuts_for(
    timeline: &Value,
    settings: &Value,
    sources: &[Source],
    alternate_end: Option<f64>,
) -> Result<Vec<Value>> {
    let mut layouts = by_segment(&settings["layouts"]);
    check(
        layouts.len() == rows(&settings["layouts"]).len(),
        "Use one layout per segment.",
    )?;
    let segments = rows(&timeline["segments"]);
    check(
        (1..=500).contains(&segments.len()),
        "Use 1 to 500 render segments.",
    )?;
    let mut seconds = 0.0;
    let mut frame = 0;
    let mut cuts = Vec::with_capacity(segments.len());
    for segment in segments {
        let id = text(&segment["id"]);
        let src = present(&segment["src"]);
        let source = &sources[uint(&segment["sourceIndex"]) as usize];
        let end = num(&segment["src"][1]);
        check(
            !src || end <= source.end + 0.000001,
            format!("Cut ends beyond the source video: {id}"),
        )?;
        let layout = layouts.shift_remove(id).unwrap_or(&Value::Null);
        let picture = present(&layout["picture"]);
        let crop = layout.get("crop");
        let masks = rows(&layout["masks"]);
        let mute = layout["mute"] == true;
        check(
            src || picture,
            format!("Supply a PNG in layouts[].picture for timed insert {id}"),
        )?;
        check(
            !picture || (crop.is_none() && masks.is_empty()),
            format!("Use a finished picture without crop or masks: {id}"),
        )?;
        check(
            !src || mute || alternate_end.is_none_or(|duration| end <= duration + 0.000001),
            format!("Cut ends beyond the alternate audio: {id}"),
        )?;
        check(
            crop.into_iter().chain(masks).all(|rect| {
                uint(&rect["x"]) + uint(&rect["width"]) <= source.width
                    && uint(&rect["y"]) + uint(&rect["height"]) <= source.height
            }),
            format!("Crop or mask exceeds the oriented source frame: {id}"),
        )?;
        let end_frame = cut_end(&mut seconds, segment, uint(&settings["fps"]));
        check(
            end_frame > frame,
            format!("Cut is shorter than one rendered frame: {id}"),
        )?;
        cuts.push(compact(json!({"id":id,"src":segment["src"],"sourceIndex":segment["sourceIndex"],
            "duration":segment["duration"],"frames":[frame,end_frame],"crop":layout["crop"],
            "masks":masks,"mute":!src || mute || present(&timeline["sources"]),"visual":segment["visual"]})));
        frame = end_frame;
    }
    if let Some((id, _)) = layouts.first() {
        return Err(error(
            400,
            format!("Layout refers to an unknown segment: {id}"),
        ));
    }
    check(
        seconds <= 6.0 * 3600.0,
        "Render duration exceeds six hours.",
    )?;
    Ok(cuts)
}

fn review_frames(cuts: &[Value], frames: u64, settings: &Value) -> Result<Vec<u64>> {
    let fps = num(&settings["fps"]);
    if let Some(times) = settings["proofTimes"].as_array() {
        check(
            times.iter().all(|time| num(time) < frames as f64 / fps),
            "Proof time is outside the render.",
        )?;
        return Ok(times
            .iter()
            .map(|time| ((num(time) * fps).floor() as u64).min(frames - 1))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect());
    }
    let count = cuts.len().min(12);
    let intervals = (count - 1).max(1);
    Ok((0..count)
        .map(|index| {
            let index = (index * (cuts.len() - 1) + intervals / 2) / intervals;
            let cut = &cuts[index];
            (uint(&cut["frames"][0]) + uint(&cut["frames"][1]) - 1) / 2
        })
        .collect())
}

fn key(toolchain: &str, cut: &Value, canvas: [u64; 3], media: &CutMedia) -> String {
    let [width, height, fps] = canvas;
    let video = media.picture.cloned().unwrap_or_else(|| {
        json!([
            media.source,
            media.video["index"],
            cut["src"],
            cut["crop"],
            cut["masks"]
        ])
    });
    let audio = media.audio.filter(|_| cut["mute"] != true).map(|audio| {
        json!([
            media.alternate.unwrap_or(media.source),
            audio["index"],
            cut["src"]
        ])
    });
    json_hash(&json!([
        2,
        toolchain,
        width,
        height,
        fps,
        media::cut_frames(cut),
        video,
        audio
    ]))
}

fn alternate_audio<'a>(settings: &Value, timeline: &'a Value) -> Result<Option<&'a Value>> {
    if settings["audio"] != "alternate" {
        return Ok(None);
    }
    timeline
        .get("audio")
        .ok_or_else(|| error(400, "The timeline has no alternate audio."))
        .map(Some)
}

fn private_file(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(windows)]
    let _ = path;
    Ok(())
}

pub(crate) async fn render_video(folder: &Path, request: &Value, run: &Run) -> Result<Value> {
    run.check()?;
    let request = settings::parse_request(request)?;
    let timeline = saved_timeline(folder, &request)?;
    let Settings {
        value: settings,
        pinned_pictures,
    } = settings::resolve(folder, &request, &timeline)?;
    let brief = &settings["brief"];
    let brief_revision = check_brief_cuts(folder, brief, &timeline)?;
    let name = text(&settings["name"]);
    let sources = sources(&timeline);
    let alternate = alternate_audio(&settings, &timeline)?;
    require_fresh_render(folder, name)?;
    let total = rows(&timeline["segments"]).len() + 4;
    run.report(0, total, "Inspecting source media");
    for source in sources {
        assert_video_input(folder, source)?;
    }
    let mut inspections = Vec::with_capacity(sources.len());
    for source in sources {
        inspections.push(media::inspect_source(folder, source, &run.cancel).await?);
    }
    let alternate_info = if let Some(audio) = alternate {
        Some(
            media::probe(
                folder,
                audio,
                video_format(text(&audio["path"]), "audio")?,
                &run.cancel,
            )
            .await?,
        )
    } else {
        None
    };
    let audio = if settings["audio"] == "mute" {
        None
    } else if let Some(info) = &alternate_info {
        media::audio_stream(info)
    } else {
        inspections[0].audio.as_ref()
    };
    check(
        alternate.is_none() || audio.is_some(),
        "No usable audio stream in the alternate file.",
    )?;
    let alternate_end = alternate_info
        .as_ref()
        .zip(audio)
        .map(|(info, audio)| media::duration(info, audio));
    let cuts = cuts_for(&timeline, &settings, &inspections, alternate_end)?;
    let frames = uint(&cuts.last().expect("nonempty cut plan")["frames"][1]);
    let sampled_frames = review_frames(&cuts, frames, &settings)?;
    let mut pictures = IndexMap::new();
    for layout in rows(&settings["layouts"]) {
        if let Some(path) = layout["picture"].as_str() {
            let id = text(&layout["segment"]);
            let reference = match pinned_pictures.get(id) {
                Some(pinned) => pinned.clone(),
                None => capture_video_input(folder, path, "picture")?,
            };
            pictures.insert(id, reference);
        }
    }

    let renders = directory(&directory(&directory(folder, "Work")?, "Video")?, "Renders")?;
    directory(&directory(folder, "Drafts")?, "Video")?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".render-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let staging = builder.tempdir_in(&renders)?;
    let cwd = staging.path();
    let result = async {
        let cache = SegmentCache::open(folder);
        let toolchain = if cache.is_some() {
            json_hash(&json!(media::toolchain(&run.cancel).await?))
        } else {
            String::new()
        };
        let (mut encoded, mut reused) = (0, 0);
        let canvas = canvas(&settings);
        for (index, cut) in cuts.iter().enumerate() {
            let source_index = uint(&cut["sourceIndex"]) as usize;
            let media = CutMedia {
                source: &sources[source_index],
                alternate,
                video: &inspections[source_index].video,
                audio,
                picture: pictures.get(text(&cut["id"])),
            };
            let filename = media::part_file(index);
            assert_video_input(folder, media.source)?;
            let key = cache.as_ref().map(|_| key(&toolchain, cut, canvas, &media));
            if let Some((cache, key)) = cache.as_ref().zip(key.as_deref())
                && cache
                    .restore(key, &cwd.join(&filename), &run.cancel)
                    .await?
                {
                    reused += 1;
                    run.report(
                        index + 1,
                        total,
                        format!("Reused segment {} of {}", index + 1, cuts.len()),
                    );
                    continue;
            }
            run.report(
                index + 1,
                total,
                format!("Rendering segment {} of {}", index + 1, cuts.len()),
            );
            media
                .render(folder, cwd, &filename, cut, canvas, run)
                .await?;
            encoded += 1;
            assert_video_input(folder, media.source)?;
            if let Some(refs) = alternate {
                assert_video_input(folder, refs)?;
            }
            if let Some(refs) = media.picture {
                assert_video_input(folder, refs)?;
            }
            if let Some((cache, key)) = cache.as_ref().zip(key.as_deref()) {
                cache.save(key, cwd, &filename, &run.cancel).await?;
            }
        }
        run.report(total - 3, total, "Assembling the MP4");
        let frames = media::assemble(cwd, &cuts, canvas[2], run).await?;
        private_file(&cwd.join("movie.mp4"))?;
        let movie = capture_video_input(cwd, "movie.mp4", "source")?;
        run.report(total - 2, total, "Verifying video and audio timing");
        let media = media::verify(cwd, &movie, canvas, frames, run).await?;
        run.report(total - 1, total, "Extracting review frames");
        let proof_dir = cwd.join("proofs");
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&proof_dir)?;
        }
        #[cfg(windows)]
        fs::create_dir(&proof_dir)?;
        let mut proofs = Vec::new();
        for frame in sampled_frames {
            let filename = proof_file(frame);
            media::extract_proof(
                cwd,
                &movie,
                &proof_dir,
                &filename,
                frame,
                canvas[2],
                &run.cancel,
            )
            .await?;
            private_file(&proof_dir.join(&filename))?;
            let reference = local_file(&proof_dir, &filename)?;
            proofs.push(
                json!({"frame":frame,"sha256":hash_file(&proof_dir, &reference, &run.cancel).await?}),
            );
        }
        let audio_kind = if audio.is_some() && cuts.iter().any(|cut| cut["mute"] != true) {
            text(&settings["audio"])
        } else {
            "silence"
        };
        let digest = hash_file(cwd, &movie, &run.cancel).await?;
        let manifest = compact(json!({
            "format": 1,
            "settings": settings,
            "inheritFrom": request["inheritFrom"],
            "briefRevision": brief_revision,
            "reuse": {"encoded": encoded, "reused": reused, "total": cuts.len()},
            "pictures": pictures.values().collect::<Vec<_>>(),
            "sources": timeline["sources"],
            "timelineFingerprint": json_hash(&timeline),
            "frames": frames,
            "sha256": digest,
            "media": media,
            "cuts": cuts,
            "audio": audio_kind,
            "visualGuidance": visual_guidance(&cuts),
            "proofs": proofs
        }));
        let mut out = create_private(&proof_dir.join("render.json"))?;
        serde_json::to_writer_pretty(&mut out, &manifest)?;
        out.write_all(b"\n")?;
        drop(out);
        let publish = || {
            locked(&renders.join(".publish.db"), || {
                run.check()?;
                for source in sources {
                    assert_video_input(folder, source)?;
                }
                if let Some(reference) = alternate {
                    assert_video_input(folder, reference)?;
                }
                for reference in pictures.values() {
                    assert_video_input(folder, reference)?;
                }
                let movie = assert_video_input(cwd, &movie)?;
                check_timeline(folder, &manifest)?;
                conflict(
                    check_brief_cuts(folder, brief, &timeline)? == brief_revision,
                    "The editing brief changed during rendering. Render again.",
                )?;
                let targets = fresh_paths(folder, name)?;
                fs::rename(&proof_dir, &targets.proofs)?;
                if let Err(err) = fs::hard_link(&movie, &targets.movie) {
                    fs::rename(&targets.proofs, &proof_dir)?;
                    return Err(err.into());
                }
                Ok(())
            })
        };
        if present(brief) {
            let briefs = video_metadata(folder, "briefs", false)?
                .ok_or_else(|| error(409, "The editing brief is unavailable."))?;
            locked(&briefs.join("lock.db"), publish)?;
        } else {
            publish()?;
        }
        // Publication has committed even if the progress observer disconnects.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run.report(total, total, "Draft and review frames ready");
        }));
        summary(&manifest)
    }
    .await;
    staging.close()?;
    result
}

fn visual_guidance(cuts: &[Value]) -> Vec<&Value> {
    cuts.iter()
        .filter(|cut| !text(&cut["visual"]).is_empty())
        .map(|cut| &cut["id"])
        .collect()
}

fn summary(manifest: &Value) -> Result<Value> {
    let settings = &manifest["settings"];
    let name = text(&settings["name"]);
    let base = relative_proofs(name);
    let count = rows(&manifest["cuts"]).len();
    let default_reuse = json!({"encoded":count,"reused":0,"total":count});
    let fps = num(&settings["fps"]);
    let proofs = rows(&manifest["proofs"]).iter().map(|proof| {
        let frame = uint(&proof["frame"]);
        json!({"time":crate::number(frame as f64 / fps),"path":format!("{base}/{}",proof_file(frame))})
    }).collect::<Vec<_>>();
    Ok(compact(
        json!({"path":relative_draft(name)?,"manifest":format!("{base}/render.json"),
        "timeline":settings["timeline"],"revision":settings["revision"],"brief":settings["brief"],
        "inheritFrom":manifest["inheritFrom"],"sha256":manifest["sha256"],"media":manifest["media"],
        "audio":manifest["audio"],"segments":count,"reuse":manifest.get("reuse").unwrap_or(&default_reuse),
        "visualGuidance":manifest["visualGuidance"],"proofs":proofs}),
    ))
}

pub async fn verify_render_movie(
    folder: &Path,
    name: &str,
    digest: &str,
    cancel: &CancellationToken,
) -> Result<Value> {
    let movie = capture_video_input(folder, &relative_draft(name)?, "source")?;
    check(
        hash_file(folder, &movie, cancel).await? == digest,
        "Rendered video changed.",
    )?;
    Ok(movie)
}

pub(crate) async fn verify_video_render(folder: &Path, name: &str, run: &Run) -> Result<Value> {
    run.check()?;
    let Manifest {
        reference,
        value: mut manifest,
        timeline,
    } = read_manifest(folder, name)?;
    let settings = &manifest["settings"];
    run.report(0, 3, "Checking the timeline and source identity");
    let alternate = alternate_audio(settings, &timeline)?;
    let inputs = || {
        sources(&timeline)
            .iter()
            .chain(rows(&manifest["pictures"]))
            .chain(alternate)
    };
    for input in inputs() {
        assert_video_input(folder, input)?;
    }
    let movie = verify_render_movie(folder, name, text(&manifest["sha256"]), &run.cancel).await?;
    run.report(1, 3, "Decoding the draft and checking timing");
    let media = media::verify(
        folder,
        &movie,
        canvas(settings),
        uint(&manifest["frames"]),
        run,
    )
    .await?;
    run.report(2, 3, "Checking the review frames");
    let proof_refs = rows(&manifest["proofs"])
        .iter()
        .map(|proof| {
            local_file(
                folder,
                &format!(
                    "{}/{}",
                    relative_proofs(name),
                    proof_file(uint(&proof["frame"]))
                ),
            )
        })
        .collect::<Result<Vec<_>>>()?;
    for (proof, reference) in rows(&manifest["proofs"]).iter().zip(&proof_refs) {
        check(
            hash_file(folder, reference, &run.cancel).await? == text(&proof["sha256"]),
            format!("Render proof changed: {}", text(&reference["path"])),
        )?;
    }
    for reference in [&movie, &reference].into_iter().chain(&proof_refs) {
        assert_video_input(folder, reference)?;
    }
    check_timeline(folder, &manifest)?;
    for input in inputs() {
        assert_video_input(folder, input)?;
    }
    run.report(3, 3, "Draft verified");
    manifest["media"] = media;
    manifest["cuts"] = timeline["segments"].clone();
    manifest["visualGuidance"] = json!(visual_guidance(rows(&timeline["segments"])));
    summary(&manifest)
}

#[cfg(test)]
mod tests;
