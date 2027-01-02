use crate::input::{capture_video_input, open_video_input, read_video_json};
use crate::{assert_video_input, check, check_cancel, video_metadata};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, Metadata, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use storybench_core::{Result, checked_path, locked, uuid, write_text};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

const MAX_PARTS: usize = 768;
const MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const STAGING_AGE: Duration = Duration::from_secs(24 * 3600);

pub(crate) fn is_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn local_file(folder: &Path, relative: &str) -> Result<Value> {
    let path = checked_path(folder, relative)?;
    match path.symlink_metadata() {
        Ok(info) if info.is_file() => {}
        Err(err) if err.kind() != ErrorKind::NotFound => return Err(err.into()),
        _ => {
            return Err(storybench_core::error(
                404,
                format!("Render file unavailable: {relative}"),
            ));
        }
    }
    let kind = if relative.ends_with(".json") {
        "json"
    } else {
        "picture"
    };
    capture_video_input(folder, relative, kind)
}

#[cfg(unix)]
fn file_identity(_path: &Path, info: &Metadata) -> Result<(u64, u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Ok((info.dev(), info.ino(), info.nlink()))
}

#[cfg(windows)]
fn file_identity(path: &Path, _info: &Metadata) -> Result<(u64, u64, u64)> {
    let identity = storybench_core::windows_file::file_identity(path)?;
    Ok((identity.dev, identity.ino, identity.links))
}

fn regular(folder: &Path, relative: &str) -> Result<(Value, u64)> {
    let path = checked_path(folder, relative)?;
    let info = path.symlink_metadata()?;
    check(info.is_file(), "Invalid render cache file.")?;
    #[cfg(unix)]
    let (stamp, size, links) = (
        storybench_core::fingerprint(&info),
        info.len(),
        file_identity(&path, &info)?.2,
    );
    #[cfg(windows)]
    let (stamp, size, links) = {
        let identity = storybench_core::windows_file::file_identity(&path)?;
        (identity.fingerprint(), identity.size, identity.links)
    };
    check(links == 1, "Invalid render cache file.")?;
    Ok((json!({"path": relative, "fingerprint": stamp}), size))
}

pub(crate) fn create_private(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

pub(crate) async fn hash_file(
    folder: &Path,
    reference: &Value,
    cancel: &CancellationToken,
) -> Result<String> {
    read_and_hash(folder, reference, None, cancel).await
}

async fn read_and_hash(
    folder: &Path,
    reference: &Value,
    target: Option<std::fs::File>,
    cancel: &CancellationToken,
) -> Result<String> {
    check_cancel(cancel)?;
    let mut input = tokio::fs::File::from_std(open_video_input(folder, reference)?);
    let mut output = target.map(tokio::fs::File::from_std);
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    loop {
        check_cancel(cancel)?;
        let n = input.read(&mut buffer).await?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
        if let Some(output) = &mut output {
            output.write_all(&buffer[..n]).await?;
        }
    }
    if let Some(output) = &mut output {
        output.flush().await?;
    }
    check_cancel(cancel)?;
    assert_video_input(folder, reference)?;
    Ok(format!("{:x}", digest.finalize()))
}

fn prune(base: &Path) -> Result<()> {
    let mut parts = Vec::new();
    for entry in fs::read_dir(base)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let key = name.strip_suffix(".mov").filter(|key| is_hash(key));
        let staging = name
            .strip_prefix('.')
            .and_then(|name| name.strip_suffix(".tmp"))
            .is_some_and(|id| {
                id.len() == 36
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
            });
        if key.is_none() && !staging || !entry.file_type()?.is_file() {
            continue;
        }
        let path = entry.path();
        let info = match path.symlink_metadata() {
            Ok(info) => info,
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(err) => return Err(err.into()),
        };
        if !info.is_file() || file_identity(&path, &info)?.2 != 1 {
            continue;
        }
        let modified = info.modified()?;
        if let Some(key) = key {
            parts.push((key.to_owned(), modified, info.len()));
        } else if SystemTime::now()
            .duration_since(modified)
            .is_ok_and(|age| age > STAGING_AGE)
        {
            remove_file(&path)?;
        }
    }
    parts.sort_by_key(|part| std::cmp::Reverse(part.1));
    let mut bytes = 0u64;
    for (index, (key, _, size)) in parts.into_iter().enumerate() {
        bytes = bytes.saturating_add(size);
        if index >= MAX_PARTS || bytes > MAX_BYTES {
            remove_file(&base.join(format!("{key}.mov")))?;
            remove_file(&base.join(format!("{key}.json")))?;
        }
    }
    Ok(())
}

fn remove_file(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub(crate) struct SegmentCache<'a> {
    folder: &'a Path,
    base: PathBuf,
    identity: (u64, u64),
}

impl<'a> SegmentCache<'a> {
    pub(crate) fn open(folder: &'a Path) -> Option<Self> {
        let base = video_metadata(folder, "render-parts", true).ok()??;
        let info = base.symlink_metadata().ok()?;
        let (dev, ino, _) = file_identity(&base, &info).ok()?;
        info.is_dir().then_some(Self {
            folder,
            base,
            identity: (dev, ino),
        })
    }

    fn current(&self) -> bool {
        let Ok(Some(path)) = video_metadata(self.folder, "render-parts", false) else {
            return false;
        };
        if path != self.base {
            return false;
        }
        let Ok(info) = path.symlink_metadata() else {
            return false;
        };
        info.is_dir()
            && file_identity(&path, &info).is_ok_and(|(dev, ino, _)| (dev, ino) == self.identity)
    }

    pub(crate) async fn restore(
        &self,
        key: &str,
        destination: &Path,
        cancel: &CancellationToken,
    ) -> Result<bool> {
        if !self.current() {
            return Ok(false);
        }
        check_cancel(cancel)?;
        let result: Result<bool> = async {
            let (part, size) = regular(&self.base, &format!("{key}.mov"))?;
            let (seal, _) = regular(&self.base, &format!("{key}.json"))?;
            let seal = read_video_json(&self.base, &seal, 1024)?;
            let expected = seal["sha256"].as_str().unwrap_or_default();
            if !is_hash(expected) || seal["size"].as_f64() != Some(size as f64) {
                return Ok(false);
            }
            let target = create_private(destination)?;
            let mut removal = RemoveOnDrop(Some(destination), None);
            let digest = read_and_hash(&self.base, &part, Some(target), cancel).await?;
            let reusable = digest == expected && self.current();
            if reusable {
                removal.0 = None;
            }
            Ok(reusable)
        }
        .await;
        check_cancel(cancel)?;
        result.or(Ok(false))
    }

    pub(crate) async fn save(
        &self,
        key: &str,
        folder: &Path,
        relative: &str,
        cancel: &CancellationToken,
    ) -> Result<()> {
        if !self.current() {
            return Ok(());
        }
        check_cancel(cancel)?;
        let staging = self.base.join(format!(".{}.tmp", uuid()));
        let _result: Result<()> = async {
            let (part, size) = regular(folder, relative)?;
            if size > MAX_BYTES {
                return Ok(());
            }
            let target = create_private(&staging)?;
            let _removal = RemoveOnDrop(Some(&staging), Some(self));
            let digest = read_and_hash(folder, &part, Some(target), cancel).await?;
            if !self.current() {
                return Ok(());
            }
            locked(&self.base.join("lock.db"), || {
                check_cancel(cancel)?;
                if !self.current() {
                    return Ok(());
                }
                let target = checked_path(&self.base, &format!("{key}.mov"))?;
                let seal = checked_path(&self.base, &format!("{key}.json"))?;
                fs::rename(&staging, target)?;
                write_text(
                    &seal,
                    &(json!({"sha256": digest, "size": size}).to_string() + "\n"),
                )?;
                prune(&self.base)
            })
        }
        .await;
        check_cancel(cancel)
    }
}

struct RemoveOnDrop<'a>(Option<&'a Path>, Option<&'a SegmentCache<'a>>);

impl Drop for RemoveOnDrop<'_> {
    fn drop(&mut self) {
        if let Some(path) = self.0.filter(|_| self.1.is_none_or(SegmentCache::current)) {
            let _ = remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn prunes_stale_staging_and_keeps_recent_staging() -> Result<()> {
        let base = tempfile::tempdir()?;
        let stale = base.path().join(format!(".{}.tmp", uuid()));
        let recent = base.path().join(format!(".{}.tmp", uuid()));
        let time = SystemTime::now() - STAGING_AGE - Duration::from_secs(60);
        fs::File::create(&stale)?.set_times(fs::FileTimes::new().set_modified(time))?;
        fs::File::create(&recent)?;
        prune(base.path())?;
        assert!(!stale.exists());
        assert!(recent.is_file());
        Ok(())
    }

    #[test]
    fn prunes_parts_by_count_and_keeps_unrelated_files() -> Result<()> {
        let base = tempfile::tempdir()?;
        for i in 0..=MAX_PARTS {
            let key = format!("{i:064x}");
            fs::File::create(base.path().join(format!("{key}.mov")))?.write_all(b"part")?;
            fs::write(base.path().join(format!("{key}.json")), "{}")?;
        }
        fs::write(base.path().join("unrelated.mov"), "keep")?;
        prune(base.path())?;
        assert_eq!(fs::read_dir(base.path())?.count(), 2 * MAX_PARTS + 1);
        assert!(base.path().join("unrelated.mov").is_file());
        Ok(())
    }
}
