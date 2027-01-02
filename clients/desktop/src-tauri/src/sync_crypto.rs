//! The sync host's crypto, exposed to the webview as commands.
//!
//! Sync runs *in the webview* on desktop, unlike the extension (whose MV3 service worker has
//! no DOM, so its host lives in an offscreen document). macOS WKWebView turns out to expose
//! `RTCPeerConnection`, `RTCDataChannel` and `WebSocket`, so the transport, the relay client
//! and the merge engine all run as `@core` already writes them, with no native WebRTC bridge
//! and no shim re-creating the browser API. That was worth checking before building one.
//!
//! What cannot run in the webview is the crypto: the VEK lives in this process and never
//! crosses into it. So the host calls these, exactly as mobile's host calls its uniffi
//! bindings. Every one is a thin wrapper; the shapes already match what `@core/sync` expects
//! because the core serializes camelCase.
//!
//! See docs/desktop-port.md.

use crate::held_key;
use vault_crypto::{handshake, nostr, pake, roster_sig, short_code_kem, CryptoError};

type CmdResult<T> = Result<T, String>;

fn map<T>(r: Result<T, CryptoError>) -> CmdResult<T> {
    r.map_err(|e| e.to_string())
}

// ---- Noise handshake: enrollment (XXpsk3) and roster-authenticated channels (KK) ----

#[tauri::command]
pub fn sync_handshake_generate_keypair() -> CmdResult<handshake::KeypairResult> {
    map(handshake::handshake_generate_keypair())
}

#[tauri::command]
pub fn sync_handshake_start_initiator(
    local_priv_b64: String,
    remote_pub_b64: String,
    psk_b64: Option<String>,
) -> CmdResult<handshake::StartResult> {
    map(handshake::handshake_start_initiator(
        local_priv_b64,
        remote_pub_b64,
        psk_b64,
    ))
}

#[tauri::command]
pub fn sync_handshake_start_responder(
    local_priv_b64: String,
    remote_pub_b64: String,
    psk_b64: Option<String>,
) -> CmdResult<u32> {
    map(handshake::handshake_start_responder(
        local_priv_b64,
        remote_pub_b64,
        psk_b64,
    ))
}

#[tauri::command]
pub fn sync_handshake_enroll_initiator(
    local_priv_b64: String,
    psk_b64: String,
) -> CmdResult<handshake::StartResult> {
    map(handshake::handshake_enroll_initiator(
        local_priv_b64,
        psk_b64,
    ))
}

#[tauri::command]
pub fn sync_handshake_enroll_responder(local_priv_b64: String, psk_b64: String) -> CmdResult<u32> {
    map(handshake::handshake_enroll_responder(
        local_priv_b64,
        psk_b64,
    ))
}

#[tauri::command]
pub fn sync_handshake_read(
    session_id: u32,
    message_b64: String,
) -> CmdResult<handshake::ReadResult> {
    map(handshake::handshake_read(session_id, message_b64))
}

#[tauri::command]
pub fn sync_handshake_encrypt(session_id: u32, plaintext: String) -> CmdResult<String> {
    let mut sealed = held_key::seal(plaintext)?;
    map(handshake::handshake_encrypt(
        session_id,
        std::mem::take(&mut *sealed),
    ))
}

#[tauri::command]
pub fn sync_handshake_decrypt(session_id: u32, ciphertext_b64: String) -> CmdResult<String> {
    map(handshake::handshake_decrypt(session_id, ciphertext_b64))
        .map(|plaintext| held_key::open(session_id, plaintext))
}

#[tauri::command]
pub fn sync_handshake_remote_static(session_id: u32) -> CmdResult<String> {
    map(handshake::handshake_remote_static(session_id))
}

#[tauri::command]
pub fn sync_handshake_close(session_id: u32) {
    held_key::session_closed(session_id);
    handshake::handshake_close(session_id)
}

// ---- Nostr event signing, for the relay used as signaling ----

#[tauri::command]
pub fn sync_nostr_generate_key() -> CmdResult<nostr::NostrKey> {
    map(nostr::nostr_generate_key())
}

#[tauri::command]
pub fn sync_nostr_public_key(secret_b64: String) -> CmdResult<String> {
    map(nostr::nostr_public_key(secret_b64))
}

#[tauri::command]
pub fn sync_nostr_sign(secret_b64: String, message_hex: String) -> CmdResult<String> {
    map(nostr::nostr_sign(secret_b64, message_hex))
}

#[tauri::command]
pub fn sync_nostr_verify(
    public_key_hex: String,
    message_hex: String,
    signature_hex: String,
) -> CmdResult<bool> {
    map(nostr::nostr_verify(
        public_key_hex,
        message_hex,
        signature_hex,
    ))
}

// ---- Ed25519 roster-entry signing, and password-derived admission ----

#[tauri::command]
pub fn sync_roster_sig_generate_key() -> CmdResult<roster_sig::RosterKey> {
    map(roster_sig::roster_sig_generate_key())
}

#[tauri::command]
pub fn sync_roster_sig_public_key(secret_b64: String) -> CmdResult<String> {
    map(roster_sig::roster_sig_public_key(secret_b64))
}

#[tauri::command]
pub fn sync_roster_sign(secret_b64: String, message: String) -> CmdResult<String> {
    map(roster_sig::roster_sign(secret_b64, message))
}

#[tauri::command]
pub fn sync_roster_verify(
    public_key_b64: String,
    message: String,
    signature_b64: String,
) -> CmdResult<bool> {
    map(roster_sig::roster_verify(
        public_key_b64,
        message,
        signature_b64,
    ))
}

// Both run Argon2id, so both are async: off the main thread, the window keeps responding.
#[tauri::command(async)]
pub fn sync_roster_admission_public_key(password: String, salt_b64: String) -> CmdResult<String> {
    map(roster_sig::roster_admission_public_key(password, salt_b64))
}

#[tauri::command(async)]
pub fn sync_roster_admission_sign(
    password: String,
    salt_b64: String,
    message: String,
) -> CmdResult<String> {
    map(roster_sig::roster_admission_sign(
        password, salt_b64, message,
    ))
}

// Pairing's password exchange (CPace), keyed by the enrollment session. Start runs Argon2id, so it
// is async: it runs off the main thread.
#[tauri::command(async)]
pub fn sync_pairing_pake_start(
    session_id: u32,
    password: String,
    salt_b64: String,
    own_static_b64: String,
    initiator: bool,
) -> CmdResult<String> {
    map(pake::pairing_pake_start(
        session_id,
        password,
        salt_b64,
        own_static_b64,
        initiator,
    ))
}

#[tauri::command]
pub fn sync_pairing_pake_finish(session_id: u32, peer_message_b64: String) -> CmdResult<String> {
    map(pake::pairing_pake_finish(session_id, peer_message_b64))
}

#[tauri::command]
pub fn sync_pairing_pake_verify(session_id: u32, peer_tag_b64: String) -> CmdResult<bool> {
    map(pake::pairing_pake_verify(session_id, peer_tag_b64))
}

// The short code's ML-KEM seal, keyed by the courier's session.
#[tauri::command]
pub fn sync_short_code_kem_keypair(session_id: u32) -> CmdResult<String> {
    map(short_code_kem::short_code_kem_keypair(session_id))
}

#[tauri::command]
pub fn sync_short_code_kem_seal(
    session_id: u32,
    ek_b64: String,
    plaintext: String,
) -> CmdResult<short_code_kem::KemSeal> {
    map(short_code_kem::short_code_kem_seal(
        session_id, ek_b64, plaintext,
    ))
}

#[tauri::command]
pub fn sync_short_code_kem_open(
    session_id: u32,
    kem_b64: String,
    sealed_b64: String,
) -> CmdResult<String> {
    map(short_code_kem::short_code_kem_open(
        session_id, kem_b64, sealed_b64,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    /// A KK session started through these commands, run to its end.
    fn kk(psk_a: Option<String>, psk_b: Option<String>) -> CmdResult<()> {
        let a = handshake::handshake_generate_keypair().unwrap();
        let b = handshake::handshake_generate_keypair().unwrap();
        let start = sync_handshake_start_initiator(a.private_key, b.public_key, psk_a)?;
        let resp = sync_handshake_start_responder(b.private_key, a.public_key, psk_b)?;
        let reply = sync_handshake_read(resp, start.message)?
            .message
            .ok_or("no reply")?;
        sync_handshake_read(start.session_id, reply)?;
        Ok(())
    }

    #[test]
    fn the_kk_start_commands_carry_the_pre_shared_key() {
        let psk = || Some(base64::engine::general_purpose::STANDARD.encode([5u8; 32]));
        assert!(kk(psk(), psk()).is_ok());
        assert!(kk(psk(), None).is_err());
        assert!(kk(None, psk()).is_err());
    }
}
