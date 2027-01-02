//! Handle-based Windows metadata for workspace stamps.

use std::{
    fs::{File, OpenOptions},
    io, mem,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
};

use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_BASIC_INFO,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FileBasicInfo,
    GetFileInformationByHandle, GetFileInformationByHandleEx,
};

#[derive(Clone, Copy, Debug)]
pub struct FileIdentity {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub mtime_ns: i128,
    pub ctime_ns: i128,
    pub links: u64,
}

impl FileIdentity {
    pub fn fingerprint(&self) -> String {
        format!(
            "{}/{}/{}/{}/{}/{}",
            self.dev, self.ino, self.size, self.mtime_ns, self.ctime_ns, self.links
        )
    }
}

pub fn file_identity(path: &Path) -> io::Result<FileIdentity> {
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    handle_identity(&file)
}

pub fn handle_identity(file: &File) -> io::Result<FileIdentity> {
    let handle = file.as_raw_handle();
    let mut basic = FILE_BASIC_INFO::default();
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // Both calls take the handle borrowed from File and fill the corresponding Win32 record.
    unsafe {
        if GetFileInformationByHandle(handle, &mut info) == 0
            || GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                mem::size_of::<FILE_BASIC_INFO>() as u32,
            ) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }

    fn from_filetime(ticks: i64) -> i128 {
        const UNIX_EPOCH_TICKS: i128 = 116_444_736_000_000_000;
        (i128::from(ticks) - UNIX_EPOCH_TICKS) * 100
    }

    Ok(FileIdentity {
        dev: u64::from(info.dwVolumeSerialNumber),
        ino: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        size: if basic.FileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
            (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow)
        } else {
            0
        },
        mtime_ns: from_filetime(basic.LastWriteTime),
        ctime_ns: from_filetime(basic.ChangeTime),
        links: u64::from(info.nNumberOfLinks),
    })
}
