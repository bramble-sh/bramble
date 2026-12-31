//! A user key in the Platform Crypto Provider binds both methods to this TPM.
//! The TPM only wraps a random secret. The existing vault envelope carries the data.

use super::{random_id, valid_id, Device, Result, UNAVAILABLE};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use vault_crypto::vault_file::local;
use windows_sys::Win32::Security::Cryptography::*;
use zeroize::Zeroizing;

pub struct Windows;

#[derive(Serialize, Deserialize)]
struct Sealed {
    id: String,
    wrapped: String,
    body: vault_crypto::PortableVault,
}

struct Handle(NCRYPT_HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                NCryptFreeObject(self.0);
            }
        }
    }
}

fn check(status: i32) -> Result<()> {
    if status == 0 {
        Ok(())
    } else {
        Err(UNAVAILABLE)
    }
}

fn provider() -> Result<Handle> {
    let mut provider = Handle(0);
    let mut flags = [0u8; 4];
    let mut len = 0;
    unsafe {
        check(NCryptOpenStorageProvider(
            &mut provider.0,
            MS_PLATFORM_CRYPTO_PROVIDER,
            0,
        ))?;
        check(NCryptGetProperty(
            provider.0,
            NCRYPT_IMPL_TYPE_PROPERTY,
            flags.as_mut_ptr(),
            4,
            &mut len,
            0,
        ))?;
    }
    if len != 4 || u32::from_ne_bytes(flags) & NCRYPT_IMPL_HARDWARE_FLAG == 0 {
        return Err(UNAVAILABLE);
    }
    Ok(provider)
}

pub(super) fn available() -> bool {
    provider().is_ok()
}

impl Handle {
    fn key(id: &str, create: bool) -> Result<Self> {
        if !valid_id(id) {
            return Err(UNAVAILABLE);
        }
        let name: Vec<_> = format!("app.bramble.desktop local {id}")
            .encode_utf16()
            .chain([0])
            .collect();
        let provider = provider()?;
        let mut key = Handle(0);
        // No machine scope, export policy or overwrite permission.
        unsafe {
            if create {
                check(NCryptCreatePersistedKey(
                    provider.0,
                    &mut key.0,
                    BCRYPT_RSA_ALGORITHM,
                    name.as_ptr(),
                    0,
                    0,
                ))?;
                let bits = 2048u32.to_ne_bytes();
                check(NCryptSetProperty(
                    key.0,
                    NCRYPT_LENGTH_PROPERTY,
                    bits.as_ptr(),
                    4,
                    0,
                ))?;
                check(NCryptFinalizeKey(key.0, NCRYPT_SILENT_FLAG))?;
            } else {
                check(NCryptOpenKey(
                    provider.0,
                    &mut key.0,
                    name.as_ptr(),
                    0,
                    NCRYPT_SILENT_FLAG,
                ))?;
            }
        }
        Ok(key)
    }

    fn remove(mut self) {
        // NCryptDeleteKey frees the handle on success.
        if unsafe { NCryptDeleteKey(self.0, NCRYPT_SILENT_FLAG) } == 0 {
            self.0 = 0;
        }
    }

    fn apply(&self, input: &[u8], encrypt: bool) -> Result<Zeroizing<Vec<u8>>> {
        let padding = BCRYPT_OAEP_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
            ..Default::default()
        };
        let mut out = Zeroizing::new(vec![0u8; 256]);
        let mut written = 0;
        let operation = if encrypt {
            NCryptEncrypt
        } else {
            NCryptDecrypt
        };
        unsafe {
            check(operation(
                self.0,
                input.as_ptr(),
                input.len().try_into().map_err(|_| UNAVAILABLE)?,
                (&raw const padding).cast(),
                out.as_mut_ptr(),
                out.len() as u32,
                &mut written,
                NCRYPT_PAD_OAEP_FLAG | NCRYPT_SILENT_FLAG,
            ))?;
        }
        if written != if encrypt { 256 } else { 32 } {
            return Err(UNAVAILABLE);
        }
        out.truncate(written as usize);
        Ok(out)
    }
}

impl Device for Windows {
    fn protect(&self, bytes: &[u8]) -> Result<String> {
        let id = random_id()?.to_string();
        let mut secret = Zeroizing::new([0u8; 32]);
        getrandom::fill(secret.as_mut()).map_err(|_| UNAVAILABLE)?;
        let key = Handle::key(&id, true)?;
        let stage = || {
            let wrapped = STANDARD.encode(&*key.apply(secret.as_slice(), true)?);
            let password = Zeroizing::new(STANDARD.encode(&*secret));
            let body = local::seal(
                std::str::from_utf8(bytes).map_err(|_| UNAVAILABLE)?,
                &password,
            )
            .map_err(|_| UNAVAILABLE)?;
            let raw =
                serde_json::to_string(&Sealed { id, wrapped, body }).map_err(|_| UNAVAILABLE)?;
            // Verify that the persisted user key can reopen this enrollment.
            if self.recover(&raw)? != bytes {
                return Err(UNAVAILABLE);
            }
            Ok(raw)
        };
        let result = stage();
        if result.is_err() {
            key.remove();
        }
        result
    }

    fn recover(&self, blob: &str) -> Result<Vec<u8>> {
        let value: Sealed = serde_json::from_str(blob).map_err(|_| UNAVAILABLE)?;
        let wrapped = STANDARD.decode(value.wrapped).map_err(|_| UNAVAILABLE)?;
        if wrapped.len() != 256 {
            return Err(UNAVAILABLE);
        }
        let secret = Handle::key(&value.id, false)?.apply(&wrapped, false)?;
        let password = Zeroizing::new(STANDARD.encode(&*secret));
        let opened = local::open(&value.body, &password)
            .map_err(|_| UNAVAILABLE)?
            .ok_or(UNAVAILABLE)?;
        Ok(opened.as_bytes().to_vec())
    }

    fn forget(&self, blob: &str) {
        if let Ok(value) = serde_json::from_str::<Sealed>(blob) {
            if let Ok(key) = Handle::key(&value.id, false) {
                key.remove();
            }
        }
    }
}
