use super::*;
use std::{fs, sync::Barrier, thread};
use tempfile::tempdir;

const PURPOSE: &str = "canva:synthetic-library";
const INPUT: &[u8] = b"fixture token, not a credential";

#[test]
fn fresh_nonces_and_restart_for_binary_and_empty_values() -> Result<()> {
    let home = tempdir()?;
    for data in [INPUT, &b"\0\xff\0"[..], b""] {
        let first = seal(home.path(), PURPOSE, data)?;
        let second = seal(home.path(), PURPOSE, data)?;
        assert_eq!(first["sealed"], 1);
        assert_ne!(first["nonce"], second["nonce"]);
        assert_ne!(first["ciphertext"], second["ciphertext"]);
        let saved = first.to_string();
        assert!(!saved.contains("fixture token") && !saved.contains(PURPOSE));
        let restored = serde_json::from_str(&saved)?;
        assert_eq!(open(home.path(), PURPOSE, &restored)?.as_bytes(), data);
        assert_eq!(open(home.path(), PURPOSE, &second)?.as_ref(), data);
    }
    Ok(())
}

#[test]
fn rejects_unknown_or_modified_records_and_wrong_context() -> Result<()> {
    let home = tempdir()?;
    let record = seal(home.path(), PURPOSE, INPUT)?;
    for purpose in ["", "canva:other-library", "opencode:synthetic-library"] {
        assert!(open(home.path(), purpose, &record).is_err());
    }
    for changed in [
        json!({"sealed": 2}),
        json!({"nonce": "?"}),
        json!({"nonce": "AA"}),
        json!({"ciphertext": ""}),
        json!({"extra": "fixture token"}),
    ] {
        let mut bad = record.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(changed.as_object().unwrap().clone());
        let err = open(home.path(), PURPOSE, &bad).err().unwrap();
        assert_eq!(err.to_string(), UNREADABLE);
    }
    for (field, index) in [("nonce", 0), ("ciphertext", 0), ("ciphertext", INPUT.len())] {
        let mut bad = record.clone();
        let mut bytes = BASE64.decode(bad[field].as_str().unwrap())?;
        bytes[index] ^= 1;
        bad[field] = json!(BASE64.encode(bytes));
        assert!(open(home.path(), PURPOSE, &bad).is_err());
    }
    assert!(open(home.path(), PURPOSE, &json!({"token":"fixture token"})).is_err());
    Ok(())
}

#[test]
fn unavailable_or_damaged_key_never_yields_plaintext_or_gets_overwritten() -> Result<()> {
    let home = tempdir()?;
    let other = tempdir()?;
    let record = seal(home.path(), PURPOSE, INPUT)?;
    assert!(open(other.path(), PURPOSE, &record).is_err());
    assert!(!other.path().join(key::FOLDER).exists());
    let _ = seal(other.path(), PURPOSE, INPUT)?;
    assert!(open(other.path(), PURPOSE, &record).is_err());

    let file = home.path().join(key::FOLDER).join(key::FILE);
    let mut broken = fs::read(&file)?;
    fs::remove_file(&file)?;
    assert!(open(home.path(), PURPOSE, &record).is_err());
    assert!(!file.exists());
    broken[0] ^= 1;
    for data in [broken, vec![], vec![0; 7]] {
        fs::write(&file, &data)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600))?;
        }
        assert!(open(home.path(), PURPOSE, &record).is_err());
        assert!(seal(home.path(), PURPOSE, INPUT).is_err());
        assert!(fs::read(&file)? == data);
    }
    Ok(())
}

#[test]
fn concurrent_first_saves_all_use_one_complete_key() -> Result<()> {
    let home = tempdir()?;
    let start = Barrier::new(8);
    let records = thread::scope(|scope| {
        let writers: Vec<_> = (0..8)
            .map(|_| {
                scope.spawn(|| {
                    start.wait();
                    seal(home.path(), PURPOSE, INPUT)
                })
            })
            .collect();
        writers
            .into_iter()
            .map(|t| t.join().unwrap())
            .collect::<Result<Vec<_>>>()
    })?;
    for record in records {
        assert_eq!(open(home.path(), PURPOSE, &record)?.as_bytes(), INPUT);
    }
    assert_eq!(fs::read_dir(home.path().join(key::FOLDER))?.count(), 1);
    Ok(())
}

#[cfg(unix)]
#[test]
fn owner_private_account_files_and_no_following_links() -> Result<()> {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let home = tempdir()?;
    let folder = home.path().join(key::FOLDER);
    let file = folder.join(key::FILE);
    let record = seal(home.path(), PURPOSE, INPUT)?;
    for (path, mode) in [(&folder, 0o700), (&file, 0o600)] {
        assert_eq!(fs::metadata(path)?.permissions().mode() & 0o777, mode);
        fs::set_permissions(path, fs::Permissions::from_mode(mode | 0o040))?;
        assert!(open(home.path(), PURPOSE, &record).is_err());
        assert!(seal(home.path(), PURPOSE, INPUT).is_err());
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    let copy = home.path().join("link");
    fs::hard_link(&file, &copy)?;
    assert!(open(home.path(), PURPOSE, &record).is_err());
    fs::remove_file(&file)?;
    symlink(&copy, &file)?;
    assert!(open(home.path(), PURPOSE, &record).is_err());
    assert!(seal(home.path(), PURPOSE, INPUT).is_err());
    let other = tempdir()?;
    symlink(&folder, other.path().join(key::FOLDER))?;
    assert!(seal(other.path(), PURPOSE, INPUT).is_err());
    Ok(())
}

#[cfg(windows)]
#[test]
fn user_dpapi_protects_the_on_disk_key() -> Result<()> {
    let home = tempdir()?;
    let record = seal(home.path(), PURPOSE, INPUT)?;
    let file = home.path().join(key::FOLDER).join(key::FILE);
    let stored = Zeroizing::new(fs::read(file)?);
    let plain = windows::unprotect(stored.clone())?;
    assert!(stored != plain);
    assert_eq!(plain.len(), 64);
    assert_eq!(open(home.path(), PURPOSE, &record)?.as_bytes(), INPUT);
    Ok(())
}
