use std::{fs, io::Write, path::PathBuf, thread};

use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value, json};
use storybench_store::Store;
use tempfile::TempDir;

struct Library {
    _temp: TempDir,
    store: Store,
}

impl Library {
    fn new() -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix("storybench-library-")
            .tempdir()?;
        let store = Store::new(temp.path())?;
        Ok(Self { _temp: temp, store })
    }

    fn create(&self, name: &str) -> Result<Value> {
        self.store.create(&json!({"name": name}), "user")
    }

    fn folder(&self, project: &Value) -> PathBuf {
        self.store.root.join(text(project, "folder"))
    }

    fn index(&self) -> PathBuf {
        self.store.root.join(".storybench/index.sqlite")
    }

    fn add(&self, project: &Value, kind: &str, name: &str) -> Result<Value> {
        self.store.add_file(
            text(project, "id"),
            &json!({"name": name, "kind": kind, "mode": project["mode"]}),
            name.as_bytes(),
            "user",
        )
    }

    fn search(&self, query: &str) -> Result<Value> {
        self.store.search(query, "", "")
    }
}

fn text<'a>(object: &'a Value, key: &str) -> &'a str {
    object[key].as_str().unwrap()
}

fn items(result: &Value) -> &[Value] {
    result["items"].as_array().unwrap()
}

fn row<'a>(catalog: &'a Value, project: &Value) -> &'a Value {
    catalog["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == project["id"])
        .unwrap()
}

#[test]
fn catalog_loads_selected_production_and_reciprocal_parent() -> Result<()> {
    let library = Library::new()?;
    let store = &library.store;
    let parent = store.create(&json!({"name": "Field guide", "projectOnly": true}), "user")?;
    let child = store.create_output(
        text(&parent, "id"),
        &json!({"name": "Film", "mode": "video"}),
        "user",
    )?;
    let other = library.create("Studio")?;
    let clip = library.add(&child, "draft", "River.mp4")?;
    let parent_asset = library.add(&parent, "asset", "Map.jpg")?;
    library.add(&other, "asset", "Other.txt")?;
    store.update(
        text(&child, "id"),
        &json!({"notes": [{"fileId": clip["id"], "text": "Shorten the intro"}]}),
        "user",
        None,
    )?;
    let compact = store.catalog("")?;
    assert_eq!(compact["warnings"], json!([]));
    let child_row = row(&compact, &child);
    assert_eq!(child_row["files"], json!([]));
    assert!(child_row.get("notes").is_none());
    assert_eq!(child_row["stats"]["files"], 1);
    assert_eq!(child_row["stats"]["active"], 1);
    assert_eq!(child_row["stats"]["open"], 1);
    assert_eq!(child_row["stats"]["cover"]["id"], clip["id"]);
    assert_eq!(child_row["production"]["id"], parent["id"]);
    let selected = store.catalog(text(&child, "id"))?;
    let full = store.get(text(&child, "id"))?;
    assert_eq!(row(&selected, &other)["files"], json!([]));
    assert_eq!(row(&selected, &child)["files"], full["files"]);
    assert_eq!(row(&selected, &child)["notes"], full["notes"]);
    assert_eq!(row(&selected, &child)["stats"], child_row["stats"]);
    assert_eq!(
        row(&selected, &parent)["stats"],
        row(&compact, &parent)["stats"]
    );
    assert_eq!(
        row(&selected, &parent)["files"][0]["id"],
        parent_asset["id"]
    );
    assert!(row(&selected, &child)["files"][0].get("stamp").is_none());
    let full_library = store.list()?;
    assert!(
        full_library["projects"]
            .as_array()
            .unwrap()
            .iter()
            .all(|project| project["files"]
                .as_array()
                .is_some_and(|files| !files.is_empty()))
    );
    Ok(())
}

#[test]
fn search_tracks_external_edits_and_independent_store_writes() -> Result<()> {
    let library = Library::new()?;
    let project = library.create("Travel")?;
    let original = library.add(&project, "asset", "Original.md")?;
    let unrelated = library.create("Unrelated")?;
    let before = library.store.catalog("")?;
    assert_eq!(library.search("original")?["total"], 1);
    let path = library.folder(&project).join(text(&original, "path"));
    let mtime = fs::metadata(&path)?.modified()?;
    let mut overwrite = fs::OpenOptions::new().write(true).open(&path)?;
    overwrite.write_all(b"Same-length")?;
    overwrite.set_times(fs::FileTimes::new().set_modified(mtime))?;
    drop(overwrite);
    let edited = library.store.catalog("")?;
    assert!(
        row(&edited, &project)["revision"].as_u64() > row(&before, &project)["revision"].as_u64()
    );
    assert_eq!(
        row(&edited, &project)["stats"]["bytes"],
        row(&before, &project)["stats"]["bytes"]
    );
    let tempfile = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    fs::write(tempfile.path(), "atomic replacement")?;
    tempfile.persist(&path).map_err(|persist| persist.error)?;
    let replaced = library.store.catalog("")?;
    assert_eq!(
        row(&replaced, &project)["stats"]["bytes"],
        "atomic replacement".len()
    );
    fs::write(&path, "edited outside Storybench")?;
    let edited = library.store.catalog("")?;
    assert!(
        row(&edited, &project)["revision"].as_u64() > row(&before, &project)["revision"].as_u64()
    );
    assert_eq!(row(&edited, &unrelated)["revision"], unrelated["revision"]);
    assert_eq!(
        row(&edited, &project)["stats"]["bytes"],
        "edited outside Storybench".len()
    );
    fs::rename(&path, path.with_file_name("Renamed.md"))?;
    assert_eq!(library.search("Original")?["total"], 0);
    let renamed = library.search("Renamed")?;
    assert_eq!(
        renamed["total"],
        1,
        "{}",
        library.store.catalog(text(&project, "id"))?
    );

    let project_id = text(&project, "id").to_owned();
    let mut writers = Vec::new();
    for i in 0..3 {
        let root = library.store.root.clone();
        let id = project_id.clone();
        writers.push(thread::spawn(move || {
            Store::new(root)?.add_file(
                &id,
                &json!({"name": format!("Parallel-{i}.txt"), "kind": "asset", "mode": "video"}),
                b"bytes".as_slice(),
                "user",
            )
        }));
    }
    let mut ids = writers
        .into_iter()
        .map(|writer| {
            writer
                .join()
                .unwrap()
                .map(|file| text(&file, "id").to_owned())
        })
        .collect::<Result<Vec<_>>>()?;
    let matches = library.search("parallel")?;
    let mut found: Vec<_> = items(&matches)
        .iter()
        .map(|file| text(file, "id").to_owned())
        .collect();
    ids.sort();
    found.sort();
    assert_eq!(found, ids);
    assert_eq!(
        row(&library.store.catalog("")?, &project)["stats"]["files"],
        4
    );
    Ok(())
}

#[test]
fn invalid_and_missing_manifests_do_not_serve_warm_results() -> Result<()> {
    let library = Library::new()?;
    let valid = library.create("Valid")?;
    let invalid = library.create("Invalid")?;
    let missing = library.create("Missing")?;
    let valid_file = library.add(&valid, "asset", "Proof.txt")?;
    for project in [&invalid, &missing] {
        library.add(project, "asset", "Proof.txt")?;
    }
    assert_eq!(library.search("Proof")?["total"], 3);
    fs::write(library.folder(&invalid).join(".storybench.json"), "{")?;
    fs::remove_file(library.folder(&missing).join(".storybench.json"))?;
    let state = library.store.catalog("")?;
    assert_eq!(state["projects"].as_array().unwrap().len(), 1);
    assert!(
        state["warnings"]
            .to_string()
            .contains(text(&invalid, "folder"))
    );
    let found = library.search("Proof")?;
    assert_eq!(found["total"], 1);
    assert_eq!(items(&found)[0]["id"], valid_file["id"]);
    Ok(())
}

#[test]
fn duplicate_valid_manifest_ids_fail_instead_of_using_either_cache_row() -> Result<()> {
    let library = Library::new()?;
    let project = library.create("Original")?;
    library.add(&project, "asset", "Evidence.txt")?;
    assert_eq!(library.search("evidence")?["total"], 1);
    let copy = library.store.root.join("Z Copy");
    fs::create_dir(&copy)?;
    fs::create_dir(copy.join("Assets"))?;
    fs::copy(
        library.folder(&project).join(".storybench.json"),
        copy.join(".storybench.json"),
    )?;
    fs::copy(
        library.folder(&project).join("Assets/Evidence.txt"),
        copy.join("Assets/Evidence.txt"),
    )?;
    let error = library.store.catalog("").unwrap_err();
    assert!(
        error
            .to_string()
            .starts_with("Duplicate project ID in Z Copy.")
    );
    assert!(library.search("evidence").is_err());
    Ok(())
}

#[test]
fn index_rebuilds_after_reopen_removal_stale_rows_and_invalid_bytes() -> Result<()> {
    let library = Library::new()?;
    let project = library.create("Atlas")?;
    let asset = library.add(&project, "asset", "Soundtrack.wav")?;
    let manifest = library.folder(&project).join(".storybench.json");
    let original = fs::read(&manifest)?;
    let verify = || -> Result<()> {
        let store = Store::new(&library.store.root)?;
        let state = store.catalog("")?;
        assert_eq!(row(&state, &project)["stats"]["files"], 1);
        assert_eq!(state["warnings"], json!([]));
        let result = store.search("soundtrack", "", "")?;
        assert_eq!(items(&result)[0]["id"], asset["id"]);
        assert_eq!(items(&result)[0]["name"], "Soundtrack.wav");
        assert_eq!(fs::read(&manifest)?, original);
        assert!(fs::read(library.index())?.starts_with(b"SQLite format 3"));
        store.close();
        Ok(())
    };
    verify()?;
    fs::remove_file(library.index())?;
    verify()?;
    Connection::open(library.index())?.execute(
        "UPDATE files SET data=? WHERE id=?",
        [
            json!({"id": asset["id"], "name": "Stale.wav"})
                .to_string()
                .as_str(),
            text(&asset, "id"),
        ],
    )?;
    verify()?;
    fs::write(library.index(), "not a database")?;
    verify()?;
    assert!(
        fs::read_dir(library.store.root.join(".storybench"))?
            .flatten()
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("index.sqlite.damaged-")
            })
    );
    Ok(())
}

#[test]
fn cache_failure_uses_the_same_categories_and_caps_after_filtering() -> Result<()> {
    for indexed in [true, false] {
        let library = Library::new()?;
        let store = &library.store;
        let parent = store.create(&json!({"name": "Field guide", "projectOnly": true}), "user")?;
        let child = |name, mode| {
            store.create_output(
                text(&parent, "id"),
                &json!({"name": name, "mode": mode}),
                "user",
            )
        };
        let short = child("Brief", "video")?;
        let id = text(&short, "id");
        let draft = library.add(&short, "draft", "River.mp4")?;
        let img = library.add(&short, "asset", "River.png")?;
        let release = store.release(
            id,
            text(&draft, "id"),
            &json!({"title": "The current"}),
            "user",
            None,
        )?;
        store.deliverable(
            id,
            text(&draft, "id"),
            &json!({"retired": false}),
            "user",
            None,
        )?;
        library.add(&parent, "asset", "River.txt")?;
        let deck = child("Talk", "slides")?;
        let pdf = library.add(&deck, "draft", "River.pdf")?;
        let archive = child("Archive", "video")?;
        library.add(&archive, "asset", "River.md")?;
        store.update(
            text(&archive, "id"),
            &json!({"archived": true}),
            "user",
            None,
        )?;
        let other = child("Long", "video")?;
        for i in 0..35 {
            fs::write(
                library.folder(&other).join(format!("Assets/River-{i}.log")),
                "other",
            )?;
        }
        if !indexed {
            fs::create_dir(library.index())?;
        }
        let home = store.catalog("")?;
        assert_eq!(
            home["warnings"]
                .to_string()
                .contains("Library index unavailable"),
            !indexed
        );
        assert_eq!(
            row(&store.catalog(id)?, &short)["files"]
                .as_array()
                .unwrap()
                .len(),
            5
        );
        let find = |q: &str, scope: &str, status: &str| store.search(q, scope, status);
        let page = find(" RIVER ", "", "")?;
        assert_eq!(page["total"], 41);
        assert_eq!(items(&page).len(), 30);
        assert_eq!(find("River", "videos", "")?["total"], 38);
        assert_eq!(find("River", "shorts", "")?["total"], 0);
        assert_eq!(items(&find("River", "decks", "")?)[0]["id"], pdf["id"]);
        store.deliverable(
            id,
            text(&release, "id"),
            &json!({"format": "short"}),
            "user",
            None,
        )?;
        let result = find("iv", "shorts", "published")?;
        assert_eq!(result["total"], 3);
        for file in [&draft, &release, &img] {
            assert!(items(&result).iter().any(|item| item["id"] == file["id"]));
        }
        assert_eq!(find("River", "shorts", "review")?["total"], 0);
        assert_eq!(find("River", "videos", "")?["total"], 35);
        store.deliverable(
            id,
            text(&release, "id"),
            &json!({"consumed": true}),
            "user",
            None,
        )?;
        assert_eq!(find("River", "shorts", "published")?["total"], 0);
        assert_eq!(find("River", "shorts", "published,consumed")?["total"], 3);
        let sidecars = find("titles.txt", "shorts", "consumed")?;
        assert_eq!(items(&sidecars)[0]["targetId"], release["id"]);
        assert_eq!(items(&sidecars)[0]["view"], "release");
        assert!(items(&sidecars)[0].get("category").is_none());
        assert_eq!(find("River", "shorts", "retired")?["total"], 0);
        assert!(find("River", "videos", "published,").is_err());
        assert!(find("River", "unknown", "").is_err());
        assert!(find("River\0", "", "").is_err());
        assert!(find(&"🦦".repeat(257), "", "").is_err());
        assert_eq!(find("\u{feff} ", "", "")?["total"], 0);
        let parent_id = text(&parent, "id");
        let revision = store.get(parent_id)?["revision"].as_u64();
        store.retire_project(parent_id, true, revision, &[])?;
        assert_eq!(find("River", "productions", "")?["total"], 0);
        assert_eq!(find("River", "", "")?["total"], 0);
    }
    Ok(())
}

#[test]
fn catalog_refreshes_inherited_proposals_and_only_expands_global_specimens() -> Result<()> {
    let library = Library::new()?;
    let store = &library.store;
    let project = library.create("Pitch")?;
    let id = text(&project, "id");
    let draft = library.add(&project, "draft", "Preview.mp4")?;
    library.add(&project, "asset", "Unrelated.png")?;
    let analyzed = |scope| -> Result<Value> {
        let added = store.reference(
            scope,
            "add",
            &json!({
                "title": "Brand guide", "role": "requirement",
                "instructions": "Only the palette", "url": "https://example.invalid/brand"
            }),
            "user",
        )?;
        let ready = store.reference(scope, "prepare", &added, "user")?;
        let mut input = ready;
        input["findings"] = json!("Blue accents.");
        store.reference(scope, "analyze", &input, "agent")
    };
    let proposal = |source: Value| {
        json!({
            "style": {"visuals": "Deep blue"},
            "summary": "Match reference",
            "sources": [{"id": source["id"], "version": source["version"]}],
            "specimens": [{"projectId": id, "fileId": draft["id"]}]
        })
    };
    let local = store.propose(Some(id), &proposal(analyzed(Some(id))?), "agent")?;
    assert_eq!(local["stale"], false);
    for _ in 0..2 {
        let catalog = store.catalog("")?;
        let projected = row(&catalog, &project);
        assert_eq!(projected["proposal"], json!({"stale": false}));
        assert_eq!(projected["files"], json!([]));
    }
    store.configure(&json!({"style": {"voice": "Different"}}), "user", None)?;
    assert_eq!(
        row(&store.catalog("")?, &project)["proposal"],
        json!({"stale": true})
    );
    let global = store.propose(None, &proposal(analyzed(None)?), "agent")?;
    assert_eq!(global["stale"], false);
    let catalog = store.catalog("")?;
    let projected = row(&catalog, &project);
    assert_eq!(projected["files"].as_array().unwrap().len(), 1);
    assert_eq!(projected["files"][0]["id"], draft["id"]);
    assert!(projected["files"][0].get("stamp").is_none());
    assert_eq!(projected["stats"]["files"], 2);
    Ok(())
}

#[test]
fn search_links_deck_members_and_actionable_notes_to_review() -> Result<()> {
    let library = Library::new()?;
    let store = &library.store;
    let project = store.create(&json!({"name": "Talk", "mode": "slides"}), "user")?;
    let id = text(&project, "id");
    let deck_folder = library.folder(&project).join("Drafts/Slides/Talk");
    fs::create_dir_all(deck_folder.join("assets"))?;
    fs::write(deck_folder.join("index.html"), "<title>Talk</title>")?;
    fs::write(deck_folder.join("assets/river.png"), "placeholder")?;
    let loaded = store.get(id)?;
    let html = loaded["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["name"] == "index.html")
        .unwrap();
    let note_text = "Move the compass left";
    store.update(
        id,
        &json!({"notes": [{"fileId": html["id"], "text": note_text}]}),
        "user",
        None,
    )?;
    let result = store.search("river.png", "decks", "review")?;
    assert_eq!(result["total"], 1);
    let member = &items(&result)[0];
    assert_ne!(member["id"], member["targetId"]);
    assert_eq!(member["targetId"], html["id"]);
    assert_eq!(member["view"], "review");
    assert_eq!(member["projectId"], project["id"]);

    let result = library.search("compass")?;
    assert_eq!(result["total"], 1);
    assert_eq!(items(&result)[0]["id"], html["id"]);
    assert_eq!(items(&result)[0]["open"], 1);
    let updated = store.get(id)?;
    let note = &updated["notes"][0];
    store.address(id, text(note, "id"), true, "user", None)?;
    assert_eq!(library.search("compass")?["total"], 0);
    let current = store.catalog(id)?;
    assert_eq!(row(&current, &project)["stats"]["open"], 1);
    assert_eq!(
        row(&current, &project)["stats"]["feedback"]["openFeedback"],
        0
    );
    Ok(())
}
