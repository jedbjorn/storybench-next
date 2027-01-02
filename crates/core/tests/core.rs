use std::{
    fs::{self, File},
    io::{Cursor, Read},
    path::Path,
};

use serde_json::json;
use storybench_core::{
    Result, archive, checked_path, deck_files, deck_source, directory, error, file_name,
    fingerprint_handle, fingerprint_path, folder_name, is_deck_path, link_count, locked, now,
    read_json, relative_path, resources, sha256, status, unique_names, uuid, verify_deck,
    write_json, write_text,
};

#[test]
fn utility_formats_and_server_statuses_match() {
    assert_eq!(
        sha256("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    let id = uuid::Uuid::parse_str(&uuid()).unwrap();
    assert_eq!(id.get_version_num(), 4);
    let date = now();
    assert!(date.ends_with('Z'));
    assert_eq!(date.len(), 24);
    assert!(chrono::DateTime::parse_from_rfc3339(&date).is_ok());
    assert_eq!(status(&error(409, "stale").context("save")), 409);
    assert_eq!(status(&anyhow::anyhow!("unknown")), 400);
    assert_eq!(
        status(
            &anyhow::Error::from(std::io::Error::from(std::io::ErrorKind::NotFound))
                .context("read")
        ),
        404
    );
}

#[test]
fn workspace_names_match_portability_and_collision_rules() -> Result<()> {
    for name in [
        "",
        "/Drafts",
        "../Drafts",
        "Drafts/",
        "Drafts//File",
        "Drafts/.private",
        "Drafts\\File",
        "Drafts/C:hi",
        "Drafts/a\0b",
        "Drafts/a\x1fb",
        "Drafts/a?b",
    ] {
        assert_eq!(status(&relative_path(name).unwrap_err()), 400, "{name:?}");
    }
    for name in [
        "Drafts/Aux.txt",
        "Drafts/LPT².mp4",
        "Drafts/title.",
        "Drafts/title ",
    ] {
        assert_eq!(relative_path(name).is_err(), cfg!(windows), "{name:?}");
    }
    for name in [
        "", " name", ".name", "CON.mp4", "COM¹", "PRN .txt", "bad.", "a/b",
    ] {
        assert!(file_name(name).is_err(), "{name:?}");
    }
    assert_eq!(file_name("Café.png")?, "Café.png");
    assert!(file_name(&"é".repeat(118)).is_err());
    assert_eq!(folder_name(" / ... "), "Untitled");
    assert_eq!(folder_name(" . AUX.txt "), "_AUX.txt");
    assert_eq!(
        folder_name(" ... Café / QA\u{85}\u{feff}notes ."),
        "Café QA\u{85} notes"
    );
    assert_eq!(folder_name(&"四".repeat(80)).len(), 189);
    assert_eq!(
        unique_names("CAFE\u{301}.png", &["Café.png", "Café (2).png"], ".png")
            .take(2)
            .collect::<Vec<_>>(),
        ["CAFE\u{301} (3).png", "CAFE\u{301} (4).png"]
    );
    Ok(())
}

#[test]
fn writes_are_ordered_and_leave_no_staging_files() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let metadata = temp.path().join("metadata.json");
    let value = json!({"revision": 2, "id": "test", "files": []});
    write_text(&metadata, "old content")?;
    write_json(&metadata, &value)?;
    assert_eq!(
        fs::read_to_string(&metadata)?,
        "{\n  \"revision\": 2,\n  \"id\": \"test\",\n  \"files\": []\n}\n"
    );
    assert_eq!(read_json(&metadata)?, value);
    let top = directory(temp.path(), "files")?;
    assert_eq!(directory(temp.path(), "files")?, top);
    assert_eq!(status(&read_json(&top).unwrap_err()), 400);
    assert_eq!(
        status(&read_json(&temp.path().join("missing")).unwrap_err()),
        404
    );
    assert_eq!(
        checked_path(temp.path(), "files/missing.txt")?,
        top.join("missing.txt")
    );
    assert!(write_text(&top, "this path is a directory").is_err());
    assert_eq!(fs::read_dir(temp.path())?.count(), 2);
    Ok(())
}

#[test]
fn lock_and_file_identity_follow_workspace_semantics() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mutex = temp.path().join(".lock");
    let test_error = locked(&mutex, || -> Result<()> {
        let other_handle = rusqlite::Connection::open(&mutex)?;
        other_handle.busy_timeout(std::time::Duration::ZERO)?;
        let other_error = other_handle.execute_batch("BEGIN IMMEDIATE").unwrap_err();
        assert_eq!(
            other_error.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseBusy)
        );
        Err(error(409, "fixture operation stopped"))
    })
    .unwrap_err();
    assert_eq!(status(&test_error), 409);
    assert_eq!(locked(&mutex, || Ok(17))?, 17);
    let alias = temp.path().join("lock-link");
    let first = fingerprint_path(&mutex)?;
    assert_eq!(first, fingerprint_handle(&File::open(&mutex)?)?);
    fs::hard_link(&mutex, &alias)?;
    assert_eq!(link_count(&mutex)?, 2);
    assert_ne!(fingerprint_path(&alias)?, first);
    assert_eq!(
        locked(&mutex, || Ok(())).unwrap_err().to_string(),
        "Invalid workspace lock"
    );
    fs::remove_file(alias)?;
    locked(&mutex, || Ok(()))?;
    Ok(())
}

#[cfg(unix)]
#[test]
fn paths_and_walk_handle_library_aliases_and_nested_links() -> Result<()> {
    use std::os::unix::fs::symlink;
    use storybench_core::{root_path, walk};

    let temp = tempfile::tempdir()?;
    let base = directory(temp.path(), "Library")?;
    let visible = directory(&base, "Assets")?;
    fs::write(visible.join("Café.txt"), "asset")?;
    fs::write(visible.join(".ignored"), "hidden")?;
    fs::write(visible.join("ignored:name"), "not portable")?;
    symlink(&visible, base.join("Link"))?;
    let alias = temp.path().join("Alias");
    symlink(&base, &alias)?;
    assert_eq!(
        checked_path(&alias, "Assets/Café.txt")?,
        alias.join("Assets/Café.txt")
    );
    assert_eq!(
        checked_path(&base, "Link/Café.txt")
            .unwrap_err()
            .to_string(),
        "Refusing symbolic link"
    );
    assert!(directory(&base, "Link").is_err());
    symlink(visible.join("Café.txt"), base.join("metadata.json"))?;
    assert_eq!(
        read_json(&base.join("metadata.json"))
            .unwrap_err()
            .to_string(),
        "Invalid metadata file"
    );
    assert_eq!(
        locked(&base.join("metadata.json"), || Ok(()))
            .unwrap_err()
            .to_string(),
        "Invalid workspace lock"
    );
    let mut observed = Vec::new();
    let files = walk(&base, |dir| observed.push(dir.to_owned()))?;
    assert_eq!(observed, [base.clone(), visible]);
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].relative, "Assets/Café.txt");
    assert_eq!(files[0].info.len(), 5);
    assert_eq!(
        root_path(Some(&base.join("unused/../Assets"))),
        base.join("Assets")
    );
    Ok(())
}

fn read_member(
    archive: &mut zip::ZipArchive<Cursor<Vec<u8>>>,
    index: usize,
) -> Result<(String, Vec<u8>)> {
    let mut member = archive.by_index(index)?;
    assert_eq!(member.compression(), zip::CompressionMethod::Stored);
    assert!(
        member
            .extra_data_fields()
            .any(|field| matches!(field, zip::ExtraField::ExtendedTimestamp(_)))
    );
    let name = member.name()?.into_owned();
    let mut bytes = Vec::new();
    member.read_to_end(&mut bytes)?;
    Ok((name, bytes))
}

#[test]
fn deck_archives_store_original_files_in_order() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let index = temp.path().join("index.html");
    let picture = temp.path().join("picture");
    let html = b"<!doctype html>\r\n<head></head>\r\n";
    let binary = vec![0, 255, 0, 128, 10];
    fs::write(&index, html)?;
    fs::write(&picture, &binary)?;
    let mut output = Cursor::new(Vec::new());
    archive(
        &mut output,
        &[
            (index.clone(), "index.html".into()),
            (picture, "figures/Møøse.png".into()),
        ],
    )?;
    let mut output = zip::ZipArchive::new(output)?;
    assert_eq!(output.len(), 2);
    assert_eq!(
        read_member(&mut output, 0)?,
        ("index.html".into(), html.to_vec())
    );
    assert_eq!(
        read_member(&mut output, 1)?,
        ("figures/Møøse.png".into(), binary)
    );
    for name in [
        "",
        "/index.html",
        "C:/index.html",
        "assets/../index.html",
        "assets/",
    ] {
        assert!(archive(Cursor::new(Vec::new()), &[(index.clone(), name.into())]).is_err());
    }
    Ok(())
}

fn install_engine(directory: &Path) -> Result<()> {
    let shipped = resources().join("plugins/storybench-slides/engine");
    for name in ["deck.js", "presenter.js"] {
        let bytes = fs::read_to_string(shipped.join(name))?;
        let crlf = bytes.replace("\r\n", "\n").replace('\n', "\r\n");
        fs::write(directory.join(name), crlf)?;
    }
    Ok(())
}

#[test]
fn review_verifies_registered_decks_and_pinned_crlf_engines() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let folder = "Drafts/Slides/demo/";
    let base = temp.path().join("Production").join(folder);
    fs::create_dir_all(&base)?;
    install_engine(&base)?;
    let project = json!({
        "folder": "Production",
        "files": [
            {"id": "other", "path": "Drafts/Slides/demo2/index.html"},
            {"id": "main", "path": format!("{folder}index.html"), "name": "Main"},
            {"id": "deck", "path": format!("{folder}deck.js")},
            {"id": "presenter", "path": format!("{folder}presenter.js")},
            {"id": "window", "path": format!("{folder}presenter.html")},
            {"id": "style", "path": format!("{folder}assets/deck.css")},
            {"id": "duplicate", "path": format!("{folder}assets/deck.css")}
        ]
    });
    let group = deck_files(&project, "main")?;
    assert_eq!(group["folder"], folder);
    assert_eq!(group["files"].as_array().unwrap().len(), 6);
    assert_eq!(group["files"][0]["name"], "Main");
    assert!(is_deck_path("Drafts/Slides/demo/index.html"));
    assert!(!is_deck_path("Drafts/Slides/demo/nested/index.html"));
    assert!(!is_deck_path("Drafts/Slides/demo/index.html\n"));
    assert_eq!(status(&deck_files(&project, "style").unwrap_err()), 404);

    let deck = verify_deck(temp.path(), &project, "main")?;
    assert_eq!(deck["relative"], "Production/Drafts/Slides/demo");
    assert_eq!(
        deck["allowed"],
        json!([
            "index.html",
            "deck.js",
            "presenter.js",
            "presenter.html",
            "assets/deck.css"
        ])
    );
    for script in ["deck.js", "presenter.js"] {
        let bytes = fs::read_to_string(base.join(script))?;
        assert_eq!(deck["scripts"][script], bytes.replace("\r\n", "\n"));
    }
    let mut unregistered = project.clone();
    unregistered["files"].as_array_mut().unwrap().remove(4);
    assert_eq!(
        status(&verify_deck(temp.path(), &unregistered, "main").unwrap_err()),
        400
    );

    let too_large = File::create(base.join("large.html"))?;
    too_large.set_len((16 << 20) + 1)?;
    assert_eq!(status(&deck_source(&base, "large.html").unwrap_err()), 400);
    fs::remove_file(base.join("deck.js"))?;
    assert_eq!(
        status(&verify_deck(temp.path(), &project, "main").unwrap_err()),
        404
    );
    fs::write(base.join("deck.js"), "modified")?;
    assert_eq!(
        status(&verify_deck(temp.path(), &project, "main").unwrap_err()),
        400
    );
    Ok(())
}
