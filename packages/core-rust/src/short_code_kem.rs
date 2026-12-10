//! The short code's ML-KEM-768 seal, keyed like CPace by the courier's Noise session. The joiner
//! makes a key pair on the completed session and sends the encapsulation key; the inviter
//! encapsulates to it and seals the full pairing code under a key from the shared secret and the
//! session's handshake hash. The decapsulation key, the shared secret and the seal key never leave
//! this module. See docs/post-quantum.md, "Phase 1: the short-code courier".

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use hkdf::Hkdf;
use libcrux_ml_kem::mlkem768::{
    portable, MlKem768Ciphertext, MlKem768PrivateKey, MlKem768PublicKey,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::handshake::handshake_hash_bytes;
use crate::pake::{now_ms, MAX_AGE_MS};
use crate::{aes_decrypt, aes_encrypt, random_bytes, CryptoError, IV_LEN};
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

const SEAL_INFO: &[u8] = b"bramble/short-code/seal/v1";
/// Each seal key comes from a fresh encapsulation and seals once, so one fixed nonce is safe.
const NONCE: [u8; IV_LEN] = [0; IV_LEN];

struct Key {
    at_ms: u64,
    /// Held as is: libcrux-ml-kem 0.0.13 zeroizes a private key in its Drop.
    dk: MlKem768PrivateKey,
    ek: MlKem768PublicKey,
}

// A libcrux without that Drop fails the build here.
const _: () = assert!(std::mem::needs_drop::<MlKem768PrivateKey>());

fn keys() -> &'static Mutex<HashMap<u32, Key>> {
    static KEYS: OnceLock<Mutex<HashMap<u32, Key>>> = OnceLock::new();
    KEYS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn purge(keys: &mut HashMap<u32, Key>) {
    let now = now_ms();
    keys.retain(|_, k| now.saturating_sub(k.at_ms) < MAX_AGE_MS);
}

/// Drop a session's key. Called when the session closes or is evicted.
pub(crate) fn forget(session_id: u32) {
    keys().lock().unwrap().remove(&session_id);
}

#[cfg(test)]
pub(crate) fn holds_key(session_id: u32) -> bool {
    keys().lock().unwrap().contains_key(&session_id)
}

fn ce(msg: impl Into<String>) -> CryptoError {
    CryptoError::Crypto { msg: msg.into() }
}

fn session_hash(session_id: u32) -> Result<Vec<u8>, CryptoError> {
    handshake_hash_bytes(session_id).map_err(|_| ce("short code: handshake not complete"))
}

fn seal_key(hh: &[u8], ss: &[u8], ek: &[u8], ct: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut info = SEAL_INFO.to_vec();
    info.extend_from_slice(&Sha256::new().chain_update(ek).chain_update(ct).finalize());
    let mut key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(hh), ss)
        .expand(&info, &mut key[..])
        .expect("32 bytes is a valid HKDF-SHA256 length");
    key
}

#[derive(Serialize)]
#[cfg_attr(feature = "ffi", derive(uniffi::Record))]
pub struct KemSeal {
    pub kem: String,
    pub sealed: String,
}

fn seal_core(session_id: u32, ek_b64: &str, plaintext: &str) -> Result<KemSeal, CryptoError> {
    let hh = session_hash(session_id)?;
    let bad_key = || ce("short code: bad key");
    let ek = B64.decode(ek_b64).map_err(|_| bad_key())?;
    let ek = MlKem768PublicKey::try_from(ek.as_slice()).map_err(|_| bad_key())?;
    if !portable::validate_public_key(&ek) {
        return Err(bad_key());
    }
    let mut seed = Zeroizing::new([0u8; 32]);
    random_bytes(&mut seed[..])?;
    let (ct, ss) = portable::encapsulate(&ek, *seed);
    let ss = Zeroizing::new(ss);
    let key = seal_key(&hh, &ss[..], ek.as_slice(), ct.as_slice());
    let sealed = aes_encrypt(&key[..], &NONCE, plaintext.as_bytes())?;
    Ok(KemSeal {
        kem: B64.encode(ct.as_slice()),
        sealed: B64.encode(sealed),
    })
}

fn open_core(
    session_id: u32,
    kem_b64: &str,
    sealed_b64: &str,
) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let key = {
        let mut keys = keys().lock().unwrap();
        purge(&mut keys);
        keys.remove(&session_id)
    }
    .ok_or_else(|| ce("short code: no key"))?;
    let hh = session_hash(session_id)?;
    let refused = || ce("short code: seal does not open");
    let ct = B64.decode(kem_b64).map_err(|_| refused())?;
    let ct = MlKem768Ciphertext::try_from(ct.as_slice()).map_err(|_| refused())?;
    let sealed = B64.decode(sealed_b64).map_err(|_| refused())?;
    let ss = Zeroizing::new(portable::decapsulate(&key.dk, &ct));
    let seal_key = seal_key(&hh, &ss[..], key.ek.as_slice(), ct.as_slice());
    aes_decrypt(&seal_key[..], &NONCE, &sealed).map_err(|_| refused())
}

// ---- exports ----

/// Make this session's key pair, on a completed courier session. Returns the encapsulation key
/// (base64); the decapsulation key stays here for `short_code_kem_open`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn short_code_kem_keypair(session_id: u32) -> Result<String, CryptoError> {
    session_hash(session_id)?;
    let mut seed = Zeroizing::new([0u8; 64]);
    random_bytes(&mut seed[..])?;
    let (dk, ek) = portable::generate_key_pair(*seed).into_parts();
    let encoded = B64.encode(ek.as_slice());
    let mut keys = keys().lock().unwrap();
    purge(&mut keys);
    keys.insert(
        session_id,
        Key {
            at_ms: now_ms(),
            dk,
            ek,
        },
    );
    Ok(encoded)
}

/// Seal `plaintext` to the peer's encapsulation key on a completed courier session. Returns the
/// KEM ciphertext and the sealed text, both base64.
#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn short_code_kem_seal(
    session_id: u32,
    ek_b64: String,
    plaintext: String,
) -> Result<JsValue, CryptoError> {
    let plaintext = Zeroizing::new(plaintext);
    serde_wasm_bindgen::to_value(&seal_core(session_id, &ek_b64, &plaintext)?)
        .map_err(|e| ce(format!("serialize: {e}")))
}

#[cfg(any(feature = "ffi", feature = "native"))]
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn short_code_kem_seal(
    session_id: u32,
    ek_b64: String,
    plaintext: String,
) -> Result<KemSeal, CryptoError> {
    let plaintext = Zeroizing::new(plaintext);
    seal_core(session_id, &ek_b64, &plaintext)
}

/// Open the peer's seal with this session's decapsulation key, which goes whatever the outcome.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn short_code_kem_open(
    session_id: u32,
    kem_b64: String,
    sealed_b64: String,
) -> Result<String, CryptoError> {
    let plain = open_core(session_id, &kem_b64, &sealed_b64)?;
    std::str::from_utf8(&plain)
        .map(str::to_owned)
        .map_err(|_| ce("short code: seal does not open"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handshake::{close, enroll_pair, enroll_start_initiator, gen_keypair};

    fn pair() -> (u32, u32) {
        let ((joiner, _), (inviter, _)) = enroll_pair();
        (joiner, inviter)
    }

    fn seal(session_id: u32, ek: &str) -> KemSeal {
        seal_core(session_id, ek, "full code").unwrap()
    }

    fn err<T>(r: Result<T, CryptoError>) -> String {
        match r {
            Ok(_) => panic!("expected an error"),
            Err(e) => e.to_string(),
        }
    }

    fn flip(b64: &str, at: usize) -> String {
        let mut bytes = B64.decode(b64).unwrap();
        bytes[at] ^= 1;
        B64.encode(bytes)
    }

    // Computed independently (Python hashlib/hmac): HKDF-SHA256 with the handshake hash as salt.
    #[test]
    fn seal_key_known_answer() {
        let hh: Vec<u8> = (0u8..32).collect();
        let ss: Vec<u8> = (32u8..64).collect();
        let key = seal_key(&hh, &ss, &[1u8; 1184], &[2u8; 1088]);
        assert_eq!(
            B64.encode(&key[..]),
            B64.encode([
                0xd0, 0x88, 0x11, 0xb1, 0xe7, 0x9c, 0xfb, 0xdd, 0x8b, 0x95, 0x1d, 0x1e, 0xee, 0x84,
                0xdf, 0xb5, 0x1d, 0x94, 0x9b, 0xad, 0x31, 0x37, 0x93, 0x12, 0x6f, 0xcc, 0x89, 0x86,
                0xf8, 0xb4, 0xeb, 0x8a,
            ])
        );
    }

    #[test]
    fn seal_then_open_round_trips() {
        let (j, i) = pair();
        let s = seal(i, &short_code_kem_keypair(j).unwrap());
        assert_eq!(
            short_code_kem_open(j, s.kem, s.sealed).unwrap(),
            "full code"
        );
    }

    #[test]
    fn wire_sizes_are_ml_kem_768() {
        let (j, i) = pair();
        let ek = short_code_kem_keypair(j).unwrap();
        let s = seal(i, &ek);
        assert_eq!(B64.decode(ek).unwrap().len(), 1184);
        assert_eq!(B64.decode(s.kem).unwrap().len(), 1088);
    }

    #[test]
    fn a_tampered_ciphertext_does_not_open() {
        let (j, i) = pair();
        let s = seal(i, &short_code_kem_keypair(j).unwrap());
        assert_eq!(
            err(short_code_kem_open(j, flip(&s.kem, 0), s.sealed)),
            "short code: seal does not open"
        );
    }

    #[test]
    fn a_tampered_seal_does_not_open() {
        let (j, i) = pair();
        let s = seal(i, &short_code_kem_keypair(j).unwrap());
        assert_eq!(
            err(short_code_kem_open(j, s.kem, flip(&s.sealed, 0))),
            "short code: seal does not open"
        );
    }

    #[test]
    fn seal_refuses_a_malformed_key() {
        let (_, i) = pair();
        for bad in [
            B64.encode([1u8; 1183]),
            B64.encode([0xFFu8; 1184]),
            "not base64".into(),
        ] {
            assert_eq!(err(seal_core(i, &bad, "full code")), "short code: bad key");
        }
    }

    #[test]
    fn keypair_needs_a_completed_session() {
        let (j_priv, _) = gen_keypair().unwrap();
        let (j, _) = enroll_start_initiator(&j_priv, &[7u8; 32]).unwrap();
        assert_eq!(
            err(short_code_kem_keypair(j)),
            "short code: handshake not complete"
        );
        assert_eq!(
            err(short_code_kem_keypair(9_999_999)),
            "short code: handshake not complete"
        );
        let (k, i) = pair();
        let ek = short_code_kem_keypair(k).unwrap();
        assert_eq!(
            err(seal_core(j, &ek, "full code")),
            "short code: handshake not complete"
        );
        let s = seal(i, &ek);
        close(j);
        assert_eq!(
            err(short_code_kem_open(j, s.kem, s.sealed)),
            "short code: no key"
        );
    }

    #[test]
    fn the_key_opens_once() {
        let (j, i) = pair();
        let s = seal(i, &short_code_kem_keypair(j).unwrap());
        assert_eq!(
            short_code_kem_open(j, s.kem.clone(), s.sealed.clone()).unwrap(),
            "full code"
        );
        assert_eq!(
            err(short_code_kem_open(j, s.kem, s.sealed)),
            "short code: no key"
        );

        let (j, i) = pair();
        let s = seal(i, &short_code_kem_keypair(j).unwrap());
        assert!(short_code_kem_open(j, s.kem.clone(), flip(&s.sealed, 0)).is_err());
        assert_eq!(
            err(short_code_kem_open(j, s.kem, s.sealed)),
            "short code: no key"
        );
    }

    #[test]
    fn closing_the_session_drops_the_key() {
        let (j, _) = pair();
        short_code_kem_keypair(j).unwrap();
        assert!(holds_key(j));
        close(j);
        assert!(!holds_key(j));
    }

    #[test]
    fn old_keys_are_purged() {
        let (j, i) = pair();
        let s = seal(i, &short_code_kem_keypair(j).unwrap());
        keys().lock().unwrap().get_mut(&j).unwrap().at_ms = 0;
        assert_eq!(
            err(short_code_kem_open(j, s.kem, s.sealed)),
            "short code: no key"
        );

        let (j, i) = pair();
        let s = seal(i, &short_code_kem_keypair(j).unwrap());
        keys().lock().unwrap().get_mut(&j).unwrap().at_ms = now_ms() - MAX_AGE_MS + 60_000;
        assert_eq!(
            short_code_kem_open(j, s.kem, s.sealed).unwrap(),
            "full code"
        );
    }

    #[test]
    fn another_session_cannot_open() {
        let (j, i) = pair();
        let (k, l) = pair();
        let ek = short_code_kem_keypair(j).unwrap();
        short_code_kem_keypair(k).unwrap();
        let s = seal(i, &ek);
        assert_eq!(
            err(short_code_kem_open(k, s.kem.clone(), s.sealed.clone())),
            "short code: seal does not open"
        );
        let elsewhere = seal(l, &ek);
        assert_eq!(
            err(short_code_kem_open(j, elsewhere.kem, elsewhere.sealed)),
            "short code: seal does not open"
        );
    }
}
