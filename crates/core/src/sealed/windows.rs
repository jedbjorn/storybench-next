//! DPAPI protects the account key, never the individual application records.
//! Use the current user scope with UI forbidden on both desktop and headless.

use std::{io, ptr, slice};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    },
};
use zeroize::{Zeroize, Zeroizing};

pub(super) fn protect(bytes: Zeroizing<Vec<u8>>) -> io::Result<Zeroizing<Vec<u8>>> {
    transform(bytes, true)
}

pub(super) fn unprotect(bytes: Zeroizing<Vec<u8>>) -> io::Result<Zeroizing<Vec<u8>>> {
    transform(bytes, false)
}

fn transform(mut bytes: Zeroizing<Vec<u8>>, protect: bool) -> io::Result<Zeroizing<Vec<u8>>> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes
            .len()
            .try_into()
            .map_err(|_| io::ErrorKind::InvalidInput)?,
        pbData: bytes.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: input borrows the live byte allocation for the entire call.
    // All optional arguments are null. In particular we request no description
    // allocation and never set CRYPTPROTECT_LOCAL_MACHINE.
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    if output.pbData.is_null() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // SAFETY: on success DPAPI transfers ownership of cbData bytes. Copy
    // them into a zeroizing buffer, then wipe and release that allocation.
    unsafe {
        let borrowed = slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = Zeroizing::new(borrowed.to_vec());
        borrowed.zeroize();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}
