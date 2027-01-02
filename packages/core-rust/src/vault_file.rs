//! Reads a vault file (VLT1) for native code that opens one without the webview: Android's autofill
//! service. Read-only: `@core`'s vault-format.ts does all the writing. See docs/vault-format.md.
//!
//! Looser than the TypeScript on purpose. Only the first password slot is read, so a broken slot of
//! another kind doesn't keep autofill from the vault. vault-format.vectors.json holds those cases
//! under `except.android`.

use crate::CryptoError;

const MAGIC: &[u8] = b"VLT1";
const VERSION: u8 = 0x02;
const MAX_SLOTS: u8 = 16;
const SLOT_KIND_PASSWORD: u8 = 0x01;

const LEN_IV: usize = 12;
const LEN_SLOT_ID: usize = 16;
const LEN_SALT: usize = 16;
const LEN_VERIFIER: usize = 32;
/// The 32-byte VEK and its GCM tag.
const LEN_WRAPPED_VEK: usize = 48;

/// The first master-password slot: the Argon2id inputs plus the wrapped VEK.
#[cfg_attr(feature = "ffi", derive(uniffi::Record))]
#[derive(Debug, PartialEq)]
pub struct VaultFilePasswordSlot {
    pub slot_id: Vec<u8>,
    pub salt: Vec<u8>,
    pub verifier: Vec<u8>,
    pub wrap_iv: Vec<u8>,
    pub wrapped_vek: Vec<u8>,
}

#[cfg_attr(feature = "ffi", derive(uniffi::Record))]
#[derive(Debug, PartialEq)]
pub struct VaultFile {
    pub password_slot: Option<VaultFilePasswordSlot>,
    pub entries_iv: Vec<u8>,
    /// Where the entries ciphertext starts; it runs to the end of the file. An offset because the
    /// binding copies a returned `Vec<u8>` one byte at a time, 34 ms for a 5 MB vault.
    pub entries_start: u32,
}

/// Decode a vault file. Nothing in it is decrypted.
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn read_vault_file(bytes: &[u8]) -> Result<VaultFile, CryptoError> {
    let mut rest = bytes;
    if take(&mut rest, MAGIC.len(), "magic")? != MAGIC {
        return Err(bad("invalid vault magic bytes (not a VLT1 file)"));
    }
    let version = take(&mut rest, 1, "version")?[0];
    if version != VERSION {
        return Err(bad(&format!(
            "unsupported vault version: {version} (expected {VERSION})"
        )));
    }
    let slot_count = take(&mut rest, 1, "slot count")?[0];
    if !(1..=MAX_SLOTS).contains(&slot_count) {
        return Err(bad(&format!(
            "vault has {slot_count} slots (max {MAX_SLOTS})"
        )));
    }

    let mut password_slot = None;
    for _ in 0..slot_count {
        let head = take(&mut rest, 3, "slot header")?;
        let len = u16::from_be_bytes([head[1], head[2]]);
        let payload = take(&mut rest, len.into(), "slot payload")?;
        if head[0] == SLOT_KIND_PASSWORD && password_slot.is_none() {
            password_slot = Some(read_password_slot(payload)?);
        }
    }

    Ok(VaultFile {
        password_slot,
        entries_iv: take(&mut rest, LEN_IV, "entries IV")?.to_vec(),
        // Small: at most 16 slots of 64 KB come before it.
        entries_start: (bytes.len() - rest.len()) as u32,
    })
}

/// Bytes past the last field are ignored.
fn read_password_slot(mut payload: &[u8]) -> Result<VaultFilePasswordSlot, CryptoError> {
    let mut field = |len| take(&mut payload, len, "password slot").map(<[u8]>::to_vec);
    Ok(VaultFilePasswordSlot {
        slot_id: field(LEN_SLOT_ID)?,
        salt: field(LEN_SALT)?,
        verifier: field(LEN_VERIFIER)?,
        wrap_iv: field(LEN_IV)?,
        wrapped_vek: field(LEN_WRAPPED_VEK)?,
    })
}

/// The next `len` bytes, or an error when the file ends before them.
fn take<'a>(rest: &mut &'a [u8], len: usize, what: &str) -> Result<&'a [u8], CryptoError> {
    let (head, tail) = rest
        .split_at_checked(len)
        .ok_or_else(|| bad(&format!("vault file cut short ({what})")))?;
    *rest = tail;
    Ok(head)
}

fn bad(msg: &str) -> CryptoError {
    CryptoError::Crypto { msg: msg.into() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as B64, Engine};
    use serde_json::Value;

    const VECTORS: &str = include_str!("../../core/src/vault-format.vectors.json");

    fn cases() -> Vec<Value> {
        let v: Value = serde_json::from_str(VECTORS).unwrap();
        v["cases"].as_array().unwrap().clone()
    }

    fn bytes(v: &Value) -> Vec<u8> {
        B64.decode(v.as_str().unwrap()).unwrap()
    }

    fn file(name: &str) -> Vec<u8> {
        let case = cases().into_iter().find(|c| c["name"] == name).unwrap();
        bytes(&case["file"])
    }

    /// A file as Android sees it: what was read, and the ciphertext the offset points at.
    fn read(file: &[u8]) -> Option<(VaultFile, Vec<u8>)> {
        let v = read_vault_file(file).ok()?;
        let ciphertext = file[v.entries_start as usize..].to_vec();
        Some((v, ciphertext))
    }

    /// What Android gives for a case: its own entry under `except` where it has one.
    fn expected(case: &Value) -> Option<(VaultFile, Vec<u8>)> {
        let reads = case["except"].get("android").unwrap_or(&case["reads"]);
        if reads.is_null() {
            return None;
        }
        let slots = reads["slots"].as_array().unwrap();
        let ciphertext = bytes(&reads["entriesCiphertext"]);
        let file = VaultFile {
            password_slot: slots
                .iter()
                .find(|s| s["kind"] == 1)
                .map(|s| VaultFilePasswordSlot {
                    slot_id: bytes(&s["slotId"]),
                    salt: bytes(&s["salt"]),
                    verifier: bytes(&s["verifier"]),
                    wrap_iv: bytes(&s["wrapIv"]),
                    wrapped_vek: bytes(&s["wrappedVek"]),
                }),
            entries_iv: bytes(&reads["entriesIv"]),
            entries_start: (bytes(&case["file"]).len() - ciphertext.len()) as u32,
        };
        Some((file, ciphertext))
    }

    #[test]
    fn reads_the_shared_cases() {
        let cases = cases();
        assert!(!cases.is_empty());
        for case in &cases {
            let got = read(&bytes(&case["file"]));
            assert_eq!(got, expected(case), "{}", case["name"]);
        }
    }

    const FOUR_SLOTS: &str = "password, security key, recovery and two-factor slots";

    /// Where each slot's record starts, and where the entries IV does.
    fn offsets(file: &[u8]) -> (Vec<usize>, usize) {
        let mut at = 6;
        let mut slots = Vec::new();
        for _ in 0..file[5] {
            slots.push(at);
            at += 3 + usize::from(u16::from_be_bytes([file[at + 1], file[at + 2]]));
        }
        (slots, at)
    }

    #[test]
    fn a_file_cut_anywhere_before_its_entries_is_an_error() {
        let whole = file(FOUR_SLOTS);
        let entries = offsets(&whole).1 + LEN_IV;
        assert!(entries < whole.len());
        for end in 0..whole.len() {
            match read_vault_file(&whole[..end]) {
                Ok(v) => {
                    assert!(end >= entries, "read a file cut at {end}");
                    assert_eq!(v.entries_start as usize, entries);
                }
                Err(_) => assert!(end < entries, "refused a file cut at {end}"),
            }
        }
    }

    #[test]
    fn no_length_or_count_reads_past_the_file() {
        let whole = file(FOUR_SLOTS);
        let (slots, _) = offsets(&whole);
        let spots = slots.iter().flat_map(|at| [at + 1, at + 2]).chain([5]);
        for at in spots {
            for value in 0..=u8::MAX {
                let mut changed = whole.clone();
                changed[at] = value;
                if let Ok(v) = read_vault_file(&changed) {
                    assert_eq!(v.entries_iv.len(), LEN_IV);
                    assert!(v.entries_start as usize <= whole.len());
                }
            }
        }
        // The longest payload a slot can name, in a file that ends there.
        let mut short = whole[..slots[0] + 3].to_vec();
        short[slots[0] + 1..].fill(0xff);
        assert!(read_vault_file(&short).is_err());
    }
}
