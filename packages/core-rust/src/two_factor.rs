//! The two-factor slot (kind 0x04): the vault key, wrapped under a key made from the master password
//! AND a second factor's 32-byte secret (a security key, this device, or a key file).
//!
//! This module is the only reader of the slot's bytes that matters: every app hands it the whole
//! payload. TypeScript parses one too (core's vault-format.ts), only to say what to ask for.
//!
//! payload: layout(1) kdf(1) factor(1) slotId(16) salt(16) n(2, BE) params(n)   <- the header
//!          verifier(32) wrapIv(12) wrappedVek(48) sealedIv(12) sealed(48)
//!
//! The header's hash is in every key, so a changed bit gives other keys rather than another meaning.
//! `sealed` holds the factor's secret under the vault key, which is what lets an open vault check or
//! change the master password without the factor.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use unicode_normalization::{char::is_public_assigned, UnicodeNormalization};
use zeroize::Zeroizing;

use crate::{
    aes_decrypt, aes_encrypt, compute_verifier, ct_eq, derive_kek, err, load_vek, random_bytes,
    with_vek, CryptoError, IV_LEN, KEY_LEN, SALT_LEN, SLOT_ID_LEN,
};
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

const LAYOUT: u8 = 1;
const KDF_ARGON2ID: u8 = 1;
const FACTOR_SECURITY_KEY: u8 = 1;
const FACTOR_DEVICE: u8 = 2;
const FACTOR_KEY_FILE: u8 = 3;
/// PIN, and "answers only where it was made". Any other bit is from a newer build.
const KNOWN_FLAGS: u8 = 0b11;

const PARAMS_AT: usize = 37;
const VERIFIER_LEN: usize = 32;
const SEALED_LEN: usize = KEY_LEN + 16;
const TAIL_LEN: usize = VERIFIER_LEN + IV_LEN + SEALED_LEN + IV_LEN + SEALED_LEN;
/// Constants of layout 1, not the container's magic and version, which they match today.
const VERIFIER_PREFIX: &[u8] = &[0x56, 0x4c, 0x54, 0x31, 0x02];

const KEK_INFO: &[u8] = b"bramble/two-factor/kek/v1\0";
const SEAL_INFO: &[u8] = b"bramble/two-factor/seal/v1\0";
const KEY_FILE_INFO: &[u8] = b"bramble/key-file/v1";

const KEY_FILE_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const KEY_FILE_LINE: &str = "bramble-key-";
const KEY_FILE_MAX: usize = 4096;

/// The start of the error for a master password a two-factor slot can't take.
const PASSWORD_UNSUPPORTED: &str = "TWO_FACTOR_PASSWORD_UNSUPPORTED";

type Key = Zeroizing<[u8; KEY_LEN]>;

struct Slot<'a> {
    factor: u8,
    header: &'a [u8],
    slot_id: &'a [u8],
    salt: &'a [u8],
    params: &'a [u8],
    verifier: &'a [u8],
    wrap_iv: [u8; IV_LEN],
    wrapped_vek: &'a [u8],
    sealed_iv: [u8; IV_LEN],
    sealed: &'a [u8],
}

/// A payload in the one layout and KDF this build knows, whatever its factor. A factor from a newer
/// build still has its fields where they are here, so its slot can be made again.
fn frame(payload: &[u8]) -> Option<Slot<'_>> {
    if payload.len() < PARAMS_AT + TAIL_LEN || payload[0] != LAYOUT || payload[1] != KDF_ARGON2ID {
        return None;
    }
    let n = usize::from(u16::from_be_bytes([payload[35], payload[36]]));
    if payload.len() != PARAMS_AT + n + TAIL_LEN {
        return None;
    }
    let (header, tail) = payload.split_at(PARAMS_AT + n);
    let (verifier, tail) = tail.split_at(VERIFIER_LEN);
    let (wrap_iv, tail) = tail.split_at(IV_LEN);
    let (wrapped_vek, tail) = tail.split_at(SEALED_LEN);
    let (sealed_iv, sealed) = tail.split_at(IV_LEN);
    Some(Slot {
        factor: header[2],
        slot_id: &header[3..19],
        salt: &header[19..35],
        params: &header[PARAMS_AT..],
        header,
        verifier,
        wrap_iv: wrap_iv.try_into().ok()?,
        wrapped_vek,
        sealed_iv: sealed_iv.try_into().ok()?,
        sealed,
    })
}

fn params_are_known(factor: u8, params: &[u8]) -> bool {
    match factor {
        FACTOR_DEVICE => params.len() == 16,
        FACTOR_KEY_FILE => {
            params.len() == 4 && params.iter().all(|c| KEY_FILE_ALPHABET.contains(c))
        }
        FACTOR_SECURITY_KEY => {
            // flags(1) prfSalt(32) rpIdLen(1) rpId credentialId(1..=1023)
            let Some(rp_len) = params.get(33).map(|n| usize::from(*n)) else {
                return false;
            };
            let Some(rest) = params.len().checked_sub(34 + rp_len) else {
                return false;
            };
            params[0] & !KNOWN_FLAGS == 0
                && (1..=1023).contains(&rest)
                && params[34..34 + rp_len].iter().all(u8::is_ascii_graphic)
        }
        _ => false,
    }
}

/// None for a slot this build can't open. It is kept as it is, never an error.
fn parse(payload: &[u8]) -> Option<Slot<'_>> {
    frame(payload).filter(|s| params_are_known(s.factor, s.params))
}

/// The password half. NFC here and nowhere else: the older slots take the password's bytes as typed,
/// and a vault whose password was first typed in another form must go on opening.
fn password_key(password: &str, salt: &[u8]) -> Result<Key, CryptoError> {
    let normal = Zeroizing::new(password.nfc().collect::<String>());
    derive_kek(&normal, salt)
}

/// A character this build's Unicode tables don't have could normalize another way in a later one,
/// and the password would stop matching. Private-use characters never normalize.
fn check_new_password(password: &str) -> Result<(), CryptoError> {
    let private_use = |c: char| matches!(c, '\u{e000}'..='\u{f8ff}' | '\u{f0000}'..='\u{10ffff}');
    if password
        .chars()
        .all(|c| is_public_assigned(c) || private_use(c))
    {
        return Ok(());
    }
    Err(err(format!(
        "{PASSWORD_UNSUPPORTED}: a character is newer than this version of Bramble"
    )))
}

fn expand(ikm: &[u8], label: &[u8], header: &[u8], out: &mut [u8]) -> Result<(), CryptoError> {
    let hash = Sha256::digest(header);
    Hkdf::<Sha256>::new(None, ikm)
        .expand_multi_info(&[label, &hash], out)
        .map_err(|e| err(format!("hkdf: {e}")))
}

struct SlotKeys(Zeroizing<[u8; 2 * KEY_LEN]>);

impl SlotKeys {
    fn new(password_key: &Key, secret: &Key, header: &[u8]) -> Result<Self, CryptoError> {
        let mut ikm = Zeroizing::new([0u8; 2 * KEY_LEN]);
        ikm[..KEY_LEN].copy_from_slice(password_key.as_slice());
        ikm[KEY_LEN..].copy_from_slice(secret.as_slice());
        let mut out = Zeroizing::new([0u8; 2 * KEY_LEN]);
        expand(ikm.as_slice(), KEK_INFO, header, out.as_mut_slice())?;
        Ok(Self(out))
    }

    fn verifier(&self, slot_id: &[u8]) -> Vec<u8> {
        compute_verifier(&self.0[..KEY_LEN], VERIFIER_PREFIX, slot_id)
    }

    fn wrap_key(&self) -> &[u8] {
        &self.0[KEY_LEN..]
    }
}

fn seal_key(vek: &[u8], header: &[u8]) -> Result<Key, CryptoError> {
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    expand(vek, SEAL_INFO, header, out.as_mut_slice())?;
    Ok(out)
}

fn key_from(bytes: &[u8]) -> Result<Key, CryptoError> {
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    if bytes.len() != KEY_LEN {
        return Err(err("a factor's secret must be 32 bytes"));
    }
    key.copy_from_slice(bytes);
    Ok(key)
}

fn b64_dec(s: &str) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    crate::b64_decode(s).map(Zeroizing::new)
}

/// The vault key, or None for a wrong password or a wrong factor. An error is a damaged slot: the
/// halves were right and the key inside still didn't open.
fn unwrap(
    password: &str,
    payload: &[u8],
    secret: &Key,
) -> Result<Option<Zeroizing<Vec<u8>>>, CryptoError> {
    let slot = parse(payload).ok_or_else(|| err("this build can't use that two-factor slot"))?;
    let keys = SlotKeys::new(&password_key(password, slot.salt)?, secret, slot.header)?;
    if !ct_eq(&keys.verifier(slot.slot_id), slot.verifier) {
        return Ok(None);
    }
    aes_decrypt(keys.wrap_key(), &slot.wrap_iv, slot.wrapped_vek)
        .map(Some)
        .map_err(|_| err("this two-factor slot is damaged"))
}

/// The factor's secret, from a slot the loaded vault key sealed. None when it didn't.
fn open_sealed(vek: &[u8], slot: &Slot) -> Option<Key> {
    let key = seal_key(vek, slot.header).ok()?;
    let secret = aes_decrypt(key.as_slice(), &slot.sealed_iv, slot.sealed).ok()?;
    key_from(&secret).ok()
}

struct NewSlot<'a> {
    factor: u8,
    params: &'a [u8],
    salt: &'a [u8; SALT_LEN],
    slot_id: [u8; SLOT_ID_LEN],
    wrap_iv: [u8; IV_LEN],
    sealed_iv: [u8; IV_LEN],
}

fn build(
    new: &NewSlot,
    password_key: &Key,
    secret: &Key,
    vek: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let n = u16::try_from(new.params.len()).map_err(|_| err("slot params are too long"))?;
    let mut out = Vec::with_capacity(PARAMS_AT + new.params.len() + TAIL_LEN);
    out.extend_from_slice(&[LAYOUT, KDF_ARGON2ID, new.factor]);
    out.extend_from_slice(&new.slot_id);
    out.extend_from_slice(new.salt);
    out.extend_from_slice(&n.to_be_bytes());
    out.extend_from_slice(new.params);

    let keys = SlotKeys::new(password_key, secret, &out)?;
    let sealed = aes_encrypt(
        seal_key(vek, &out)?.as_slice(),
        &new.sealed_iv,
        secret.as_slice(),
    )?;
    out.extend_from_slice(&keys.verifier(&new.slot_id));
    out.extend_from_slice(&new.wrap_iv);
    out.extend_from_slice(&aes_encrypt(keys.wrap_key(), &new.wrap_iv, vek)?);
    out.extend_from_slice(&new.sealed_iv);
    out.extend_from_slice(&sealed);
    Ok(out)
}

fn random<const N: usize>() -> Result<[u8; N], CryptoError> {
    let mut out = [0u8; N];
    random_bytes(&mut out)?;
    Ok(out)
}

/// The slots made again for `password`, all under one new salt, so an unlock runs Argon2 once however
/// many factors there are. None for a slot that can't be: another layout or KDF, or one this vault
/// key didn't seal.
fn rekey(
    vek: &[u8],
    payloads: &[Zeroizing<Vec<u8>>],
    password: &str,
) -> Result<Vec<Option<Vec<u8>>>, CryptoError> {
    check_new_password(password)?;
    let salt = random::<SALT_LEN>()?;
    let password_key = password_key(password, &salt)?;
    payloads
        .iter()
        .map(|payload| {
            let Some(slot) = frame(payload) else {
                return Ok(None);
            };
            let Some(secret) = open_sealed(vek, &slot) else {
                return Ok(None);
            };
            let new = NewSlot {
                factor: slot.factor,
                params: slot.params,
                salt: &salt,
                slot_id: random()?,
                wrap_iv: random()?,
                sealed_iv: random()?,
            };
            build(&new, &password_key, &secret, vek).map(Some)
        })
        .collect()
}

/// A second factor to make a slot for: a security key's or a key file's `params`, and its secret.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ffi", derive(uniffi::Record))]
pub struct NewFactor {
    pub factor: u8,
    pub params_b64: String,
    pub secret_b64: String,
}

/// One slot per factor for the open vault, all under one new salt. Not for this device's own
/// secret, which its caller must never hold.
fn make_core(
    vault: Option<&str>,
    password: &str,
    factors: &[NewFactor],
) -> Result<Vec<String>, CryptoError> {
    check_new_password(password)?;
    let salt = random::<SALT_LEN>()?;
    let password_key = password_key(password, &salt)?;
    let vek = with_vek(vault, key_from)?;
    factors
        .iter()
        .map(|f| {
            let params = b64_dec(&f.params_b64)?;
            if f.factor == FACTOR_DEVICE || !params_are_known(f.factor, &params) {
                return Err(err("not a second factor a slot can be made for"));
            }
            let new = NewSlot {
                factor: f.factor,
                params: &params,
                salt: &salt,
                slot_id: random()?,
                wrap_iv: random()?,
                sealed_iv: random()?,
            };
            let secret = key_from(&b64_dec(&f.secret_b64)?)?;
            Ok(B64.encode(build(&new, &password_key, &secret, vek.as_slice())?))
        })
        .collect()
}

/// How a file opens when it takes both halves: the whole slot, and the factor's secret.
#[derive(Serialize, Deserialize, Clone)]
#[cfg_attr(feature = "ffi", derive(uniffi::Record))]
pub struct TwoFactorOpen {
    pub payload: String,
    pub secret: String,
}

impl TwoFactorOpen {
    /// The key the file's slot guards, without touching the open vault's.
    pub(crate) fn unwrap(&self, password: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CryptoError> {
        let secret = key_from(&b64_dec(&self.secret)?)?;
        unwrap(password, &b64_dec(&self.payload)?, &secret)
    }
}

/// Unlock with both halves. False, with nothing changed, for a wrong password or a wrong factor.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
#[cfg_attr(feature = "ffi", uniffi::export(default(vault = None)))]
pub fn two_factor_unlock(
    password: String,
    payload_b64: String,
    secret_b64: String,
    vault: Option<String>,
) -> Result<bool, CryptoError> {
    let open = TwoFactorOpen {
        payload: payload_b64,
        secret: secret_b64,
    };
    match open.unwrap(&password)? {
        Some(vek) => load_vek(vault.as_deref(), &vek).map(|()| true),
        None => Ok(false),
    }
}

/// With the vault open: whether `password` is the slot's, without its factor. None when this vault
/// key didn't seal the slot, or this build can't use it.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
#[cfg_attr(feature = "ffi", uniffi::export(default(vault = None)))]
pub fn two_factor_password_matches(
    password: String,
    payload_b64: String,
    vault: Option<String>,
) -> Result<Option<bool>, CryptoError> {
    let payload = b64_dec(&payload_b64)?;
    let Some(slot) = frame(&payload) else {
        return Ok(None);
    };
    let Some(secret) = with_vek(vault.as_deref(), |vek| Ok(open_sealed(vek, &slot)))? else {
        return Ok(None);
    };
    let keys = SlotKeys::new(&password_key(&password, slot.salt)?, &secret, slot.header)?;
    Ok(Some(ct_eq(&keys.verifier(slot.slot_id), slot.verifier)))
}

fn rekey_core(
    vault: Option<&str>,
    password: &str,
    payloads_b64: &[String],
) -> Result<Vec<Option<String>>, CryptoError> {
    let payloads = payloads_b64
        .iter()
        .map(|p| b64_dec(p))
        .collect::<Result<Vec<_>, _>>()?;
    let vek = with_vek(vault, key_from)?;
    let made = rekey(vek.as_slice(), &payloads, password)?;
    Ok(made.into_iter().map(|p| p.map(|p| B64.encode(p))).collect())
}

/// What a key file, its QR code or its code as typed turned out to be.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ffi", derive(uniffi::Record))]
pub struct KeyFile {
    /// `ok`, `newer` (a kind of key file from a newer build) or `not-a-key-file`, which a mistyped
    /// code is too.
    pub found: String,
    /// Which key file: a slot's `params`. Empty unless `ok`.
    pub key_id: String,
    /// The factor's secret, base64. Empty unless `ok`.
    pub secret: String,
}

impl KeyFile {
    fn without_key(found: &str) -> Self {
        Self {
            found: found.into(),
            key_id: String::new(),
            secret: String::new(),
        }
    }
}

fn key_file_check(first30: &[u8]) -> [u8; 2] {
    let d = Sha256::digest(first30);
    [
        KEY_FILE_ALPHABET[usize::from(d[0] >> 3)],
        KEY_FILE_ALPHABET[usize::from((d[0] & 7) << 2 | d[1] >> 6)],
    ]
}

/// The code's 32 characters from however it was typed, or None. ASCII rules only: Unicode's uppercase
/// would turn one character into two.
fn key_file_code(typed: &str) -> Option<Zeroizing<Vec<u8>>> {
    let mut code = Zeroizing::new(Vec::with_capacity(32));
    for c in typed.bytes().filter(|c| !matches!(c, b' ' | b'-')) {
        let c = match c.to_ascii_uppercase() {
            b'O' => b'0',
            b'I' | b'L' => b'1',
            c => c,
        };
        if code.len() == 32 || !KEY_FILE_ALPHABET.contains(&c) {
            return None;
        }
        code.push(c);
    }
    (code.len() == 32 && key_file_check(&code[..30]) == code[30..]).then_some(code)
}

/// Read a key file's text: its `bramble-key-1` line, the QR code's text (the same line), or a code
/// on its own.
fn read_key_file(text: &str) -> Result<KeyFile, CryptoError> {
    if text.len() > KEY_FILE_MAX {
        return Ok(KeyFile::without_key("not-a-key-file"));
    }
    let text = text.trim_start_matches('\u{feff}');
    let mut newer = false;
    let mut typed = text.trim();
    for line in text.lines().map(str::trim) {
        let Some(rest) = line.strip_prefix(KEY_FILE_LINE) else {
            continue;
        };
        if let Some(code) = rest.strip_prefix("1 ") {
            newer = false;
            typed = code;
            break;
        }
        newer |= rest
            .split(' ')
            .next()
            .is_some_and(|v| v.parse::<u32>().is_ok_and(|v| v > 1));
    }
    if newer {
        return Ok(KeyFile::without_key("newer"));
    }
    let Some(code) = key_file_code(typed) else {
        return Ok(KeyFile::without_key("not-a-key-file"));
    };
    let mut secret = Zeroizing::new([0u8; KEY_LEN]);
    Hkdf::<Sha256>::new(None, &code[4..30])
        .expand(KEY_FILE_INFO, secret.as_mut_slice())
        .map_err(|e| err(format!("hkdf: {e}")))?;
    Ok(KeyFile {
        found: "ok".into(),
        key_id: String::from_utf8_lossy(&code[..4]).into_owned(),
        secret: B64.encode(secret.as_slice()),
    })
}

/// Make every slot again for a new master password; see `rekey`.
#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn two_factor_rekey(
    password: String,
    payloads_b64: Vec<String>,
    vault: Option<String>,
) -> Result<JsValue, CryptoError> {
    // json_compatible: None must reach JS as null, not undefined.
    rekey_core(vault.as_deref(), &password, &payloads_b64)?
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|e| err(format!("serialize: {e}")))
}

/// Make the slots for these second factors; see `make_core`.
#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn two_factor_make(
    password: String,
    factors: JsValue,
    vault: Option<String>,
) -> Result<Vec<String>, CryptoError> {
    let factors: Vec<NewFactor> =
        serde_wasm_bindgen::from_value(factors).map_err(|e| err(format!("deserialize: {e}")))?;
    make_core(vault.as_deref(), &password, &factors)
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn two_factor_key_file(text: String) -> Result<JsValue, CryptoError> {
    serde_wasm_bindgen::to_value(&read_key_file(&text)?).map_err(|e| err(format!("serialize: {e}")))
}

/// Make every slot again for a new master password; see `rekey`.
#[cfg(any(feature = "ffi", feature = "native"))]
#[cfg_attr(feature = "ffi", uniffi::export(default(vault = None)))]
pub fn two_factor_rekey(
    password: String,
    payloads_b64: Vec<String>,
    vault: Option<String>,
) -> Result<Vec<Option<String>>, CryptoError> {
    rekey_core(vault.as_deref(), &password, &payloads_b64)
}

/// Make the slots for these second factors; see `make_core`.
#[cfg(any(feature = "ffi", feature = "native"))]
#[cfg_attr(feature = "ffi", uniffi::export(default(vault = None)))]
pub fn two_factor_make(
    password: String,
    factors: Vec<NewFactor>,
    vault: Option<String>,
) -> Result<Vec<String>, CryptoError> {
    make_core(vault.as_deref(), &password, &factors)
}

#[cfg(any(feature = "ffi", feature = "native"))]
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn two_factor_key_file(text: String) -> Result<KeyFile, CryptoError> {
    read_key_file(&text)
}

#[cfg(test)]
mod tests;
