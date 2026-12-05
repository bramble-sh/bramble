//! CPace (draft-irtf-cfrg-cpace-21, ristretto255 + SHA-512) for pairing. The joiner and the inviter
//! prove they typed the same master password inside the enrollment's Noise session, keyed by its
//! session id: the session's handshake hash is CPace's sid and the peer's static comes from it.
//! An attacker on either side gets one guess per attempt and nothing to test offline. Tags are made
//! and checked here; K, ISK and the expected peer tag never leave this module. See
//! docs/p2p-sync-revocation-hardening.md, "Pairing proves the password".

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use curve25519_dalek::ristretto::{CompressedRistretto, RistrettoPoint};
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity;
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256, Sha512};
use zeroize::{Zeroize, Zeroizing};

use crate::handshake::{handshake_hash_bytes, remote_static};
use crate::CryptoError;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

const DSI: &[u8] = b"CPaceRistretto255";
const ISK_DSI: &[u8] = b"CPaceRistretto255_ISK";
const S_IN_BYTES: usize = 128;
const PRS_INFO: &[u8] = b"bramble/pairing-pake/v1";
/// No exchange outlives this, whether or not its session was ever closed: every start, finish and
/// verify drops the older ones first.
const MAX_AGE_MS: u64 = 10 * 60 * 1000;

type HmacSha512 = Hmac<Sha512>;

// ---- CPace (draft-21), pure ----

fn prepend_len(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 2);
    let mut n = data.len();
    loop {
        let low = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            out.push(low);
            break;
        }
        out.push(low | 0x80);
    }
    out.extend_from_slice(data);
    out
}

fn lv_cat(parts: &[&[u8]]) -> Vec<u8> {
    parts.iter().flat_map(|p| prepend_len(p)).collect()
}

fn generator_string(prs: &[u8], ci: &[u8], sid: &[u8]) -> Vec<u8> {
    let used = 1 + prepend_len(prs).len() + prepend_len(DSI).len();
    let zpad = vec![0u8; S_IN_BYTES.saturating_sub(used)];
    lv_cat(&[DSI, prs, &zpad, ci, sid])
}

fn calculate_generator(prs: &[u8], ci: &[u8], sid: &[u8]) -> RistrettoPoint {
    let gen = Zeroizing::new(generator_string(prs, ci, sid));
    let mut hash: [u8; 64] = Sha512::digest(&gen[..]).into();
    let g = RistrettoPoint::from_uniform_bytes(&hash);
    hash.zeroize();
    g
}

fn sample_scalar() -> Result<Scalar, CryptoError> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut bytes[..]).map_err(|e| ce(format!("rng: {e}")))?;
    bytes[31] &= 0x0f;
    Ok(Scalar::from_bytes_mod_order(*bytes))
}

/// `y * X`, or None when X doesn't decode or the result is the identity (draft 7.2: abort).
fn scalar_mult_vfy(y: &Scalar, x: &[u8]) -> Option<Zeroizing<[u8; 32]>> {
    let point = CompressedRistretto::from_slice(x).ok()?.decompress()?;
    let mut k = y * point;
    let out = (!k.is_identity()).then(|| Zeroizing::new(k.compress().to_bytes()));
    k.zeroize();
    out
}

fn isk(sid: &[u8], k: &[u8], ya: &[u8], ada: &[u8], yb: &[u8], adb: &[u8]) -> Zeroizing<[u8; 64]> {
    let mut h = Sha512::new();
    h.update(Zeroizing::new(lv_cat(&[ISK_DSI, sid, k])).as_slice());
    h.update(lv_cat(&[ya, ada]));
    h.update(lv_cat(&[yb, adb]));
    Zeroizing::new(h.finalize().into())
}

/// Draft 10.4: `mac_key = H(b"CPaceMac" || sid || ISK)`.
fn mac_key(sid: &[u8], isk: &[u8]) -> Zeroizing<[u8; 64]> {
    let mut h = Sha512::new();
    h.update(b"CPaceMac");
    h.update(sid);
    h.update(isk);
    Zeroizing::new(h.finalize().into())
}

fn tag_mac(key: &[u8], y: &[u8], ad: &[u8]) -> HmacSha512 {
    let mut mac = <HmacSha512 as KeyInit>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(&lv_cat(&[y, ad]));
    mac
}

/// The initiator's and the responder's confirmation tags (draft 10.4), from the pieces the exchange
/// uses, for the known-answer test.
#[cfg(test)]
fn confirm_tags(
    sid: &[u8],
    isk: &[u8],
    ya: &[u8],
    ada: &[u8],
    yb: &[u8],
    adb: &[u8],
) -> ([u8; 64], [u8; 64]) {
    let key = mac_key(sid, isk);
    let ta = tag_mac(&key[..], ya, ada).finalize().into_bytes().into();
    let tb = tag_mac(&key[..], yb, adb).finalize().into_bytes().into();
    (ta, tb)
}

fn prs_from_kek(kek: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut prs = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, kek)
        .expand(PRS_INFO, &mut prs[..])
        .expect("32 bytes is a valid HKDF-SHA256 length");
    prs
}

// ---- exchange state, keyed by Noise session id ----

struct Started {
    y: Scalar,
    own: [u8; 32],
    initiator: bool,
    sid: Vec<u8>,
}

impl Drop for Started {
    fn drop(&mut self) {
        self.y.zeroize();
    }
}

struct Finished {
    mac_key: Zeroizing<[u8; 64]>,
    peer: [u8; 32],
}

enum State {
    /// Claimed before the Argon2id run, so two starts on one session can't both proceed.
    Reserved,
    Started(Started),
    Finished(Finished),
}

struct Entry {
    at_ms: u64,
    state: State,
}

fn registry() -> &'static Mutex<HashMap<u32, Entry>> {
    static REG: OnceLock<Mutex<HashMap<u32, Entry>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

fn purge(entries: &mut HashMap<u32, Entry>, now_ms: u64, max_age_ms: u64) {
    entries.retain(|_, e| now_ms.saturating_sub(e.at_ms) < max_age_ms);
}

#[cfg(all(target_arch = "wasm32", feature = "wasm"))]
fn now_ms() -> u64 {
    js_sys::Date::now() as u64
}

#[cfg(not(all(target_arch = "wasm32", feature = "wasm")))]
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Drop a session's exchange, whatever state it is in. Called when the session closes.
pub(crate) fn forget(session_id: u32) {
    registry().lock().unwrap().remove(&session_id);
}

fn ce(msg: impl Into<String>) -> CryptoError {
    CryptoError::Crypto { msg: msg.into() }
}

fn start_core(
    session_id: u32,
    password: &str,
    salt: &[u8],
    own_static: &[u8],
    initiator: bool,
) -> Result<[u8; 32], CryptoError> {
    let incomplete = |_| ce("pake: handshake not complete");
    let sid = handshake_hash_bytes(session_id).map_err(incomplete)?;
    let peer_static = remote_static(session_id).map_err(incomplete)?;
    if own_static.len() != 32 || peer_static.len() != 32 {
        return Err(ce("pake: bad static key"));
    }
    {
        let mut reg = registry().lock().unwrap();
        purge(&mut reg, now_ms(), MAX_AGE_MS);
        if reg.contains_key(&session_id) {
            return Err(ce("pake: already started"));
        }
        reg.insert(
            session_id,
            Entry {
                at_ms: now_ms(),
                state: State::Reserved,
            },
        );
    }
    let derived = (|| {
        let kek = crate::derive_kek(password, salt)?;
        let prs = prs_from_kek(&kek[..]);
        let (joiner, inviter) = if initiator {
            (own_static, &peer_static[..])
        } else {
            (&peer_static[..], own_static)
        };
        let ci = lv_cat(&[joiner, inviter]);
        let mut g = calculate_generator(&prs[..], &ci, &sid);
        let y = sample_scalar()?;
        let own = (y * g).compress().to_bytes();
        g.zeroize();
        Ok::<_, CryptoError>(Started {
            y,
            own,
            initiator,
            sid,
        })
    })();
    let mut reg = registry().lock().unwrap();
    let reserved = matches!(
        reg.get(&session_id),
        Some(Entry {
            state: State::Reserved,
            ..
        })
    );
    match derived {
        Ok(started) if reserved => {
            let own = started.own;
            reg.insert(
                session_id,
                Entry {
                    at_ms: now_ms(),
                    state: State::Started(started),
                },
            );
            Ok(own)
        }
        // Closed while the password was being stretched.
        Ok(_) => Err(ce("pake: not started")),
        Err(e) => {
            if reserved {
                reg.remove(&session_id);
            }
            Err(e)
        }
    }
}

fn finish_core(session_id: u32, peer: &[u8]) -> Result<[u8; 64], CryptoError> {
    let mut reg = registry().lock().unwrap();
    purge(&mut reg, now_ms(), MAX_AGE_MS);
    let started = match reg.remove(&session_id) {
        Some(Entry {
            state: State::Started(s),
            ..
        }) => s,
        other => {
            if let Some(entry) = other {
                reg.insert(session_id, entry);
            }
            return Err(ce("pake: not started"));
        }
    };
    let invalid = || ce("pake: invalid peer message");
    let peer: [u8; 32] = peer.try_into().map_err(|_| invalid())?;
    if peer == started.own {
        return Err(invalid());
    }
    let k = scalar_mult_vfy(&started.y, &peer).ok_or_else(invalid)?;
    let (ya, yb) = if started.initiator {
        (started.own, peer)
    } else {
        (peer, started.own)
    };
    let isk = isk(&started.sid, &k[..], &ya, b"", &yb, b"");
    let key = mac_key(&started.sid, &isk[..]);
    let own_tag = tag_mac(&key[..], &started.own, b"")
        .finalize()
        .into_bytes()
        .into();
    reg.insert(
        session_id,
        Entry {
            at_ms: now_ms(),
            state: State::Finished(Finished { mac_key: key, peer }),
        },
    );
    Ok(own_tag)
}

fn verify_core(session_id: u32, peer_tag: &[u8]) -> Result<bool, CryptoError> {
    let mut reg = registry().lock().unwrap();
    purge(&mut reg, now_ms(), MAX_AGE_MS);
    let finished = match reg.remove(&session_id) {
        Some(Entry {
            state: State::Finished(f),
            ..
        }) => f,
        _ => return Err(ce("pake: not finished")),
    };
    Ok(tag_mac(&finished.mac_key[..], &finished.peer, b"")
        .verify_slice(peer_tag)
        .is_ok())
}

fn b64dec(s: &str) -> Result<Vec<u8>, CryptoError> {
    B64.decode(s.as_bytes())
        .map_err(|e| ce(format!("base64: {e}")))
}

// ---- exports ----

/// Start this side's exchange on a completed enrollment session: the normalized master password,
/// the group admission salt (base64), this device's own Noise static key (base64), and whether this
/// side is the joiner. Returns this side's message (base64).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn pairing_pake_start(
    session_id: u32,
    password: String,
    salt_b64: String,
    own_static_b64: String,
    initiator: bool,
) -> Result<String, CryptoError> {
    let password = Zeroizing::new(password);
    let own_static = b64dec(&own_static_b64).map_err(|_| ce("pake: bad static key"))?;
    let own = start_core(
        session_id,
        &password,
        &b64dec(&salt_b64)?,
        &own_static,
        initiator,
    )?;
    Ok(B64.encode(own))
}

/// Take the peer's message; returns this side's confirmation tag (base64). The tag expected from the
/// peer stays here for `pairing_pake_verify`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn pairing_pake_finish(
    session_id: u32,
    peer_message_b64: String,
) -> Result<String, CryptoError> {
    let peer = b64dec(&peer_message_b64).map_err(|_| ce("pake: invalid peer message"))?;
    Ok(B64.encode(finish_core(session_id, &peer)?))
}

/// Check the peer's confirmation tag in constant time. Ends the exchange either way.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
#[cfg_attr(feature = "ffi", uniffi::export)]
pub fn pairing_pake_verify(session_id: u32, peer_tag_b64: String) -> Result<bool, CryptoError> {
    let tag = B64.decode(peer_tag_b64.as_bytes()).unwrap_or_default();
    verify_core(session_id, &tag)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handshake::{
        close, enroll_start_initiator, enroll_start_responder, gen_keypair, read,
    };

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    fn scalar(s: &str) -> Scalar {
        Scalar::from_bytes_mod_order(hex(s).try_into().unwrap())
    }

    const CI: &str = "0b415f696e69746961746f720b425f726573706f6e646572";
    const SID: &str = "7e4b4791d6a8ef019b936c79fb7f2c57";
    const YA: &str = "d6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157";
    const YB: &str = "3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258";
    const ISK_IR: &str = "b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd\
                          2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447";

    #[test]
    fn draft_21_ristretto255_vectors() {
        let (prs, ci, sid) = (b"Password".as_slice(), hex(CI), hex(SID));
        let zpad = "00".repeat(100);
        assert_eq!(
            generator_string(prs, &ci, &sid),
            hex(&format!(
                "11435061636552697374726574746f3235350850617373776f726464{zpad}\
                 180b415f696e69746961746f720b425f726573706f6e646572107e4b4791d6a8ef019b936c79fb7f2c57"
            ))
        );
        let g = calculate_generator(prs, &ci, &sid);
        assert_eq!(
            g.compress().to_bytes().to_vec(),
            hex("222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56")
        );
        let ya = scalar("da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08");
        let yb = scalar("d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d");
        let (big_ya, big_yb) = (
            (ya * g).compress().to_bytes(),
            (yb * g).compress().to_bytes(),
        );
        assert_eq!(big_ya.to_vec(), hex(YA));
        assert_eq!(big_yb.to_vec(), hex(YB));
        let k = scalar_mult_vfy(&ya, &big_yb).unwrap();
        assert_eq!(*k, *scalar_mult_vfy(&yb, &big_ya).unwrap());
        assert_eq!(
            k.to_vec(),
            hex("80b69a8a76457ab6a4d7f887a4bf6b55a2f80ac19c333f917a05fc9887c8b40f")
        );
        assert_eq!(
            isk(&sid, &k[..], &big_ya, b"ADa", &big_yb, b"ADb").to_vec(),
            hex(ISK_IR)
        );
    }

    #[test]
    fn scalar_mult_vfy_matches_b_3_10_and_refuses_b_3_11() {
        let s = scalar("7cd0e075fa7955ba52c02759a6c90dbbfc10e6d40aea8d283e407d88cf538a05");
        let x = hex("2c3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c");
        assert_eq!(
            scalar_mult_vfy(&s, &x).unwrap().to_vec(),
            hex("7c13645fe790a468f62c39beb7388e541d8405d1ade69d1778c5fe3e7f6b600e")
        );
        let bad = hex("2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c");
        assert!(scalar_mult_vfy(&s, &bad).is_none());
        assert!(scalar_mult_vfy(&s, &[0u8; 32]).is_none());
    }

    // Known answers computed independently (Python hashlib/hmac) from the draft's B.3 values.
    #[test]
    fn confirmation_tags_known_answer() {
        let (ta, tb) = confirm_tags(&hex(SID), &hex(ISK_IR), &hex(YA), b"ADa", &hex(YB), b"ADb");
        assert_eq!(
            ta.to_vec(),
            hex(
                "30478d28d83ae3b214295e91f4a3eb62999a8ed94575075db4a7d3bc3e4d26f1\
                 6c51adba12dc7771372637a46b5134e0937cddd7d820bfdd83be335e339eb57a"
            )
        );
        assert_eq!(
            tb.to_vec(),
            hex(
                "e927a7da291676f8878caae9cb70407d2f14117e6f9ff9adcfda797c4bcf2bd2\
                 fefd2ca3f2ddcce81b7386996c895b2f359010cc92069d5ff4ad49a977de79a6"
            )
        );
    }

    #[test]
    fn prs_label_known_answer() {
        let kek: Vec<u8> = (0u8..32).collect();
        assert_eq!(
            prs_from_kek(&kek).to_vec(),
            hex("4688177821aa338ab2f5805325cda386e870002e8974576c97c84b0fd0d1ce74")
        );
    }

    #[test]
    fn purge_drops_entries_at_or_past_the_age() {
        let mut entries = HashMap::new();
        entries.insert(
            1,
            Entry {
                at_ms: 1_000,
                state: State::Reserved,
            },
        );
        entries.insert(
            2,
            Entry {
                at_ms: 5_000,
                state: State::Reserved,
            },
        );
        purge(&mut entries, 6_000, 5_000);
        assert!(!entries.contains_key(&1));
        assert!(entries.contains_key(&2));
        purge(&mut entries, 6_000, 0);
        assert!(entries.is_empty());
    }

    const SALT: &str = "AAECAwQFBgcICQoLDA0ODw==";

    struct Pair {
        joiner: u32,
        inviter: u32,
        joiner_pub: String,
        inviter_pub: String,
    }

    /// A completed XXpsk3 enrollment session pair, joiner = initiator.
    fn pair() -> Pair {
        let (j_priv, j_pub) = gen_keypair().unwrap();
        let (i_priv, i_pub) = gen_keypair().unwrap();
        let psk = [7u8; 32];
        let (joiner, msg1) = enroll_start_initiator(&j_priv, &psk).unwrap();
        let inviter = enroll_start_responder(&i_priv, &psk).unwrap();
        let (msg2, done) = read(inviter, &msg1).unwrap();
        assert!(!done);
        let (msg3, done) = read(joiner, &msg2.unwrap()).unwrap();
        assert!(done);
        let (none, done) = read(inviter, &msg3.unwrap()).unwrap();
        assert!(none.is_none() && done);
        Pair {
            joiner,
            inviter,
            joiner_pub: B64.encode(j_pub),
            inviter_pub: B64.encode(i_pub),
        }
    }

    fn start(id: u32, pw: &str, own: &str, initiator: bool) -> String {
        pairing_pake_start(id, pw.into(), SALT.into(), own.into(), initiator).unwrap()
    }

    fn err_msg<T: std::fmt::Debug>(r: Result<T, CryptoError>) -> String {
        r.unwrap_err().to_string()
    }

    /// Both sides' verdicts on each other's tags, for passwords `pj` and `pi`.
    fn exchange(p: &Pair, pj: &str, pi: &str, inviter_initiates: bool) -> (bool, bool) {
        let yj = start(p.joiner, pj, &p.joiner_pub, true);
        let yi = start(p.inviter, pi, &p.inviter_pub, inviter_initiates);
        let tj = pairing_pake_finish(p.joiner, yi).unwrap();
        let ti = pairing_pake_finish(p.inviter, yj).unwrap();
        (
            pairing_pake_verify(p.joiner, ti).unwrap(),
            pairing_pake_verify(p.inviter, tj).unwrap(),
        )
    }

    #[test]
    fn same_password_verifies_both_ways() {
        let p = pair();
        assert_eq!(
            exchange(&p, "correct horse", "correct horse", false),
            (true, true)
        );
    }

    #[test]
    fn different_password_fails_both_ways() {
        let p = pair();
        assert_eq!(
            exchange(&p, "correct horse", "battery staple", false),
            (false, false)
        );
    }

    #[test]
    fn both_claiming_initiator_fails() {
        let p = pair();
        assert_eq!(exchange(&p, "pw", "pw", true), (false, false));
    }

    #[test]
    fn a_wrong_own_static_fails() {
        let p = pair();
        let (_, other) = gen_keypair().unwrap();
        let yj = start(p.joiner, "pw", &B64.encode(other), true);
        let yi = start(p.inviter, "pw", &p.inviter_pub, false);
        let tj = pairing_pake_finish(p.joiner, yi).unwrap();
        let ti = pairing_pake_finish(p.inviter, yj).unwrap();
        assert!(!pairing_pake_verify(p.joiner, ti).unwrap());
        assert!(!pairing_pake_verify(p.inviter, tj).unwrap());
        let q = pair();
        let short = B64.encode([1u8; 31]);
        assert_eq!(
            err_msg(pairing_pake_start(
                q.joiner,
                "pw".into(),
                SALT.into(),
                short,
                true
            )),
            "pake: bad static key"
        );
    }

    #[test]
    fn bad_peer_messages_are_refused() {
        let p = pair();
        for bad in [B64.encode([1u8; 31]), B64.encode([0u8; 32])] {
            start(p.joiner, "pw", &p.joiner_pub, true);
            assert_eq!(
                err_msg(pairing_pake_finish(p.joiner, bad)),
                "pake: invalid peer message"
            );
        }
        let own = start(p.joiner, "pw", &p.joiner_pub, true);
        assert_eq!(
            err_msg(pairing_pake_finish(p.joiner, own)),
            "pake: invalid peer message"
        );
    }

    #[test]
    fn another_sessions_message_fails() {
        let (p, q) = (pair(), pair());
        let yj_p = start(p.joiner, "pw", &p.joiner_pub, true);
        let _ = yj_p;
        let yi_p = start(p.inviter, "pw", &p.inviter_pub, false);
        let yj_q = start(q.joiner, "pw", &q.joiner_pub, true);
        let tj = pairing_pake_finish(p.joiner, yi_p).unwrap();
        let ti = pairing_pake_finish(p.inviter, yj_q).unwrap();
        assert!(!pairing_pake_verify(p.joiner, ti).unwrap());
        assert!(!pairing_pake_verify(p.inviter, tj).unwrap());
    }

    #[test]
    fn an_exchange_past_its_age_is_refused() {
        let p = pair();
        start(p.joiner, "pw", &p.joiner_pub, true);
        let yi = start(p.inviter, "pw", &p.inviter_pub, false);
        registry().lock().unwrap().get_mut(&p.joiner).unwrap().at_ms = 0;
        assert_eq!(
            err_msg(pairing_pake_finish(p.joiner, yi)),
            "pake: not started"
        );

        let q = pair();
        let yj = start(q.joiner, "pw", &q.joiner_pub, true);
        start(q.inviter, "pw", &q.inviter_pub, false);
        let tag = pairing_pake_finish(q.inviter, yj).unwrap();
        registry()
            .lock()
            .unwrap()
            .get_mut(&q.inviter)
            .unwrap()
            .at_ms = 0;
        assert_eq!(
            err_msg(pairing_pake_verify(q.inviter, tag)),
            "pake: not finished"
        );
    }

    #[test]
    fn state_ends_with_the_session() {
        let p = pair();
        let yi_peer = start(p.inviter, "pw", &p.inviter_pub, false);
        start(p.joiner, "pw", &p.joiner_pub, true);
        assert_eq!(
            err_msg(pairing_pake_start(
                p.joiner,
                "pw".into(),
                SALT.into(),
                p.joiner_pub.clone(),
                true
            )),
            "pake: already started"
        );
        close(p.joiner);
        assert_eq!(
            err_msg(pairing_pake_finish(p.joiner, yi_peer)),
            "pake: not started"
        );

        let q = pair();
        let (_, _) = exchange(&q, "pw", "pw", false);
        assert_eq!(
            err_msg(pairing_pake_verify(q.joiner, B64.encode([0u8; 64]))),
            "pake: not finished"
        );
        assert_eq!(
            err_msg(pairing_pake_start(
                9_999_999,
                "pw".into(),
                SALT.into(),
                q.joiner_pub,
                true
            )),
            "pake: handshake not complete"
        );
    }
}
