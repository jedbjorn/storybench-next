//! Small, authenticated records for credentials held by this desktop account.
//! Callers own the encrypted JSON. The account key lives outside the library
//! and the state directory, and is shared by the desktop and headless server.

use crate::Result;
use anyhow::{anyhow, ensure};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD as BASE64};
use ring::{
    aead::{Aad, CHACHA20_POLY1305, NONCE_LEN, Nonce},
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use std::path::Path;
use zeroize::Zeroizing;

mod key;
#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows;

const VERSION: u64 = 1;
const UNREADABLE: &str = "Could not open the saved credential.";
const UNSAVED: &str = "Could not protect the credential for this account.";

/// Plaintext with explicit access and no Debug, Display, Clone or Serialize.
/// The allocation is wiped when its owner drops it.
pub struct Secret(Zeroizing<Vec<u8>>);

impl Secret {
    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

impl AsRef<[u8]> for Secret {
    fn as_ref(&self) -> &[u8] {
        self.as_bytes()
    }
}

fn binding(purpose: &str) -> Aad<String> {
    Aad::from(format!("storybench-next/credential/v{VERSION}\0{purpose}"))
}

/// Bind a record to a stable service and identifier chosen by the caller.
/// The purpose is authenticated and is never taken from the saved JSON.
pub fn seal(home: &Path, purpose: &str, plaintext: &[u8]) -> Result<Value> {
    ensure!(!purpose.is_empty(), UNSAVED);
    let key = key::load(home, true).map_err(|_| anyhow!(UNSAVED))?;
    let mut nonce = [0; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| anyhow!(UNSAVED))?;
    // Reserve room for the tag before copying any sensitive bytes.
    let mut record = Zeroizing::new(Vec::with_capacity(
        plaintext.len() + CHACHA20_POLY1305.tag_len(),
    ));
    record.extend_from_slice(plaintext);
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        binding(purpose),
        &mut *record,
    )
    .map_err(|_| anyhow!(UNSAVED))?;
    Ok(json!({
        "sealed": VERSION,
        "nonce": BASE64.encode(nonce),
        "ciphertext": BASE64.encode(&*record),
    }))
}

/// Open an authenticated record without creating or replacing a missing key.
pub fn open(home: &Path, purpose: &str, envelope: &Value) -> Result<Secret> {
    ensure!(
        !purpose.is_empty()
            && envelope["sealed"].as_u64() == Some(VERSION)
            && envelope.as_object().is_some_and(|fields| fields.len() == 3),
        UNREADABLE
    );
    let decode = |field: &str| {
        envelope[field]
            .as_str()
            .and_then(|s| BASE64.decode(s).ok())
            .ok_or_else(|| anyhow!(UNREADABLE))
    };
    let nonce =
        Nonce::try_assume_unique_for_key(&decode("nonce")?).map_err(|_| anyhow!(UNREADABLE))?;
    let mut bytes = Zeroizing::new(decode("ciphertext")?);
    let key = key::load(home, false).map_err(|_| anyhow!(UNREADABLE))?;
    let length = key
        .open_in_place(nonce, binding(purpose), &mut bytes)
        .map_err(|_| anyhow!(UNREADABLE))?
        .len();
    bytes.truncate(length);
    Ok(Secret(bytes))
}
