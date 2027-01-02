//! The vault key while a device is being paired. The bundle that carries it to the other device is
//! built and read by @core/sync in the webview, so a stand-in takes the key's place there: `seal`
//! puts the key in as the bundle is encrypted, and `open` takes it out as one is decrypted.
//! See docs/vek-residency-hardening.md.

use std::sync::{Mutex, MutexGuard};
use zeroize::Zeroizing;

/// How an enrollment bundle begins (`encodeEnrollmentBundle`). The key fits in its first frame.
const BUNDLE: &str = "{\"vek\":\"";
/// What a key, being base64, can't begin with.
const STAND_IN: &str = "held:";

struct Held {
    stand_in: String,
    key: Zeroizing<String>,
}

impl Held {
    fn new(key: Zeroizing<String>) -> Self {
        let stand_in = format!("{STAND_IN}{}", crate::oauth::random_state());
        Held { stand_in, key }
    }
}

struct State {
    /// The one invite on screen, and the vault it shares.
    invite: Option<(Option<String>, Held)>,
    /// What this device was sent, by the session it came over.
    joins: Vec<(u32, Held)>,
}

static STATE: Mutex<State> = Mutex::new(State {
    invite: None,
    joins: Vec::new(),
});

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// The key, or what stands in for it, at the front of a bundle, and what follows it.
fn split(plaintext: &str) -> Option<(&str, &str)> {
    let rest = plaintext.strip_prefix(BUNDLE)?;
    let end = rest.find('"')?;
    (end > 0).then(|| rest.split_at(end))
}

/// Hold `vault`'s key as it is now for an invite, in place of the last one's. Returns its stand-in.
pub fn for_invite(vault: Option<String>) -> Result<String, String> {
    let key = vault_crypto::export_vek(vault.clone()).map_err(|e| e.to_string())?;
    let held = Held::new(Zeroizing::new(key));
    let stand_in = held.stand_in.clone();
    state().invite = Some((vault, held));
    Ok(stand_in)
}

/// Drop an invite's key with its vault, or with no name whichever is held.
pub fn vault_closed(vault: Option<&str>) {
    let invite = &mut state().invite;
    if vault.is_none() || invite.as_ref().is_some_and(|(v, _)| v.as_deref() == vault) {
        *invite = None;
    }
}

/// `plaintext` as it is to be encrypted. A stand-in is good for one bundle, and one that stands for
/// nothing any more is refused: the other device would build a vault around it.
pub fn seal(plaintext: String) -> Result<Zeroizing<String>, String> {
    let plaintext = Zeroizing::new(plaintext);
    let Some((stand_in, rest)) = split(&plaintext).filter(|(k, _)| k.starts_with(STAND_IN)) else {
        return Ok(plaintext);
    };
    let (_, held) = state()
        .invite
        .take_if(|(_, held)| held.stand_in == stand_in)
        .ok_or("that invite has ended")?;
    Ok(Zeroizing::new(format!("{BUNDLE}{}{rest}", *held.key)))
}

/// What the webview may see of a message `session` decrypted.
pub fn open(session: u32, plaintext: String) -> String {
    let plaintext = Zeroizing::new(plaintext);
    let Some((key, rest)) = split(&plaintext) else {
        return plaintext.to_string();
    };
    let held = Held::new(Zeroizing::new(key.to_owned()));
    let shown = format!("{BUNDLE}{}{rest}", held.stand_in);
    let mut state = state();
    state.joins.retain(|(s, _)| *s != session);
    state.joins.push((session, held));
    shown
}

/// The key a joining device was sent, by its stand-in.
pub fn joining(stand_in: &str) -> Option<Zeroizing<String>> {
    let state = state();
    let (_, held) = state.joins.iter().find(|(_, h)| h.stand_in == stand_in)?;
    Some(held.key.clone())
}

pub fn session_closed(session: u32) {
    state().joins.retain(|(s, _)| *s != session);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{crypto::*, open_vaults, sync_crypto::*};
    use vault_crypto::handshake::handshake_generate_keypair;

    const PSK: &str = "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=";

    /// The inviter's and the joiner's ends of one finished pairing handshake.
    fn paired() -> (u32, u32) {
        let (a, b) = (
            handshake_generate_keypair().unwrap(),
            handshake_generate_keypair().unwrap(),
        );
        let inviter = sync_handshake_enroll_responder(a.private_key, PSK.into()).unwrap();
        let start = sync_handshake_enroll_initiator(b.private_key, PSK.into()).unwrap();
        let reply = sync_handshake_read(inviter, start.message).unwrap();
        let last = sync_handshake_read(start.session_id, reply.message.unwrap()).unwrap();
        assert!(
            sync_handshake_read(inviter, last.message.unwrap())
                .unwrap()
                .done
        );
        (inviter, start.session_id)
    }

    fn bundle(key: &str) -> String {
        format!("{BUNDLE}{key}\",\"roster\":{{}},\"entries\":{{\"entries\":[]}}}}")
    }

    fn key_in(bundle: &str) -> &str {
        let rest = bundle.strip_prefix(BUNDLE).unwrap();
        &rest[..rest.find('"').unwrap()]
    }

    /// What the other device reads: a phone or a browser, which has the key in its own hands.
    fn read_elsewhere(session: u32, sealed: String) -> String {
        vault_crypto::handshake::handshake_decrypt(session, sealed).unwrap()
    }

    fn fresh(vaults: &[&str]) -> std::sync::MutexGuard<'static, ()> {
        let guard = crate::pairing::test_lock();
        open_vaults::close_all();
        for vault in vaults {
            open_vaults::testing::open(vault);
        }
        guard
    }

    fn real_key(vault: &str) -> String {
        vault_crypto::export_vek(Some(vault.into())).unwrap()
    }

    #[test]
    fn an_invite_sends_its_vaults_key_and_the_webview_never_has_it() {
        let _g = fresh(&["personal", "family"]);
        let held = crypto_hold_vek(Some("family".into())).unwrap();
        assert!(!held.contains(&real_key("family")));
        let (inviter, joiner) = paired();
        let sealed = sync_handshake_encrypt(inviter, bundle(&held)).unwrap();
        assert_eq!(read_elsewhere(joiner, sealed), bundle(&real_key("family")));
    }

    #[test]
    fn an_invite_sends_the_key_its_vault_had_when_it_began() {
        let _g = fresh(&["family"]);
        let began = real_key("family");
        let held = crypto_hold_vek(Some("family".into())).unwrap();
        crypto_rotate_vek(Some("family".into())).unwrap();
        let (inviter, joiner) = paired();
        let sealed = sync_handshake_encrypt(inviter, bundle(&held)).unwrap();
        assert_eq!(read_elsewhere(joiner, sealed), bundle(&began));
    }

    #[test]
    fn a_held_key_is_sent_once_and_only_while_its_vault_is_open() {
        let _g = fresh(&["personal", "family"]);
        let (inviter, _joiner) = paired();
        let send = |held: &str| sync_handshake_encrypt(inviter, bundle(held));

        let held = crypto_hold_vek(Some("family".into())).unwrap();
        crypto_close_vault(Some("personal".into()));
        assert!(send(&held).is_ok());
        assert!(send(&held).is_err());

        let held = crypto_hold_vek(Some("family".into())).unwrap();
        crypto_close_vault(Some("family".into()));
        assert!(send(&held).is_err());

        open_vaults::testing::open("family");
        let held = crypto_hold_vek(Some("family".into())).unwrap();
        crypto_lock();
        assert!(send(&held).is_err());

        open_vaults::testing::open("family");
        let first = crypto_hold_vek(Some("family".into())).unwrap();
        let second = crypto_hold_vek(Some("family".into())).unwrap();
        assert!(send(&first).is_err());
        assert!(send(&second).is_ok());
    }

    #[test]
    fn a_joining_device_uses_the_key_it_was_sent_without_reading_it() {
        let _g = fresh(&["family"]);
        let (inviter, joiner) = paired();
        let sent = bundle(&real_key("family"));
        let sealed = vault_crypto::handshake::handshake_encrypt(inviter, sent.clone()).unwrap();
        let read = sync_handshake_decrypt(joiner, sealed).unwrap();
        let held = key_in(&read).to_owned();
        assert!(!read.contains(&real_key("family")));
        assert_eq!(read.replace(&held, &real_key("family")), sent);

        // Loaded again before each step of the rebuild.
        for _ in 0..2 {
            crypto_unlock_with_vek(held.clone(), None).unwrap();
        }
        let ours = crypto_encrypt_with_vek("secret".into(), None).unwrap();
        assert_eq!(
            crypto_decrypt_with_vek(ours.iv, ours.ciphertext, Some("family".into())).unwrap(),
            "secret"
        );

        crypto_close_vault(None);
        sync_handshake_close(joiner);
        assert!(crypto_unlock_with_vek(held, None).is_err());
        assert!(vault_crypto::is_locked(None));
    }

    #[test]
    fn every_other_message_goes_through_as_written() {
        let _g = fresh(&["family"]);
        let (inviter, joiner) = paired();
        for text in ["", "hello", "{\"v\":1}", BUNDLE, "a {\"vek\":\"held:x\"}"] {
            let sealed = sync_handshake_encrypt(inviter, text.into()).unwrap();
            assert_eq!(sync_handshake_decrypt(joiner, sealed).unwrap(), text);
        }
    }
}
