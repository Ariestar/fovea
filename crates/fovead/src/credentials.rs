//! Persistent local-daemon credential in the operating-system credential vault.

use anyhow::{Context, Result, ensure};

#[cfg(windows)]
const CREDENTIAL_TARGET: &str = "Fovea.local-daemon.v1";
#[cfg(windows)]
const CREDENTIAL_USER: &str = "fovea-local-daemon";

/// Removes the stored local daemon credential (stop any running daemon first).
pub(crate) fn revoke() -> Result<()> {
    delete()
}

/// Reads the local daemon token from the OS vault, creating one on first use.
pub(crate) fn load_or_create() -> Result<String> {
    if let Some(token) = read()? {
        validate(&token)?;
        return Ok(token);
    }
    let token = crate::config::local_token();
    write(&token)?;
    let stored = read()?.context("credential was not readable after writing")?;
    ensure!(
        stored == token,
        "credential store did not retain the generated token"
    );
    Ok(token)
}

fn validate(token: &str) -> Result<()> {
    ensure!(
        (64..=256).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "stored local daemon credential has an invalid format"
    );
    Ok(())
}

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use std::slice;

    use anyhow::{Context, Result, ensure};

    #[repr(C)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    #[repr(C)]
    struct CredentialW {
        flags: u32,
        credential_type: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written: FileTime,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;

    unsafe extern "system" {
        fn CredWriteW(credential: *const CredentialW, flags: u32) -> i32;
        fn CredReadW(
            target_name: *const u16,
            credential_type: u32,
            flags: u32,
            credential: *mut *mut CredentialW,
        ) -> i32;
        fn CredFree(buffer: *mut c_void);
        fn CredDeleteW(target_name: *const u16, credential_type: u32, flags: u32) -> i32;
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(Some(0)).collect()
    }

    pub(super) fn read() -> Result<Option<String>> {
        let target = wide(super::CREDENTIAL_TARGET);
        let mut pointer: *mut CredentialW = null_mut();
        // SAFETY: target is NUL-terminated; pointer is initialized and only read on success.
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut pointer) };
        if ok == 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(1168) {
                return Ok(None);
            }
            return Err(error).context("reading Fovea credential from Windows Credential Manager");
        }
        ensure!(
            !pointer.is_null(),
            "Credential Manager returned a null credential"
        );
        // SAFETY: pointer is a valid CREDENTIALW owned by CredReadW until CredFree.
        let blob = unsafe {
            let credential = &*pointer;
            if credential.credential_blob.is_null() || credential.credential_blob_size == 0 {
                Vec::new()
            } else {
                slice::from_raw_parts(
                    credential.credential_blob,
                    credential.credential_blob_size as usize,
                )
                .to_vec()
            }
        };
        // SAFETY: pointer was allocated by CredReadW and is freed exactly once.
        unsafe { CredFree(pointer.cast()) };
        let token = String::from_utf8(blob).context("stored credential is not UTF-8")?;
        Ok(Some(token))
    }

    pub(super) fn delete() -> Result<()> {
        let target = wide(super::CREDENTIAL_TARGET);
        // SAFETY: target is NUL-terminated and lives for the call.
        let ok = unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(1168) {
                return Ok(());
            }
            return Err(error).context("deleting Fovea credential from Windows Credential Manager");
        }
        Ok(())
    }

    pub(super) fn write(token: &str) -> Result<()> {
        let mut target = wide(super::CREDENTIAL_TARGET);
        let mut comment = wide("Fovea local daemon authentication");
        let mut user = wide(super::CREDENTIAL_USER);
        let mut blob = token.as_bytes().to_vec();
        let size = u32::try_from(blob.len()).context("credential is too large")?;
        let credential = CredentialW {
            flags: 0,
            credential_type: CRED_TYPE_GENERIC,
            target_name: target.as_mut_ptr(),
            comment: comment.as_mut_ptr(),
            last_written: FileTime { low: 0, high: 0 },
            credential_blob_size: size,
            credential_blob: blob.as_mut_ptr(),
            persist: CRED_PERSIST_LOCAL_MACHINE,
            attribute_count: 0,
            attributes: null_mut(),
            target_alias: null_mut(),
            user_name: user.as_mut_ptr(),
        };
        // SAFETY: all pointers reference live buffers for the duration of the call.
        let ok = unsafe { CredWriteW(&credential, 0) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error())
                .context("writing Fovea credential to Windows Credential Manager");
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod platform {
    use anyhow::{Result, bail};

    pub(super) fn read() -> Result<Option<String>> {
        bail!(
            "persistent local daemon authentication currently requires Windows Credential Manager"
        )
    }

    pub(super) fn write(_token: &str) -> Result<()> {
        bail!(
            "persistent local daemon authentication currently requires Windows Credential Manager"
        )
    }

    pub(super) fn delete() -> Result<()> {
        bail!(
            "persistent local daemon authentication currently requires Windows Credential Manager"
        )
    }
}

use platform::{delete, read, write};

#[cfg(test)]
mod tests {
    use super::validate;

    #[test]
    fn credential_format_is_strict() {
        assert!(validate(&"a".repeat(64)).is_ok());
        assert!(validate("short").is_err());
        assert!(validate(&"z".repeat(64)).is_err());
        assert!(validate(&format!("{}\n", "a".repeat(64))).is_err());
    }
}
