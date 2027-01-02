use std::{
    fs::{self, File, FileTimes},
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};

use serde_json::{Value, json};
use storybench_core::{Result, sha256, status};
use storybench_store::Store;
use tempfile::TempDir;

struct Project {
    _temp: TempDir,
    store: Store,
    owner: Value,
    video: Value,
}

impl Project {
    fn new(temp: TempDir) -> Result<Self> {
        let store = Store::new(temp.path())?;
        let owner = store.create(&json!({"name": "Field guide", "projectOnly": true}), "user")?;
        let video = store.create_output(
            id(&owner),
            &json!({"name": "Tour", "mode": "video"}),
            "user",
        )?;
        Ok(Self {
            _temp: temp,
            store,
            owner,
            video,
        })
    }

    fn folder(&self, member: &Value) -> PathBuf {
        self.store.root.join(member["folder"].as_str().unwrap())
    }

    fn storage(&self, action: &str, selected: Value) -> Result<Value> {
        self.store.project_storage(
            id(&self.owner),
            &json!({"action": action, "selected": selected}),
        )
    }

    fn preview(&self) -> Result<Vec<Value>> {
        Ok(items(&self.storage("review-cache", Value::Null)?, "items").to_vec())
    }

    fn retire_video(&self, retired: bool) -> Result<()> {
        let revision = self.store.get(id(&self.video))?["revision"].as_u64();
        self.store
            .retire_production(id(&self.video), retired, revision, &[])?;
        Ok(())
    }

    fn clear(&self, selection: &[&Value]) -> Result<Value> {
        self.storage(
            "clear-cache",
            json!(selection.iter().map(|item| id(item)).collect::<Vec<_>>()),
        )
    }

    fn release(&self, contents: &str) -> Result<(PathBuf, String)> {
        let path = put(
            &self.folder(&self.video),
            "Release/Video/final.mp4",
            contents,
        )?;
        let video = self.store.get(id(&self.video))?;
        let record = items(&video, "files")
            .iter()
            .find(|f| f["path"] == "Release/Video/final.mp4")
            .expect("recorded release");
        Ok((path, id(record).to_owned()))
    }
}

fn id(value: &Value) -> &str {
    value["id"].as_str().unwrap()
}

fn items<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().unwrap()
}

fn named<'a>(items: &'a [Value], label: &str) -> Vec<&'a Value> {
    items.iter().filter(|item| item["label"] == label).collect()
}

fn put(folder: &Path, relative: &str, content: impl AsRef<[u8]>) -> Result<PathBuf> {
    let path = folder.join(relative);
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(&path, content)?;
    Ok(path)
}

fn day(path: &Path, n: u64) -> Result<()> {
    let time = UNIX_EPOCH + Duration::from_secs(1_750_000_000 + n * 86_400);
    File::options()
        .write(true)
        .open(path)?
        .set_times(FileTimes::new().set_modified(time))?;
    Ok(())
}

fn conflict(result: Result<Value>, message: &str) {
    let err = result.unwrap_err();
    assert_eq!(status(&err), 409);
    assert_eq!(err.to_string(), message);
}

#[test]
fn inventory_includes_archived_and_retired_bytes_and_excludes_non_candidates() -> Result<()> {
    let project = Project::new(tempfile::tempdir()?)?;
    let owner = project.folder(&project.owner);
    let video = project.folder(&project.video);
    let unrelated = project
        .store
        .create(&json!({"name": "Unrelated"}), "user")?;
    put(
        &project.folder(&unrelated),
        "Source/outside.bin",
        "original",
    )?;
    put(&owner, "Source/one.bin", "original")?;
    let target = put(&video, "Assets/two.bin", "original")?;
    put(&owner, ".pipeline/masked", "differnt")?;
    put(&owner, ".pipeline/copy", "original")?;
    put(&owner, "Other/copy", "original")?;
    put(&owner, ".storybench-video/another-copy", "original")?;
    put(&owner, "Source/nested/.storybench.json", "{}")?;
    put(&owner, "Source/nested/copy", "original")?;
    put(&owner, "Source/library/.storybench/other", "original")?;
    fs::hard_link(&target, owner.join(".pipeline/hardlink"))?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(project.folder(&unrelated), owner.join(".pipeline/link"))?;
    let report = project.storage("measure", Value::Null)?;
    assert!(items(&report, "groups").is_empty());
    assert_eq!(items(&report, "folders").len(), 2);
    assert_eq!(report["totals"]["Video pipeline"], 24);
    assert_eq!(report["totals"]["Source"], 8);
    assert_eq!(report["skipped"], if cfg!(unix) { 3 } else { 2 });

    let scan = project.storage("scan", Value::Null)?;
    let [group] = items(&scan, "groups") else {
        panic!("expected one duplicate group");
    };
    let folder = project.owner["folder"].as_str().unwrap();
    assert_eq!(group["bytes"], 8);
    assert_eq!(
        group["paths"],
        json!([
            format!("{folder}/.pipeline/copy"),
            format!("{folder}/Source/one.bin")
        ])
    );
    assert_eq!(
        project
            .store
            .project_storage(id(&project.video), &json!({"action": "measure"}))
            .unwrap_err()
            .to_string(),
        "Choose an active project."
    );
    fs::remove_file(owner.join(".pipeline/hardlink"))?;
    project
        .store
        .update(id(&project.video), &json!({"archived": true}), "user", None)?;
    let archived = project.storage("scan", Value::Null)?;
    assert_eq!(items(&items(&archived, "groups")[0], "paths").len(), 3);
    project.retire_video(true)?;
    let retired = project.storage("scan", Value::Null)?;
    assert_eq!(retired["folders"][1]["retired"], true);
    assert!(retired["folders"][1]["bytes"].as_u64().unwrap() >= 8);
    assert_eq!(items(&items(&retired, "groups")[0], "paths").len(), 2);
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn btrfs_shares_multiple_ranges_and_keeps_paths_ids_and_edits_independent() -> Result<()> {
    use std::os::unix::fs::MetadataExt;

    let project = Project::new(tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR"))?)?;
    if project.storage("measure", Value::Null)?["supported"] != true {
        eprintln!(
            "Skipping range sharing because the Cargo test directory is on a different filesystem type."
        );
        return Ok(());
    }
    let bytes: Vec<_> = (0..17 * 1024 * 1024 + 555)
        .map(|i| (i % 251) as u8)
        .collect();
    let source = put(&project.folder(&project.owner), "Source/one.bin", &bytes)?;
    let target = put(&project.folder(&project.video), "Assets/two.bin", &bytes)?;
    let before = project.store.get(id(&project.video))?;
    let inode = fs::metadata(&target)?.ino();
    let duplicates = || -> Result<Value> {
        let scan = project.storage("scan", Value::Null)?;
        let [group] = items(&scan, "groups") else {
            panic!("expected one duplicate group");
        };
        Ok(json!([id(group)]))
    };
    let selection = duplicates()?;
    conflict(
        project.storage("deduplicate", json!([selection[0], selection[0]])),
        "The selection changed. Scan again.",
    );
    project.storage("measure", Value::Null)?;
    assert_eq!(
        project.storage("deduplicate", selection.clone())?,
        json!({"processed":1,"skipped":0})
    );
    assert_eq!(fs::metadata(&target)?.ino(), inode);
    assert_eq!(fs::metadata(&target)?.nlink(), 1);
    let after = project.store.get(id(&project.video))?;
    assert_eq!(after["revision"], before["revision"]);
    assert_eq!(after["files"][0]["id"], before["files"][0]["id"]);
    assert_eq!(fs::read(&target)?, bytes);
    conflict(
        project.storage("deduplicate", selection),
        "Scan for duplicates first.",
    );
    let stale = duplicates()?;
    fs::write(&target, "changed independently")?;
    assert_eq!(
        project.storage("deduplicate", stale)?,
        json!({"processed":0,"skipped":1})
    );
    assert_eq!(fs::read(&source)?, bytes);
    assert_eq!(fs::read_to_string(&target)?, "changed independently");

    fs::write(&target, &bytes)?;
    let redirected = duplicates()?;
    let dir = target.parent().unwrap();
    let moved = dir.with_file_name("Moved");
    fs::rename(dir, &moved)?;
    std::os::unix::fs::symlink(&moved, dir)?;
    assert_eq!(
        project.storage("deduplicate", redirected)?,
        json!({"processed":0,"skipped":1})
    );
    assert_eq!(fs::read(&target)?, bytes);
    Ok(())
}

fn segment(project: &Project, key: char, contents: &str) -> Result<(PathBuf, PathBuf)> {
    let prefix = format!(
        ".storybench-video/render-parts/{}",
        key.to_string().repeat(64)
    );
    let video = project.folder(&project.video);
    let file = put(&video, &format!("{prefix}.mov"), contents)?;
    let seal = json!({"size": contents.len(), "sha256": sha256("part")});
    let seal = put(&video, &format!("{prefix}.json"), seal.to_string())?;
    Ok((file, seal))
}

#[test]
fn sealed_segments_survive_cancellation_and_reject_retirement_and_stale_paths() -> Result<()> {
    let project = Project::new(tempfile::tempdir()?)?;
    let (good, seal) = segment(&project, 'a', "part")?;
    let (bad, bad_seal) = segment(&project, 'b', "edit")?;
    let preview = project.preview()?;
    let [item] = preview.as_slice() else {
        panic!("expected a sealed render part");
    };
    assert_eq!(item["label"], "Render segment");
    assert_eq!(items(item, "paths").len(), 2);
    assert!(item.get("input").is_none());
    assert!(item.get("keep").is_none());
    assert!(item.get("stamp").is_none());

    let cancelled = project.store.project_storage_with_cancel(
        id(&project.owner),
        &json!({"action": "review-cache"}),
        &|| true,
    );
    assert_eq!(status(&cancelled.unwrap_err()), 499);
    fs::write(&seal, "{}")?;
    conflict(
        project.clear(&[item]),
        "Pipeline files changed. Review cleanup again.",
    );
    conflict(project.clear(&[item]), "Review pipeline cleanup first.");
    assert!(good.exists());
    let (_, seal) = segment(&project, 'a', "part")?;
    let preview = project.preview()?;
    project.retire_video(true)?;
    conflict(
        project.clear(&[&preview[0]]),
        "Pipeline files changed. Review cleanup again.",
    );
    assert!(project.preview()?.is_empty());
    project.retire_video(false)?;

    let preview = project.preview()?;
    conflict(
        project.clear(&[&preview[0], &preview[0]]),
        "Pipeline files changed. Review cleanup again.",
    );
    let preview = project.preview()?;
    assert_eq!(
        project.clear(&[&preview[0]])?,
        json!({"removed": 1, "bytes": preview[0]["bytes"]})
    );
    assert!(!good.exists() && !seal.exists());
    assert!(bad.exists() && bad_seal.exists());
    Ok(())
}

#[cfg(unix)]
#[test]
fn cleanup_rejects_replaced_ancestors_and_nested_workspaces() -> Result<()> {
    let project = Project::new(tempfile::tempdir()?)?;
    let (part, seal) = segment(&project, 'c', "part")?;
    let dir = part.parent().unwrap();
    let preview = project.preview()?;
    let moved = dir.with_file_name("outside");
    fs::rename(dir, &moved)?;
    std::os::unix::fs::symlink(&moved, dir)?;
    conflict(
        project.clear(&[&preview[0]]),
        "Pipeline files changed. Review cleanup again.",
    );
    assert_eq!(fs::read_to_string(&part)?, "part");
    fs::remove_file(dir)?;
    fs::rename(moved, dir)?;
    let preview = project.preview()?;
    fs::create_dir(dir.join(".storybench"))?;
    conflict(
        project.clear(&[&preview[0]]),
        "Pipeline files changed. Review cleanup again.",
    );
    assert!(part.exists() && seal.exists());
    assert!(project.preview()?.is_empty());
    Ok(())
}

const CLEAN: &str = "masked audit\n\nRESULT    CLEAN: 0 stretches\n";
const CUT: &str = "the approved cut";

fn scan(video: &str, duration: u32) -> String {
    json!({
        "video": video, "fps": 3, "width": 1920, "height": 1080, "duration": duration,
        "ignore": [], "stats": {"sampled": 36}, "frames": [{"t": 0, "words": ["private"]}]
    })
    .to_string()
}

struct Episode {
    raw: PathBuf,
    master: PathBuf,
    seal: PathBuf,
    raw_scan: PathBuf,
    masked_scan: PathBuf,
    audit: PathBuf,
    render: PathBuf,
    work: Vec<PathBuf>,
    keep: Vec<PathBuf>,
}

fn episode(project: &Project, layout: &str) -> Result<Episode> {
    let folder = project.folder(&project.owner);
    let ep = folder
        .join(layout)
        .join("Video/series/content/2026-03-demo");
    let privacy = ep.join("privacy/work/rec");
    let raw = put(&folder, "Source/rec.mp4", "unredacted recording")?;
    let master = put(&privacy, "source-masked.mp4", "masked master")?;
    let seal = put(
        &privacy,
        "source-masked.mp4.json",
        json!({
            "tool": "mask.py", "version": 2, "source": "rec.mp4", "bytes": 20,
            "duration": 12, "audioTracks": 3, "masked": "source-masked.mp4", "maskedBytes": 13
        })
        .to_string(),
    )?;
    let raw_scan = put(&privacy, "screen-text-rec.json", scan("rec.mp4", 12))?;
    let masked_scan = put(
        &privacy,
        "masked/screen-text-source-masked.json",
        scan("source-masked.mp4", 12),
    )?;
    let audit = put(&privacy, "masked/audit-source-masked.txt", CLEAN)?;
    let render = put(&ep, "rough-cut-v1.mp4", CUT)?;
    let work = vec![
        put(&ep, "work/cut.mp4", "cut")?,
        put(&ep, "cut/work/audio.WAV", "audio")?,
        put(&ep, "work/joins/seg-001.mkv", "seg")?,
    ];
    let keep = vec![
        put(&ep, "work/transcript.json", "{}")?,
        put(&ep, "work/joins/source-masked.mp4", "older master")?,
        put(&ep, "cut/work/masked/private.wav", "private audio")?,
        put(&ep, "edit/paper-edit.json", "[]")?,
        put(
            &privacy,
            "audit-rec.txt",
            "audit of raw recording\nRESULT    FOUND: 2 stretches",
        )?,
    ];
    day(&raw, 1)?;
    for path in [&master, &seal] {
        day(path, 2)?;
    }
    for path in [&raw_scan, &masked_scan, &audit] {
        day(path, 3)?;
    }
    for path in [&render].into_iter().chain(&work).chain(&keep) {
        day(path, 4)?;
    }
    Ok(Episode {
        raw,
        master,
        seal,
        raw_scan,
        masked_scan,
        audit,
        render,
        work,
        keep,
    })
}

#[test]
fn cache_cleanup_counts_overlaps_and_preserves_approval_and_mask_evidence() -> Result<()> {
    let project = Project::new(tempfile::tempdir()?)?;
    let episode = episode(&project, ".pipeline")?;
    let preview = project.preview()?;
    assert_eq!(preview.len(), 2);
    assert_eq!(named(&preview, "Screen text scan").len(), 2);
    let (release, _) = project.release(CUT)?;
    let late = put(
        episode.render.parent().unwrap(),
        "work/next-cut.mp4",
        "new work",
    )?;
    File::options().write(true).open(&late)?.set_times(
        FileTimes::new().set_modified(std::time::SystemTime::now() + Duration::from_secs(60)),
    )?;
    let raw_scan = |preview: &[Value]| {
        preview
            .iter()
            .position(|item| {
                item["label"] == "Screen text scan"
                    && item["input"].as_str().unwrap().ends_with("/Source/rec.mp4")
            })
            .unwrap()
    };
    let stale = project.preview()?;
    let stale_work = named(&stale, "Episode work files")[0];
    let first_work = &episode.work[0];
    let old = fs::read(first_work)?;
    fs::write(first_work, "changed work")?;
    conflict(
        project.clear(&[&stale[raw_scan(&stale)], stale_work]),
        "Pipeline files changed. Review cleanup again.",
    );
    assert!(episode.raw_scan.exists());
    assert!(episode.work.iter().all(|file| file.exists()));
    fs::write(first_work, old)?;
    day(first_work, 4)?;

    let preview = project.preview()?;
    let original = named(&preview, "Original recording")[0];
    assert_eq!(original["keep"], "Keep masked master");
    assert!(
        original["note"]
            .as_str()
            .unwrap()
            .starts_with("Approved cut · ")
    );
    assert_eq!(items(original, "paths").len(), 2);
    let work = named(&preview, "Episode work files")[0];
    assert_eq!(work["keep"], "Approved release");
    assert_eq!(items(work, "paths").len(), 3);

    let raw_scan = &preview[raw_scan(&preview)];
    let expected_bytes = original["bytes"].as_u64().unwrap() + work["bytes"].as_u64().unwrap();
    assert_eq!(
        project.clear(&[raw_scan, work, original])?,
        json!({"removed":3,"bytes":expected_bytes})
    );
    for file in [&episode.raw, &episode.raw_scan]
        .into_iter()
        .chain(&episode.work)
    {
        assert!(!file.exists(), "{}", file.display());
    }
    for file in [
        &episode.master,
        &episode.seal,
        &episode.masked_scan,
        &episode.audit,
        &episode.render,
        &release,
        &late,
    ]
    .into_iter()
    .chain(&episode.keep)
    {
        assert!(file.exists(), "{}", file.display());
    }
    Ok(())
}

#[test]
fn later_release_and_current_evidence_and_protection_control_originals() -> Result<()> {
    let project = Project::new(tempfile::tempdir()?)?;
    let episode = episode(&project, "Pipeline")?;
    fs::remove_file(&episode.render)?;
    assert!(named(&project.preview()?, "Original recording").is_empty());
    let (_, release_id) = project.release("another episode")?;
    let preview = project.preview()?;
    assert!(named(&preview, "Episode work files").is_empty());
    assert!(
        named(&preview, "Original recording")[0]["note"]
            .as_str()
            .unwrap()
            .starts_with("Released after masking · ")
    );

    for (path, changed, date) in [
        (&episode.master, "edited masked master".into(), 2),
        (&episode.audit, "RESULT    FOUND: 1 stretch".into(), 3),
        (&episode.masked_scan, scan("source-masked.mp4", 30), 3),
        (&episode.seal, "{}".into(), 2),
    ] {
        let preview = project.preview()?;
        let old = fs::read(path)?;
        fs::write(path, changed)?;
        day(path, date + 5)?;
        conflict(
            project.clear(&[named(&preview, "Original recording")[0]]),
            "Pipeline files changed. Review cleanup again.",
        );
        assert!(episode.raw.exists());
        assert!(named(&project.preview()?, "Original recording").is_empty());
        fs::write(path, old)?;
        day(path, date)?;
    }

    let preview = project.preview()?;
    let owner = project.store.get(id(&project.owner))?;
    let source = items(&owner, "files")
        .iter()
        .find(|f| f["path"] == "Source/rec.mp4")
        .unwrap();
    project
        .store
        .pin(id(&project.owner), id(source), true, "user")?;
    conflict(
        project.clear(&[named(&preview, "Original recording")[0]]),
        "Pipeline files changed. Review cleanup again.",
    );
    assert!(named(&project.preview()?, "Original recording").is_empty());
    project
        .store
        .pin(id(&project.owner), id(source), false, "user")?;

    let preview = project.preview()?;
    let timeline = put(
        &project.folder(&project.owner),
        ".storybench-video/timelines/cut-v1/1.json",
        json!([{"primary": {"path":"Source/rec.mp4", "fingerprint":"x"}}]).to_string(),
    )?;
    conflict(
        project.clear(&[named(&preview, "Original recording")[0]]),
        "Pipeline files changed. Review cleanup again.",
    );
    assert!(named(&project.preview()?, "Original recording").is_empty());
    fs::write(&timeline, "{broken")?;
    assert!(named(&project.preview()?, "Original recording").is_empty());
    fs::remove_file(timeline)?;

    let preview = project.preview()?;
    project.store.deliverable(
        id(&project.video),
        &release_id,
        &json!({"retired":true}),
        "user",
        None,
    )?;
    conflict(
        project.clear(&[named(&preview, "Original recording")[0]]),
        "Pipeline files changed. Review cleanup again.",
    );
    assert!(named(&project.preview()?, "Original recording").is_empty());
    assert!(episode.raw.exists());
    Ok(())
}
