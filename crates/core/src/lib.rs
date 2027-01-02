use std::{fmt, io};

use chrono::{SecondsFormat, Utc};
use sha2::{Digest, Sha256};
use uuid::Uuid;

mod deck;
mod platform;
mod plugins;
pub mod sealed;
mod storage;
#[cfg(windows)]
pub mod windows_file;

pub use deck::{archive, deck_files, deck_source, is_deck_path, verify_deck};
#[cfg(windows)]
pub use platform::windows_env_value;
pub use platform::{
    chromium_executable, executable, open_local, pick_files, resources, root_path, runtime_env,
};
pub use plugins::{
    PluginResolver, plugin_home, plugin_root, plugin_tree_hash, plugin_version, reset_plugin_root,
};
pub use storage::{
    WalkEntry, checked_path, directory, file_name, fingerprint, fingerprint_handle,
    fingerprint_path, folder_name, link_count, locked, read_json, relative_path, unique_names,
    walk, write_json, write_text, write_text_mode,
};

pub type Result<T> = anyhow::Result<T>;

#[derive(Debug)]
struct StatusError {
    status: u16,
    message: String,
}

impl fmt::Display for StatusError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for StatusError {}

pub fn error(status: u16, message: impl Into<String>) -> anyhow::Error {
    StatusError {
        status,
        message: message.into(),
    }
    .into()
}

pub fn status(error: &anyhow::Error) -> u16 {
    if let Some(error) = error.downcast_ref::<StatusError>() {
        return error.status;
    }
    if error.chain().any(|cause| {
        cause
            .downcast_ref::<io::Error>()
            .is_some_and(|error| error.kind() == io::ErrorKind::NotFound)
    }) {
        return 404;
    }
    400
}

pub fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn uuid() -> String {
    Uuid::new_v4().to_string()
}

pub fn sha256(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
