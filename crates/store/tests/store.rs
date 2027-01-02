use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::{self, Read},
    process::Command,
    thread,
};
use storybench_core::{Result, read_json, status, write_json};
use storybench_store::{Store, effective_style, project_guidance, shared_scope};
use tempfile::{Builder, TempDir};

fn open() -> Result<(TempDir, Store)> {
    let dir = Builder::new().prefix("storybench-store-").tempdir()?;
    let store = Store::new(dir.path().join("Library"))?;
    Ok((dir, store))
}
fn id(p: &Value) -> &str {
    p["id"].as_str().unwrap()
}
fn add(store: &Store, p: &Value, kind: &str, name: &str) -> Result<Value> {
    store.add_file(
        id(p),
        &json!({"kind":kind,"name":name}),
        name.as_bytes(),
        "user",
    )
}

#[test]
fn independent_processes_serialize_history_and_preserve_every_edit() -> Result<()> {
    const ROOT: &str = "STORYBENCH_TEST_PROCESS_LIBRARY";
    if let Some(root) = std::env::var_os(ROOT) {
        let writer = Store::new(root)?;
        let project_id = std::env::var("STORYBENCH_TEST_PROCESS_ID")?;
        for i in 0..10 {
            writer.update(&project_id, &json!({"brief":i.to_string()}), "agent", None)?;
        }
        return Ok(());
    }
    let (_dir, store) = open()?;
    let p = store.create(&json!({"name":"Film"}), "user")?;
    let mut children = Vec::new();
    for _ in 0..3 {
        children.push(
            Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    "independent_processes_serialize_history_and_preserve_every_edit",
                ])
                .env(ROOT, &store.root)
                .env("STORYBENCH_TEST_PROCESS_ID", id(&p))
                .stdout(std::process::Stdio::piped())
                .spawn()?,
        );
    }
    for child in children {
        let output = child.wait_with_output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
    }
    let history = store.history(id(&p), 0)?;
    assert_eq!(history.as_array().unwrap().len(), 31);
    for (i, event) in history.as_array().unwrap().iter().enumerate() {
        assert_eq!(event["revision"], i + 1);
        assert_eq!(event["actor"], if i == 0 { "user" } else { "agent" });
    }
    let err = store
        .update(id(&p), &json!({"brief":"out of date"}), "agent", Some(1))
        .unwrap_err();
    assert_eq!(status(&err), 409);
    Ok(())
}

struct Interrupted(bool);
impl Read for Interrupted {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.0 {
            return Err(io::Error::other("Source closed"));
        }
        self.0 = true;
        out[0] = 42;
        Ok(1)
    }
}
#[test]
fn upload_races_never_overwrite_or_leave_partials() -> Result<()> {
    let (_dir, store) = open()?;
    let p = store.create(&json!({"name":"CON"}), "user")?;
    assert_eq!(p["folder"], "_CON");
    let jobs = (0..4)
        .map(|i| {
            let p = p.clone();
            let store = store.clone();
            thread::spawn(move || {
                add(
                    &store,
                    &p,
                    "draft",
                    if i % 2 == 0 {
                        "Café.mp4"
                    } else {
                        "Cafe\u{301}.MP4"
                    },
                )
            })
        })
        .collect::<Vec<_>>();
    let mut paths = HashSet::new();
    for (i, job) in jobs.into_iter().enumerate() {
        let f = job.join().unwrap()?;
        assert!(paths.insert(f["path"].clone()));
        assert_eq!(
            fs::read_to_string(store.path(id(&p), id(&f))?)?,
            if i % 2 == 0 {
                "Café.mp4"
            } else {
                "Cafe\u{301}.MP4"
            }
        );
    }
    assert_eq!(store.get(id(&p))?["files"].as_array().unwrap().len(), 4);
    let work = store.project_folder(id(&p))?.join("Work");
    let err = store
        .add_file(
            id(&p),
            &json!({"kind":"work","name":"incomplete.wav"}),
            Interrupted(false),
            "user",
        )
        .unwrap_err();
    assert!(err.to_string().contains("Source closed"));
    assert_eq!(fs::read_dir(work)?.count(), 0);
    assert!(add(&store, &p, "work", "../outside").is_err());
    Ok(())
}

#[test]
fn legacy_folders_keep_ids_after_moves_and_external_edits_clear_choices() -> Result<()> {
    let (_dir, store) = open()?;
    let p = store.create(&json!({"name":"Line","template":"walkthrough"}), "user")?;
    assert_eq!(
        store.create(&json!({"name":"line"}), "user")?["folder"],
        "line (2)"
    );
    let folder = store.project_folder(id(&p))?;
    let location = folder.join(".storybench.json");
    let mut disk = read_json(&location)?;
    for key in ["options", "choice", "references", "proposal"] {
        disk.as_object_mut().unwrap().shift_remove(key);
    }
    disk["style"]["delegation"] = "obsolete".into();
    write_json(&location, &disk)?;
    let legacy = store.get(id(&p))?;
    assert_eq!(legacy["style"], json!({}));
    assert_eq!(legacy["options"], json!([]));
    let image = add(&store, &p, "asset", "Poster.svg")?;
    let link = "https://www.canva.com/design/ABC_xyz/Fi-4/edit";
    let option = json!({"fileId":id(&image),"title":"Chosen","source":"canva","editUrl":format!("{link}/?private#token")});
    let edited = store.update(
        id(&p),
        &json!({"choice":id(&image),"options":[option],"mode":"slides"}),
        "agent",
        None,
    )?;
    assert_eq!(edited["beats"], p["beats"]);
    assert_eq!(edited["options"][0]["editUrl"], link);
    assert!(!fs::read_to_string(&location)?.contains("private"));
    let file = store.path(id(&p), id(&image))?;
    fs::write(&file, "different")?;
    let changed = store.get(id(&p))?;
    assert!(changed["choice"].is_null());
    assert_eq!(changed["files"][0]["managed"], false);
    fs::remove_file(file)?;
    fs::rename(folder, store.root.join("Renamed"))?;
    let current = store.get(id(&p))?;
    assert_eq!(current["folder"], "Renamed");
    assert_eq!(current["options"], json!([]));
    assert_eq!(Store::new(&store.root)?.get(id(&p))?, current);
    Ok(())
}

#[test]
fn legacy_feedback_preserves_ecmascript_whitespace_on_write_and_reopen() -> Result<()> {
    let (_dir, store) = open()?;
    let p = store.create(&json!({"name":"\u{feff}Review\u{feff}"}), "user")?;
    assert_eq!(p["name"], "Review");
    let draft = add(&store, &p, "draft", "Clip.mov")?;
    let patch = json!({"notes":[
        {"fileId":id(&draft),"text":"\u{85}Cut\u{85}"},
        {"fileId":id(&draft),"text":"\u{feff}Keep\u{feff}"}
    ]});
    let edited = store.update(id(&p), &patch, "user", None)?;
    assert_eq!(edited["notes"][0]["text"], "\u{85}Cut\u{85}");
    assert_eq!(edited["notes"][1]["text"], "Keep");
    let reopened = Store::new(&store.root)?;
    assert_eq!(reopened.get(id(&p))?["notes"], edited["notes"]);
    assert_eq!(reopened.list()?["projects"][0]["id"], id(&p));
    Ok(())
}

#[test]
fn invalid_manifests_do_not_reach_cached_paths_or_cleanup() -> Result<()> {
    let (_dir, store) = open()?;
    let p = store.create(&json!({"name":"Test"}), "user")?;
    let file = add(&store, &p, "work", "scratch")?;
    let path = store.path(id(&p), id(&file))?;
    let manifest = store.project_folder(id(&p))?.join(".storybench.json");
    let original = read_json(&manifest)?;
    store.configure(
        &json!({"policy":{"workDays":0,"automatic":true}}),
        "user",
        None,
    )?;
    for pointer in [
        "/id",
        "/mode",
        "/template",
        "/files/0/id",
        "/files/0/mode",
        "/files/0/kind",
        "/files/0/path",
        "/history/0/actor",
    ] {
        let mut disk = original.clone();
        *disk.pointer_mut(pointer).unwrap() = json!("<invalid>");
        write_json(&manifest, &disk)?;
        let listed = store.list()?;
        assert_eq!(listed["projects"], json!([]), "{pointer}");
        assert_eq!(listed["warnings"].as_array().unwrap().len(), 1);
        assert!(store.path(id(&p), id(&file)).is_err());
        assert_eq!(store.cleanup(true, Some("automatic"))?["bytes"], 0);
        assert!(path.exists());
    }
    write_json(&manifest, &original)?;
    assert_eq!(store.cleanup(false, None)?["bytes"], 7);
    Ok(())
}

#[test]
fn project_briefs_use_text_conflicts_and_reciprocal_parent_links() -> Result<()> {
    let (_dir, store) = open()?;
    let child=store.create(&json!({"name":"Atlas","projectOnly":true,"brief":"Voice","initial":{"name":"Launch","mode":"video","template":"youtube"}}),"agent")?;
    let parent = child["productionId"].as_str().unwrap();
    let folder = store.project_folder(parent)?;
    let local = store.project_folder(id(&child))?;
    assert_eq!(
        shared_scope(&local, id(&child))?,
        (folder.clone(), parent.to_owned())
    );
    assert_eq!(store.get(parent)?["files"], json!([]));
    let changed = store.project_brief(
        parent,
        Some(&json!({"previous":"Voice","brief":"New voice"})),
        "user",
    )?;
    assert_eq!(changed, json!({"brief":"New voice"}));
    fs::write(folder.join("PROJECT.md"), "External edit")?;
    let stale = store
        .project_brief(
            parent,
            Some(&json!({"previous":"New voice","brief":"Stale"})),
            "user",
        )
        .unwrap_err();
    assert_eq!(status(&stale), 409);
    assert!(
        store
            .update(id(&child), &json!({"mode":"slides"}), "user", None)
            .is_err()
    );
    assert!(
        store
            .create_output(parent, &json!({"name":" launch ","mode":"video"}), "user")
            .is_err()
    );
    let deck = store.create_output(
        id(&child),
        &json!({"name":"Launch","mode":"slides"}),
        "user",
    )?;
    assert_eq!(deck["production"]["outputs"].as_array().unwrap().len(), 2);
    let p = store.get(id(&child))?;
    assert_eq!(
        project_guidance(&p, &local)["projectBrief"],
        "External edit"
    );
    fs::rename(&folder, store.root.join(".offline"))?;
    let p = store.get(id(&child))?;
    assert_eq!(p["disconnected"], true);
    assert_eq!(
        project_guidance(&p, &local)["projectStyleUnavailable"],
        true
    );
    assert_eq!(
        store.update(id(&child), &json!({"brief":"Local edits"}), "agent", None)?["brief"],
        "Local edits"
    );
    Ok(())
}

#[test]
fn companions_copy_only_links_and_html_dependencies_and_omit_video_specific_defaults() -> Result<()>
{
    let (_dir, store) = open()?;
    let p = store.create(&json!({"name":"Journey","projectOnly":true}), "user")?;
    let child = store.create_output(
        id(&p),
        &json!({"name":"Coast","mode":"video","template":"hype"}),
        "user",
    )?;
    let html = vec![
        ("Site/index.html".to_owned(), b"index".as_slice()),
        ("Site/css/site.css".to_owned(), b"css".as_slice()),
        ("Site/page/detail.htm".to_owned(), b"detail".as_slice()),
    ];
    let bad = vec![
        html[0].clone(),
        ("Site/INDEX.HTML".to_owned(), b"collision".as_slice()),
    ];
    assert!(store.add_html_folder(id(&p), bad).is_err());
    assert_eq!(
        store.add_html_folder(id(&p), html)?["folder"],
        "Assets/Site"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let site = store.project_folder(id(&p))?.join("Assets/Site");
        assert_eq!(site.metadata()?.permissions().mode() & 0o777, 0o700);
    }
    let shared = store.get(id(&p))?;
    let file = store.copy_asset(id(&child), id(&shared["files"][0]), Some(1), "user")?;
    add(&store, &child, "asset", "unused.txt")?;
    let source = add(&store, &child, "source", "clip.mov")?;
    let patch = json!({"style":{"voice":"Local","privacy":"Private"},"beats":[{"title":"Map","episode":2,"assets":[id(&file),id(&source)]}],
        "shortBeats":[{"title":"Teaser","assets":[id(&source)]}]});
    let production = store.update(id(&child), &patch, "user", None)?;
    let deck = store.create_output(
        id(&p),
        &json!({"name":"Coast","mode":"slides","sourceId":id(&child)}),
        "user",
    )?;
    assert_eq!(deck["files"].as_array().unwrap().len(), 4);
    assert_eq!(deck["style"], json!({"privacy":"Private"}));
    assert!(deck.get("shortBeats").is_none());
    assert!(deck["beats"][0].get("episode").is_none());
    assert_ne!(deck["beats"][0]["id"], production["beats"][0]["id"]);
    assert_ne!(deck["beats"][0]["assets"], production["beats"][0]["assets"]);
    assert!(
        effective_style(&json!({}), &deck)
            .get("deliverables")
            .is_none()
    );
    assert_eq!(
        effective_style(&json!({"privacy":"Otherwise"}), &deck)["privacy"]
            .as_str()
            .unwrap()
            .lines()
            .last(),
        Some("Private")
    );
    assert_eq!(store.get(id(&deck))?["files"], deck["files"]);
    Ok(())
}
