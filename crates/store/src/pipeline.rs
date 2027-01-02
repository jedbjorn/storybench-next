use super::*;
use std::io::{Seek, SeekFrom};
use storage::{ReviewedFile, active_folders, check_cancelled, digest};

const CHANGED: &str = "Pipeline files changed. Review cleanup again.";

type FilesByPath<'a> = HashMap<&'a str, &'a ReviewedFile>;
type Sources<'a> = HashMap<(&'a str, &'a str), Option<&'a ReviewedFile>>;
type Episodes<'a> = HashMap<(&'a str, &'a str), &'a Release<'a>>;

pub(super) struct CacheItem {
    id: String,
    label: &'static str,
    targets: Vec<ReviewedFile>,
    input: Option<ReviewedFile>,
    keep: Option<&'static str>,
    note: Option<String>,
    release: Option<(String, String)>,
    evidence: Vec<ReviewedFile>,
    bytes: u64,
}

impl CacheItem {
    fn new(
        label: &'static str,
        targets: impl IntoIterator<Item = ReviewedFile>,
        input: Option<&ReviewedFile>,
    ) -> Self {
        let targets: Vec<_> = targets.into_iter().collect();
        Self {
            id: uuid(),
            label,
            bytes: targets.iter().map(|file| file.bytes).sum(),
            targets,
            input: input.cloned(),
            keep: input.map(|_| "Keep recording"),
            note: None,
            release: None,
            evidence: Vec::new(),
        }
    }

    pub(super) fn public(&self) -> Value {
        let mut item = json!({
            "id": self.id, "label": self.label, "bytes": self.bytes,
            "paths": self.targets.iter().map(|file| &file.path).collect::<Vec<_>>(),
        });
        if let Some(input) = &self.input {
            item["input"] = json!(input.path);
        }
        if let Some(keep) = self.keep {
            item["keep"] = json!(keep);
        }
        if let Some(note) = &self.note {
            item["note"] = json!(note);
        }
        item
    }
}

fn episode(relative: &str) -> Option<(&str, &str)> {
    let capture = pattern!(
        r"^((?:\.pipeline|Pipeline)/Video/[^/]+/content/[0-9]{4}-(?:0[1-9]|1[0-2])-[^/]+)/"
    )
    .captures(relative)?;
    Some((capture.get(1)?.as_str(), &relative[capture.get(0)?.end()..]))
}

// OCR can be hundreds of MB. Read the generator's header and closing marker
// to keep recognized words out of the review.
fn metadata(root: &Path, file: &ReviewedFile, ocr: bool) -> Result<Value> {
    let mut handle = file.open(root, CHANGED)?;
    let mut head = vec![0; file.bytes.min(16_384) as usize];
    match handle.read_exact(&mut head) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(Value::Null),
        Err(err) => return Err(err.into()),
    }
    let decoded = String::from_utf8_lossy(&head);
    if !ocr {
        return Ok(serde_json::from_str(&decoded).unwrap_or_default());
    }
    let Some(end) = decoded.find(",\"frames\":[{\"t\":") else {
        return Ok(Value::Null);
    };
    let mut tail = [0; 3];
    handle.seek(SeekFrom::Start(file.bytes - tail.len() as u64))?;
    match handle.read_exact(&mut tail) {
        Ok(()) if tail == *b"}]}" => {}
        Ok(()) => return Ok(Value::Null),
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(Value::Null),
        Err(err) => return Err(err.into()),
    }
    Ok(serde_json::from_str(&format!("{}}}", &decoded[..end])).unwrap_or_default())
}

fn valid_scan(info: &Value) -> bool {
    pattern!(r"^[^/\\]+\.(?i-u:mp4|mov|mkv|webm|m4v)$").is_match(s(&info["video"]))
        && info["ignore"].is_array()
        && [
            &info["width"],
            &info["height"],
            &info["fps"],
            &info["duration"],
            &info["stats"]["sampled"],
        ]
        .iter()
        .all(|v| v.as_f64().is_some_and(|n| n.is_finite() && n > 0.0))
}

fn stem(name: &str) -> &str {
    name.rsplit_once('.').map_or(name, |(stem, _)| stem)
}

fn source_map(files: &[ReviewedFile]) -> Sources<'_> {
    let mut sources = HashMap::new();
    for file in files
        .iter()
        .filter(|file| file.relative.starts_with("Source/"))
    {
        sources
            .entry((file.member.as_str(), basename(&file.path)))
            .and_modify(|previous| *previous = None)
            .or_insert(Some(file));
    }
    sources
}

pub(super) fn review_caches(
    root: &Path,
    files: &[ReviewedFile],
    members: &[Value],
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<CacheItem>> {
    let by_path: FilesByPath<'_> = files.iter().map(|f| (f.path.as_str(), f)).collect();
    let sources = source_map(files);
    let mut items = Vec::new();
    for file in files {
        check_cancelled(cancelled)?;
        if pattern!(r"^\.storybench-video/render-parts/[0-9a-f]{64}\.mov$").is_match(&file.relative)
        {
            let seal_path = format!("{}.json", stem(&file.path));
            if let Some(seal) = by_path
                .get(seal_path.as_str())
                .filter(|seal| seal.bytes <= 1024)
            {
                let info = metadata(root, seal, false)?;
                let hash = s(&info["sha256"]);
                if info["size"].as_f64() == Some(file.bytes as f64)
                    && pattern!(r"^[a-f0-9]{64}$").is_match(hash)
                    && hash == digest(root, file, cancelled)?
                {
                    items.push(CacheItem::new(
                        "Render segment",
                        [file.clone(), (*seal).clone()],
                        None,
                    ));
                }
            }
            continue;
        }
        let Some((_, rest)) = episode(&file.relative) else {
            continue;
        };
        let Some(scan) =
            pattern!(r"^privacy/work/[^/]+/(masked/)?screen-text-([^/]+)\.json$").captures(rest)
        else {
            continue;
        };
        let info = metadata(root, file, true)?;
        let video = s(&info["video"]);
        if !valid_scan(&info) || stem(video) != &scan[2] {
            continue;
        }
        let input = match scan.get(1) {
            Some(_) if video == "source-masked.mp4" => {
                let path = format!("{}/source-masked.mp4", dirname(dirname(&file.path)));
                by_path.get(path.as_str()).copied()
            }
            None => sources
                .get(&(file.member.as_str(), video))
                .copied()
                .flatten(),
            _ => None,
        };
        if let Some(input) = input.filter(|input| input.mtime <= file.mtime) {
            items.push(CacheItem::new(
                "Screen text scan",
                [file.clone()],
                Some(input),
            ));
        }
    }

    let releases = releases(members, &by_path);
    let approved = approved_episodes(root, files, &releases, cancelled)?;
    let guard = protection(root, members)?;
    let recordings = RecordingFiles {
        files,
        by_path,
        sources,
    };
    for master in files {
        check_cancelled(cancelled)?;
        if let Some(item) = original(root, master, &recordings, &approved, &releases, &guard)? {
            items.push(item);
        }
    }
    let mut work: IndexMap<_, Vec<_>> = IndexMap::new();
    for file in files {
        check_cancelled(cancelled)?;
        let Some((folder, rest)) = episode(&file.relative) else {
            continue;
        };
        let Some(name) = work_name(rest) else {
            continue;
        };
        if !(pattern!(r"\.(?i-u:mp4|mov|mkv|webm|m4v|wav|f32|m4a|aac|flac)$").is_match(name)
            || pattern!(r"^screen-text-.+\.json$").is_match(name))
            || dirname(&file.relative)
                .split('/')
                .any(|part| part == "masked")
            || file.relative.contains("source-masked")
        {
            continue;
        }
        let key = (file.member.as_str(), folder);
        let Some(release) = approved.get(&key) else {
            continue;
        };
        // Work after the approval may be part of the next cut or a Short.
        if file.mtime <= release.created && !guard.holds(file) {
            work.entry(key).or_default().push(file.clone());
        }
    }
    for (key, targets) in work {
        let release = approved[&key];
        let mut item = CacheItem::new("Episode work files", targets, Some(release.file));
        item.keep = Some("Approved release");
        item.release = Some(release.reference());
        items.push(item);
    }
    items.sort_by_key(|item| std::cmp::Reverse(item.bytes));
    Ok(items)
}

fn work_name(rest: &str) -> Option<&str> {
    let work = rest.strip_prefix("work/").or_else(|| {
        let (outer, inner) = rest.split_once('/')?;
        if outer == "privacy" {
            return None;
        }
        inner.strip_prefix("work/")
    })?;
    Some(basename(work))
}

fn is_video_release(record: &Value) -> bool {
    let missing = truthy(&record["missing"]);
    record["kind"] == "release" && record["mode"] == "video" && !yes(&record["retired"]) && !missing
}

fn movie_path(path: &str) -> bool {
    pattern!(r"\.(?i-u:mp4|mov|mkv|webm|m4v)$").is_match(path)
}

struct Protection<'a> {
    held: HashMap<&'a str, Option<HashSet<String>>>,
    live: HashSet<(&'a str, &'a str)>,
}

impl Protection<'_> {
    fn holds(&self, file: &ReviewedFile) -> bool {
        self.held
            .get(file.member.as_str())
            .and_then(Option::as_ref)
            .is_none_or(|paths| paths.contains(&file.relative))
    }
}

fn protection<'a>(root: &Path, members: &'a [Value]) -> Result<Protection<'a>> {
    let mut held = HashMap::new();
    let mut live = HashSet::new();
    for member in members {
        let id = s(&member["id"]);
        if yes(&member["retired"]) {
            held.insert(id, Some(HashSet::new()));
            continue;
        }
        let ids = cleanup::protected_files(member, &Value::Null);
        let mut paths = timeline_inputs(&root.join(s(&member["folder"])))?;
        for record in rows(&member["files"]) {
            if let Some(paths) = &mut paths
                && (yes(&record["pinned"]) || ids.contains(s(&record["id"])))
            {
                paths.insert(s(&record["path"]).into());
            }
            if is_video_release(record) {
                live.insert((id, s(&record["id"])));
            }
        }
        held.insert(id, paths);
    }
    Ok(Protection { held, live })
}

fn timeline_inputs(folder: &Path) -> Result<Option<HashSet<String>>> {
    fn visit(value: &Value, found: &mut HashSet<String>) {
        match value {
            Value::Array(values) => values.iter().for_each(|entry| visit(entry, found)),
            Value::Object(fields) => {
                if let (Some(path), Some(_)) =
                    (value["path"].as_str(), value["fingerprint"].as_str())
                {
                    found.insert(path.into());
                }
                fields.values().for_each(|entry| visit(entry, found));
            }
            _ => {}
        }
    }

    let mut found = HashSet::new();
    let dirs = match fs::read_dir(folder.join(".storybench-video/timelines")) {
        Ok(dirs) => dirs,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Some(found)),
        Err(_) => return Ok(None),
    };
    for dir in dirs {
        let dir = dir?;
        if !dir.file_type()?.is_dir() {
            continue;
        }
        for file in fs::read_dir(dir.path())? {
            let file = file?;
            let path = file.path();
            let info = lstat(&path)?;
            if !file.file_name().to_string_lossy().ends_with(".json") {
                continue;
            }
            // An unreadable revision may bind any file in the project.
            if !info.is_some_and(|i| i.is_file() && i.len() <= 4 * 1024 * 1024) {
                return Ok(None);
            }
            let parsed = fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok());
            let Some(revision) = parsed else {
                return Ok(None);
            };
            visit(&revision, &mut found);
        }
    }
    Ok(Some(found))
}

struct Release<'a> {
    file: &'a ReviewedFile,
    created: i128,
    record: &'a str,
}

impl Release<'_> {
    fn reference(&self) -> (String, String) {
        (self.file.member.clone(), self.record.into())
    }
}

fn releases<'a>(members: &'a [Value], by_path: &FilesByPath<'a>) -> Vec<Release<'a>> {
    let mut releases = Vec::new();
    for member in members.iter().filter(|p| !yes(&p["retired"])) {
        for record in rows(&member["files"])
            .iter()
            .filter(|r| is_video_release(r))
        {
            let path = format!("{}/{}", s(&member["folder"]), s(&record["path"]));
            if let Some(file) = by_path
                .get(path.as_str())
                .filter(|file| movie_path(&file.path))
                && let Some(created) = to_millis(&record["createdAt"])
            {
                releases.push(Release {
                    file,
                    created: i128::from(created) * 1_000_000,
                    record: s(&record["id"]),
                });
            }
        }
    }
    releases
}

fn cached_digest<'a>(
    root: &Path,
    file: &'a ReviewedFile,
    hashes: &mut HashMap<&'a str, String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<()> {
    if let std::collections::hash_map::Entry::Vacant(slot) = hashes.entry(&file.path) {
        slot.insert(digest(root, file, cancelled)?);
    }
    Ok(())
}

fn approved_episodes<'a>(
    root: &Path,
    files: &'a [ReviewedFile],
    releases: &'a [Release<'a>],
    cancelled: &dyn Fn() -> bool,
) -> Result<Episodes<'a>> {
    let mut by_size: HashMap<_, Vec<_>> = HashMap::new();
    for release in releases {
        by_size.entry(release.file.bytes).or_default().push(release);
    }
    let mut hashes = HashMap::new();
    let mut approved = HashMap::new();
    for file in files {
        check_cancelled(cancelled)?;
        let Some((folder, rest)) = episode(&file.relative) else {
            continue;
        };
        if rest.contains('/') || !movie_path(&file.path) {
            continue;
        }
        let key = (file.member.as_str(), folder);
        if approved.contains_key(&key) {
            continue;
        }
        if let Some(candidates) = by_size.get(&file.bytes) {
            cached_digest(root, file, &mut hashes, cancelled)?;
            for release in candidates {
                cached_digest(root, release.file, &mut hashes, cancelled)?;
                if hashes[file.path.as_str()] == hashes[release.file.path.as_str()] {
                    approved.insert(key, *release);
                    break;
                }
            }
        }
    }
    Ok(approved)
}

fn clean_audit(root: &Path, file: &ReviewedFile) -> Result<bool> {
    if file.bytes < 8 {
        return Ok(false);
    }
    let mut handle = file.open(root, CHANGED)?;
    let mut tail = vec![0; file.bytes.min(512) as usize];
    handle.seek(SeekFrom::Start(file.bytes - tail.len() as u64))?;
    match handle.read_exact(&mut tail) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(false),
        Err(err) => return Err(err.into()),
    }
    let tail = String::from_utf8_lossy(&tail);
    let verdict = tail.trim_end().rsplit('\n').next().unwrap_or_default();
    Ok(pattern!(r"^RESULT\s+CLEAN:").is_match(verdict))
}

struct RecordingFiles<'a> {
    files: &'a [ReviewedFile],
    by_path: FilesByPath<'a>,
    sources: Sources<'a>,
}

fn original(
    root: &Path,
    master: &ReviewedFile,
    recordings: &RecordingFiles<'_>,
    approved: &Episodes<'_>,
    releases: &[Release<'_>],
    guard: &Protection<'_>,
) -> Result<Option<CacheItem>> {
    let RecordingFiles {
        files,
        by_path,
        sources,
    } = recordings;
    if basename(&master.relative) != "source-masked.mp4" {
        return Ok(None);
    }
    let Some((folder, rest)) = episode(&master.relative) else {
        return Ok(None);
    };
    if !pattern!(r"^privacy/work/[^/]+/source-masked\.mp4$").is_match(rest) {
        return Ok(None);
    }
    let linked = approved.get(&(master.member.as_str(), folder)).copied();
    let release = linked.or_else(|| {
        releases
            .iter()
            .filter(|release| release.created > master.mtime)
            .min_by_key(|release| release.created)
    });
    let Some(release) = release else {
        return Ok(None);
    };
    let Some(seal) = by_path
        .get(format!("{}.json", master.path).as_str())
        .filter(|file| file.bytes <= 4096)
    else {
        return Ok(None);
    };
    let sealed = metadata(root, seal, false)?;
    let version = sealed["version"]
        .as_f64()
        .or_else(|| s(&sealed["version"]).trim().parse().ok());
    let Some(duration) = sealed["duration"].as_f64().filter(|n| n.is_finite()) else {
        return Ok(None);
    };
    if sealed["tool"] != "mask.py"
        || !version.is_some_and(|version| version >= 2.0)
        || sealed["masked"] != "source-masked.mp4"
        || sealed["maskedBytes"].as_f64() != Some(master.bytes as f64)
        || !sealed["source"].is_string()
        || !sealed["bytes"].as_f64().is_some_and(|n| n.fract() == 0.0)
        || !sealed["audioTracks"]
            .as_f64()
            .is_some_and(|n| n.fract() == 0.0)
    {
        return Ok(None);
    }

    let base = dirname(&master.path);
    let Some(masked_scan) = by_path
        .get(format!("{base}/masked/screen-text-source-masked.json").as_str())
        .filter(|file| file.mtime >= master.mtime)
    else {
        return Ok(None);
    };
    let audit = ["masked/audit-source-masked.txt", "audit-source-masked.txt"]
        .into_iter()
        .filter_map(|path| by_path.get(format!("{base}/{path}").as_str()))
        .find(|file| file.mtime >= master.mtime);
    let Some(audit) = audit else {
        return Ok(None);
    };
    if !clean_audit(root, audit)? {
        return Ok(None);
    }
    let masked = metadata(root, masked_scan, true)?;
    if !valid_scan(&masked)
        || masked["video"] != "source-masked.mp4"
        || !masked["duration"]
            .as_f64()
            .is_some_and(|n| (n - duration).abs() <= 1.0)
    {
        return Ok(None);
    }

    let source = s(&sealed["source"]);
    let Some(original) = sources
        .get(&(master.member.as_str(), source))
        .copied()
        .flatten()
    else {
        return Ok(None);
    };
    if sealed["bytes"].as_f64() != Some(original.bytes as f64)
        || master.mtime < original.mtime
        || guard.holds(original)
    {
        return Ok(None);
    }
    let mut targets = vec![original.clone()];
    for file in files.iter().filter(|file| dirname(&file.path) == base) {
        let name = basename(&file.path);
        let Some(stem) = pattern!(r"^screen-text-(.+)\.json$")
            .captures(name)
            .and_then(|m| m.get(1))
        else {
            continue;
        };
        if stem.as_str() != "source-masked" {
            let info = metadata(root, file, true)?;
            if valid_scan(&info) && info["video"] == source && self::stem(source) == stem.as_str() {
                targets.push(file.clone());
            }
        }
    }
    let mut item = CacheItem::new("Original recording", targets, Some(master));
    item.keep = Some("Keep masked master");
    let reason = if linked.is_some() {
        "Approved cut"
    } else {
        "Released after masking"
    };
    item.note = Some(format!("{reason} · {}", release.file.path));
    item.release = Some(release.reference());
    item.evidence = vec![(*seal).clone(), (*masked_scan).clone(), (*audit).clone()];
    Ok(Some(item))
}

pub(super) fn clear_caches(
    root: &Path,
    members: &[Value],
    review: &[CacheItem],
    selected: &[Value],
) -> Result<Value> {
    check!(!selected.is_empty(), "Review pipeline cleanup first.", 409);
    let wanted: HashSet<_> = selected.iter().filter_map(Value::as_str).collect();
    let items: Vec<_> = review
        .iter()
        .filter(|item| wanted.contains(item.id.as_str()))
        .collect();
    check!(items.len() == selected.len(), CHANGED, 409);
    let active = active_folders(members);
    let mounts = retirement::mount_points()?;
    let device = identity(&stat(root)?).0;
    let verify = |file: &ReviewedFile| -> Result<PathBuf> {
        check!(file.in_active_folder(&active), CHANGED, 409);
        let mut parts = file.path.split('/').enumerate().peekable();
        let mut target = root.to_path_buf();
        while let Some((index, part)) = parts.next() {
            target.push(part);
            let info = lstat(&target)?
                .filter(|info| identity(info).0 == device && !mounts.contains(&target))
                .ok_or_else(|| error(409, CHANGED))?;
            if parts.peek().is_none() {
                check!(
                    info.is_file() && links(&info) == 1 && fingerprint(&info) == file.stamp,
                    CHANGED,
                    409
                );
            } else {
                check!(info.is_dir(), CHANGED, 409);
                if index > 0 {
                    check!(
                        !target.join(MANIFEST).exists() && !target.join(".storybench").exists(),
                        CHANGED,
                        409
                    );
                }
            }
        }
        Ok(target)
    };

    // The manifests and timelines can change while the review is open.
    let guard = protection(root, members)?;
    for item in &items {
        if let Some((member, record)) = &item.release {
            check!(
                guard.live.contains(&(member.as_str(), record.as_str())),
                CHANGED,
                409
            );
            check!(
                item.targets.iter().all(|file| !guard.holds(file)),
                CHANGED,
                409
            );
        }
    }
    let mut inputs = IndexMap::new();
    let mut targets = IndexMap::new();
    for item in &items {
        for file in item.input.iter().chain(&item.evidence) {
            inputs.insert(file.path.as_str(), file);
        }
        for file in &item.targets {
            targets.insert(file.path.as_str(), file);
        }
    }
    // A selected target can also be another item's input or target.
    for path in targets.keys() {
        inputs.shift_remove(path);
    }
    for file in inputs.values().chain(targets.values()) {
        verify(file)?;
    }
    for file in inputs.values() {
        verify(file)?;
    }
    let mut bytes = 0;
    for file in targets.values() {
        fs::remove_file(verify(file)?)?;
        bytes += file.bytes;
    }
    Ok(json!({"bytes": bytes, "removed": items.len()}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_truthy_missing_marker_excludes_a_release() {
        let mut record = json!({"kind":"release", "mode":"video"});
        assert!(is_video_release(&record));
        record["missing"] = json!("missing");
        assert!(!is_video_release(&record));
    }

    fn reviewed(root: &Path, relative: &str, data: impl AsRef<[u8]>) -> Result<ReviewedFile> {
        let path = format!("project/{relative}");
        let target = root.join(&path);
        fs::create_dir_all(target.parent().unwrap())?;
        fs::write(&target, data)?;
        let info = stat(&target)?;
        Ok(ReviewedFile {
            path,
            relative: relative.into(),
            member: "project".into(),
            stamp: fingerprint(&info),
            bytes: info.len(),
            mtime: mtime(&info),
        })
    }

    #[test]
    fn ocr_metadata_ignores_frame_contents_and_requires_the_generator_markers() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let header = r#"{"video":"raw.MP4","fps":3,"width":1920,"height":1080,"duration":12,"ignore":[],"stats":{"sampled":36},"frames":[{"t":0,"words":[""#;
        let ocr = format!(r#"{header}{}"]}}]}}"#, "private words ".repeat(8192));
        let input = reviewed(root, "Source/raw.MP4", "recording")?;
        let scan_path = ".pipeline/Video/series/content/2026-03-demo/privacy/work/recording/screen-text-raw.json";
        let scan = reviewed(root, scan_path, &ocr)?;
        let members = [json!({"id":"project", "folder":"project"})];
        let items = review_caches(root, &[input.clone(), scan.clone()], &members, &|| false)?;
        let [item] = items.as_slice() else {
            panic!("expected one screen text scan");
        };
        let public = item.public().to_string();
        assert!(!public.contains("private words"));
        assert!(!public.contains("frames"));
        assert!(public.contains("Source/raw.MP4"));

        let ambiguous = reviewed(root, "Source/another/raw.MP4", "another recording")?;
        assert!(
            review_caches(root, &[input.clone(), scan, ambiguous], &members, &|| false)?.is_empty()
        );
        let unfinished = reviewed(root, scan_path, &ocr[..ocr.len() - 3])?;
        assert!(metadata(root, &unfinished, true)?.is_null());
        let misplaced = reviewed(
            root,
            ".pipeline/Video/series/content/2026-13-demo/privacy/work/recording/screen-text-raw.json",
            ocr,
        )?;
        assert!(review_caches(root, &[input, misplaced], &members, &|| false)?.is_empty());
        Ok(())
    }

    #[test]
    fn timeline_bindings_are_recursive_and_unreadable_revisions_hold_paths() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        assert_eq!(timeline_inputs(root)?, Some(HashSet::new()));
        let cut = root.join(".storybench-video/timelines/cut-v1");
        fs::create_dir_all(&cut)?;
        fs::write(
            cut.join("1.json"),
            r#"{"sources":[{"input":{"path":"Source/raw.mp4","fingerprint":"f"}},{"path":"other"}]}"#,
        )?;
        assert_eq!(
            timeline_inputs(root)?,
            Some(HashSet::from(["Source/raw.mp4".into()]))
        );
        fs::write(cut.join("2.json"), "{bad")?;
        assert!(timeline_inputs(root)?.is_none());
        Ok(())
    }
}
