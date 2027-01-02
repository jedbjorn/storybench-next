use super::*;
use std::sync::Barrier;
use storybench_core::{status, uuid};
use tempfile::tempdir;

const BASE: &str = "https://upstream.invalid/api/v1";

fn save(home: &Path, provider: &str, key: &str) -> Result<Value> {
    action(
        home,
        json!({"provider":provider, "baseUrl":BASE, "key":key}),
    )
}

fn remove(home: &Path, provider: &str) -> Result<Value> {
    action(home, json!({"provider":provider, "remove":true}))
}

#[test]
fn no_setup_or_external_account_access() -> Result<()> {
    let dir = tempdir()?;
    let home = dir.path();
    assert!(entries(home)?.is_empty());
    assert_eq!(action(home, json!({}))?, json!({"keys":[]}));
    assert_eq!(remove(home, "openai")?, json!({"keys":[]}));
    assert!(fs::read_dir(home)?.next().is_none());
    assert!(entries(Path::new(".")).is_err());
    Ok(())
}

#[test]
fn only_public_metadata_and_an_opaque_file() -> Result<()> {
    let dir = tempdir()?;
    let home = dir.path();
    let key = uuid();
    let response = action(
        home,
        json!({
            "provider":"ollama-cloud", "baseUrl":"https://ollama.com/v1/", "key":key,
            "models":["vendor/model:cloud"]
        }),
    )?;
    let expected = json!({"keys":[{"provider":"ollama-cloud","baseUrl":"https://ollama.com/v1"}]});
    assert!(response == expected && action(home, json!({}))? == expected);
    let entry = entries(home)?.remove(0);
    assert!(entry.kind == "ollama-cloud" && entry.models == ["vendor/model:cloud"]);
    assert!(resolve(home, &entry)?.expose() == key);

    let file = home.join(STATE).join(FILE);
    let text = fs::read_to_string(&file)?;
    for value in [&key, &entry.provider, &entry.base_url, &entry.models[0]] {
        assert!(!text.contains(value));
    }
    let envelope: Value = serde_json::from_str(&text)?;
    assert!(envelope["sealed"] == 1 && envelope.fields(&["sealed", "nonce", "ciphertext"]));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o600);
    }
    Ok(())
}

#[test]
fn rotation_retargeting_and_removal_affect_existing_launches() -> Result<()> {
    let dir = tempdir()?;
    let home = dir.path();
    let a = uuid();
    let b = uuid();
    save(home, "my.provider_1", &a)?;
    let launch = entries(home)?.remove(0);
    assert!(launch.kind == "openai-compatible");
    save(home, &launch.provider, &b)?;
    assert!(resolve(home, &launch)?.expose() == b);
    let mut wrong_kind = launch.clone();
    wrong_kind.kind = "ollama-cloud".into();
    assert!(resolve(home, &wrong_kind).is_err());
    action(
        home,
        json!({
            "provider":launch.provider, "baseUrl":"http://127.0.0.1:1234/v1", "key":a
        }),
    )?;
    assert!(resolve(home, &launch).is_err());
    let current = entries(home)?.remove(0);
    assert!(resolve(home, &current)?.expose() == a);

    save(home, "openai", &b)?;
    let remaining = remove(home, &launch.provider)?;
    assert!(remaining == json!({"keys":[{"provider":"openai", "baseUrl":BASE}]}));
    assert!(resolve(home, &current).is_err());
    assert!(resolve(home, &entries(home)?[0])?.expose() == b);
    for _ in 0..2 {
        assert!(remove(home, "openai")? == json!({"keys":[]}));
    }
    assert!(entries(home)?.is_empty());
    Ok(())
}

#[test]
fn rotation_keeps_models_only_for_the_same_target() -> Result<()> {
    let dir = tempdir()?;
    let home = dir.path();
    action(
        home,
        json!({
            "provider":"custom", "kind":"openai-compatible", "baseUrl":BASE,
            "key":uuid(), "models":["vendor/model:cloud"]
        }),
    )?;
    save(home, "custom", &uuid())?;
    assert!(entries(home)?[0].models == ["vendor/model:cloud"]);
    action(
        home,
        json!({
            "provider":"custom", "baseUrl":"https://other.invalid", "key":uuid()
        }),
    )?;
    assert!(entries(home)?[0].models.is_empty());
    Ok(())
}

#[test]
fn metadata_does_not_open_keys_and_cannot_rebind_them() -> Result<()> {
    let dir = tempdir()?;
    let home = dir.path();
    save(home, "first", &uuid())?;
    let mut records = load(home)?;
    let file = home.join(STATE).join(FILE);
    // Re-seal just the index, leaving the original key envelope intact.
    let original = records[0].entry.clone();
    for field in ["provider", "kind", "url"] {
        let mut edited = original.clone();
        match field {
            "provider" => edited.provider = "second".into(),
            "kind" => edited.kind = "ollama-cloud".into(),
            _ => edited.base_url = "https://other.invalid".into(),
        }
        records[0].entry = edited;
        let index = sealed::seal(home, INDEX, &serde_json::to_vec(&records)?)?;
        fs::write(&file, index.to_string())?;
        let listed = entries(home)?;
        assert!(resolve(home, &listed[0]).is_err());
        assert!(resolve(home, &original).is_err());
    }
    remove(home, "first")?;
    Ok(())
}

#[test]
fn tampering_and_cross_home_copies_never_fall_back_to_plaintext() -> Result<()> {
    let one = tempdir()?;
    let two = tempdir()?;
    let key = uuid();
    save(one.path(), "custom", &key)?;
    save(two.path(), "custom", &uuid())?;
    let file = one.path().join(STATE).join(FILE);
    let other = two.path().join(STATE).join(FILE);
    let launch = entries(one.path())?.remove(0);
    fs::copy(&file, &other)?;
    assert!(entries(two.path()).is_err());
    assert!(resolve(two.path(), &launch).is_err());
    assert!(resolve(one.path(), &launch)?.expose() == key);

    let mut envelope: Value = serde_json::from_slice(&fs::read(&file)?)?;
    let mut future = envelope.clone();
    future["sealed"] = json!(2);
    let mut text = envelope["ciphertext"].s().to_owned();
    text.replace_range(..1, if text.starts_with('A') { "B" } else { "A" });
    envelope["ciphertext"] = json!(text);
    for bad in [envelope, future, json!({"key":key})] {
        let bytes = serde_json::to_vec(&bad)?;
        fs::write(&file, &bytes)?;
        assert!(resolve(one.path(), &launch).is_err());
        for attempt in [
            action(one.path(), json!({})),
            save(one.path(), "custom", &key),
        ] {
            let error = attempt.err().unwrap();
            assert_eq!(status(&error), 500);
            assert!(!format!("{error:?}").contains(&key));
        }
        assert!(fs::read(&file)? == bytes);
    }
    Ok(())
}

#[test]
fn invalid_inputs_are_not_reflected_or_persisted() -> Result<()> {
    let dir = tempdir()?;
    let key = uuid();
    let home = dir.path();
    let check = |input| {
        let error = action(home, input).err().unwrap();
        assert_eq!(status(&error), 400);
        assert!(!format!("{error:?}").contains(&key));
    };
    for base in [
        format!("https://user:{key}@example.invalid/v1"),
        format!("https://{key}@example.invalid/v1"),
        format!("{BASE}?api_key={key}"),
        format!("{BASE}#{key}"),
        format!("{BASE}/{key}"),
        "file:///tmp".into(),
        "/relative".into(),
    ] {
        check(json!({"provider":"custom","baseUrl":base,"key":key}));
    }
    for provider in ["", "custom/model", &key] {
        check(json!({"provider":provider,"baseUrl":BASE,"key":key}));
    }
    check(json!({"provider":"custom","baseUrl":BASE,"key":format!("{key}\r\ninjected")}));
    check(json!({"provider":"custom","baseUrl":BASE,"key":key,"models":[key]}));
    check(json!({"provider":"custom","remove":true,"key":key}));
    assert!(fs::read_dir(home)?.next().is_none());
    Ok(())
}

#[test]
#[cfg(unix)]
fn settings_links_do_not_redirect_writes() -> Result<()> {
    let dir = tempdir()?;
    let other = tempdir()?;
    std::os::unix::fs::symlink(other.path(), dir.path().join(".local"))?;
    assert!(save(dir.path(), "custom", &uuid()).is_err());
    assert!(fs::read_dir(other.path())?.next().is_none());
    Ok(())
}

#[test]
fn simultaneous_writers_preserve_independent_changes() -> Result<()> {
    let dir = tempdir()?;
    let home = dir.path();
    let start = Barrier::new(8);
    let changes: Vec<_> = (0..8).map(|i| (format!("custom-{i}"), uuid())).collect();
    std::thread::scope(|scope| {
        for (provider, key) in &changes {
            scope.spawn(|| {
                start.wait();
                save(home, provider, key).unwrap();
            });
        }
    });
    let all = entries(home)?;
    assert_eq!(all.len(), changes.len());
    for (entry, (provider, key)) in all.iter().zip(changes) {
        assert!(entry.provider == provider);
        assert!(resolve(home, entry)?.expose() == key);
    }
    Ok(())
}
