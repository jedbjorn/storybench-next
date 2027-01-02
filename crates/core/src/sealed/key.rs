use crate::Result;
use anyhow::{anyhow, ensure};
use ring::{
    aead::{CHACHA20_POLY1305, LessSafeKey, UnboundKey},
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::Path,
};
use zeroize::Zeroizing;

pub(super) const FOLDER: &str = ".storybench-next-keys";
pub(super) const FILE: &str = "local-v1.key";
const KEY_LEN: usize = 32;
const RECORD_LEN: usize = KEY_LEN + 32;
const INVALID: &str = "Account key unavailable.";

#[cfg(unix)]
fn private(meta: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: geteuid has no arguments or preconditions.
    meta.uid() == unsafe { libc::geteuid() }
        && meta.mode() & 0o077 == 0
        && (!meta.is_file() || meta.nlink() == 1)
}

#[cfg(windows)]
fn private(meta: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

fn open_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.read(true).open(path)
}

/// Publish only a complete, flushed file. Concurrent first-time writers
/// discard their own candidates and all read back the same winning key.
fn publish(folder: &Path, path: &Path) -> Result<()> {
    let mut record = Zeroizing::new(vec![0; RECORD_LEN]);
    SystemRandom::new()
        .fill(&mut record[..KEY_LEN])
        .map_err(|_| anyhow!(INVALID))?;
    // Detect accidental corruption even on a write without any record to
    // decrypt first. The checksum stays inside the private key file.
    let check = digest(&SHA256, &record[..KEY_LEN]);
    record[KEY_LEN..].copy_from_slice(check.as_ref());
    #[cfg(windows)]
    let record = super::windows::protect(record)?;

    // NamedTempFile creates Unix files with mode 0600 before any bytes are written.
    let mut temp = tempfile::NamedTempFile::new_in(folder)?;
    temp.write_all(&record)?;
    temp.as_file().sync_all()?;
    match temp.persist_noclobber(path) {
        Ok(_) => (),
        Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e.error.into()),
    }
    #[cfg(unix)]
    if let Err(e) = File::open(folder)?.sync_all()
        && (!cfg!(target_os = "macos")
            || !matches!(e.raw_os_error(), Some(libc::EINVAL | libc::ENOTSUP)))
    {
        return Err(e.into());
    }
    Ok(())
}

pub(super) fn load(home: &Path, create: bool) -> Result<LessSafeKey> {
    ensure!(home.is_absolute(), INVALID);
    let folder = home.join(FOLDER);
    if create {
        #[cfg(unix)]
        let creation = {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&folder)
        };
        #[cfg(windows)]
        let creation = fs::create_dir(&folder);
        if let Err(e) = creation
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e.into());
        }
    }
    let meta = fs::symlink_metadata(&folder)?;
    ensure!(meta.is_dir() && private(&meta), INVALID);
    let path = folder.join(FILE);
    let mut file = match open_file(&path) {
        Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
            publish(&folder, &path)?;
            open_file(&path)?
        }
        other => other?,
    };
    let meta = file.metadata()?;
    ensure!(meta.is_file() && private(&meta), INVALID);
    #[cfg(windows)]
    ensure!(
        crate::windows_file::handle_identity(&file)?.links == 1,
        INVALID
    );
    // DPAPI records have variable length. Bound the allocation before
    // reading an unexpected or damaged file.
    ensure!((1..=65536).contains(&meta.len()), INVALID);
    let mut record = Zeroizing::new(vec![0; meta.len() as usize]);
    file.read_exact(&mut record)?;
    #[cfg(windows)]
    let record = super::windows::unprotect(record)?;
    ensure!(record.len() == RECORD_LEN, INVALID);
    let (key, check) = record.split_at(KEY_LEN);
    ensure!(digest(&SHA256, key).as_ref() == check, INVALID);
    Ok(LessSafeKey::new(
        UnboundKey::new(&CHACHA20_POLY1305, key).map_err(|_| anyhow!(INVALID))?,
    ))
}
