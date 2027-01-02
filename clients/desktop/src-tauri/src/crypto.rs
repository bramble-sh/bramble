//! The vault crypto core, exposed to the webview as Tauri commands.
//!
//! Every command is a thin wrapper over `vault_crypto`, which this crate links as an
//! ordinary cargo dependency. The VEK therefore lives in this process, which is the desktop
//! equivalent of the extension's offscreen document and mobile's native plugin. Pairing a device
//! hands the webview only a stand-in for it (held_key.rs). See docs/desktop-port.md.
//!
//! Every command that uses a key takes the vault it is for, and gets only that vault's. Without
//! one it uses the key a joining device was sent, before its vault has an id.
//!
//! The core's structs already serialize camelCase, so they land on the TS side matching
//! `@core/adapters/crypto` exactly and need no mapping layer.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Serialize;
use vault_crypto::{
    CryptoError, EncryptedPayload, KeyFile, MasterEncrypted, NewFactor, OpenedVaultBackup,
    OutEntry, PasskeyImportResult, PasswordSlotBlob, PortableVault, WrappedFileKey,
};
use zeroize::Zeroizing;

use crate::{held_key, open_vaults};

/// Errors ride to JS as a plain string, which `invoke` rejects with. The core already
/// sanitizes these (no key material in a message), so passing Display through is safe.
type CmdResult<T> = Result<T, String>;

fn map<T>(r: Result<T, CryptoError>) -> CmdResult<T> {
    r.map_err(|e| e.to_string())
}

/// The core returns a new key to its caller. This process keeps it loaded, so the copy is wiped here.
fn wipe(vek_b64: String) {
    drop(Zeroizing::new(vek_b64));
}

// ---- VEK lifecycle ----

/// Whether a vault is locked; without one, whether they all are.
#[tauri::command]
pub fn crypto_is_locked(vault_id: Option<String>) -> bool {
    match vault_id {
        Some(vault) => !open_vaults::is_open(&vault),
        None => open_vaults::none(),
    }
}

/// Lock every vault.
#[tauri::command]
pub fn crypto_lock() {
    open_vaults::close_all();
}

/// Lock one vault and leave the others open.
#[tauri::command]
pub fn crypto_close_vault(vault_id: Option<String>) {
    open_vaults::close(vault_id.as_deref(), false);
}

#[tauri::command]
pub fn crypto_open_vaults() -> Vec<String> {
    vault_crypto::open_vaults()
}

#[tauri::command]
pub fn crypto_generate_vek(vault_id: Option<String>) -> CmdResult<()> {
    map(vault_crypto::generate_vek(vault_id).map(wipe))
}

#[tauri::command]
pub fn crypto_unlock_with_vek(vek_b64: String, vault_id: Option<String>) -> CmdResult<()> {
    let key = held_key::joining(&vek_b64).map_or(vek_b64, |mut key| std::mem::take(&mut *key));
    map(vault_crypto::unlock_with_vek(key, vault_id))
}

/// Hold a vault's key for an invite, and return what stands in for it in the webview.
#[tauri::command]
pub fn crypto_hold_vek(vault_id: Option<String>) -> CmdResult<String> {
    held_key::for_invite(vault_id)
}

#[tauri::command]
pub fn crypto_rotate_vek(vault_id: Option<String>) -> CmdResult<()> {
    map(vault_crypto::rotate_vek(vault_id).map(wipe))
}

// ---- slot material ----

#[tauri::command]
pub fn crypto_generate_salt() -> CmdResult<String> {
    map(vault_crypto::generate_salt())
}

#[tauri::command]
pub fn crypto_generate_slot_id() -> CmdResult<String> {
    map(vault_crypto::generate_slot_id())
}

// ---- password slots ----

#[tauri::command]
pub fn crypto_wrap_vek_password(
    password: String,
    salt_b64: String,
    slot_id_b64: String,
    magic_version: Vec<u8>,
    vault_id: Option<String>,
) -> CmdResult<PasswordSlotBlob> {
    map(vault_crypto::wrap_vek_password(
        password,
        salt_b64,
        slot_id_b64,
        magic_version,
        vault_id,
    ))
}

#[tauri::command]
pub fn crypto_unwrap_vek_password(
    password: String,
    salt_b64: String,
    slot_id_b64: String,
    verifier_b64: String,
    wrap_iv_b64: String,
    wrapped_vek_b64: String,
    magic_version: Vec<u8>,
    vault_id: Option<String>,
) -> CmdResult<bool> {
    map(vault_crypto::unwrap_vek_password(
        password,
        salt_b64,
        slot_id_b64,
        verifier_b64,
        wrap_iv_b64,
        wrapped_vek_b64,
        magic_version,
        vault_id,
    ))
}

#[tauri::command]
pub fn crypto_verify_password_slot(
    password: String,
    salt_b64: String,
    slot_id_b64: String,
    verifier_b64: String,
    magic_version: Vec<u8>,
) -> CmdResult<bool> {
    map(vault_crypto::verify_password_slot(
        password,
        salt_b64,
        slot_id_b64,
        verifier_b64,
        magic_version,
    ))
}

// ---- security-key slots ----
// Wired because the core calls are free, though `securityKeys` is off for desktop in
// flags.ts until there is a native CTAP path (the webview has no usable WebAuthn).

#[tauri::command]
pub fn crypto_wrap_vek_webauthn(
    hmac_secret_b64: String,
    slot_id_b64: String,
    magic_version: Vec<u8>,
    vault_id: Option<String>,
) -> CmdResult<PasswordSlotBlob> {
    map(vault_crypto::wrap_vek_webauthn(
        hmac_secret_b64,
        slot_id_b64,
        magic_version,
        vault_id,
    ))
}

#[tauri::command]
pub fn crypto_unwrap_vek_webauthn(
    hmac_secret_b64: String,
    slot_id_b64: String,
    verifier_b64: String,
    wrap_iv_b64: String,
    wrapped_vek_b64: String,
    magic_version: Vec<u8>,
    vault_id: Option<String>,
) -> CmdResult<bool> {
    map(vault_crypto::unwrap_vek_webauthn(
        hmac_secret_b64,
        slot_id_b64,
        verifier_b64,
        wrap_iv_b64,
        wrapped_vek_b64,
        magic_version,
        vault_id,
    ))
}

#[tauri::command]
pub fn crypto_verify_webauthn_slot(
    hmac_secret_b64: String,
    slot_id_b64: String,
    verifier_b64: String,
    magic_version: Vec<u8>,
) -> CmdResult<bool> {
    map(vault_crypto::verify_webauthn_slot(
        hmac_secret_b64,
        slot_id_b64,
        verifier_b64,
        magic_version,
    ))
}

// ---- slots that take the password and a second factor ----

#[tauri::command]
pub fn crypto_unwrap_vek_two_factor(
    password: String,
    payload_b64: String,
    secret_b64: String,
    vault_id: Option<String>,
) -> CmdResult<bool> {
    map(vault_crypto::two_factor_unlock(
        password,
        payload_b64,
        secret_b64,
        vault_id,
    ))
}

#[tauri::command]
pub fn crypto_verify_two_factor_password(
    password: String,
    payload_b64: String,
    vault_id: Option<String>,
) -> CmdResult<Option<bool>> {
    map(vault_crypto::two_factor_password_matches(
        password,
        payload_b64,
        vault_id,
    ))
}

#[tauri::command]
pub fn crypto_rewrap_two_factor_slots(
    password: String,
    payloads_b64: Vec<String>,
    vault_id: Option<String>,
) -> CmdResult<Vec<Option<String>>> {
    map(vault_crypto::two_factor_rekey(
        password,
        payloads_b64,
        vault_id,
    ))
}

#[tauri::command]
pub fn crypto_make_two_factor_slots(
    password: String,
    factors: Vec<NewFactor>,
    vault_id: Option<String>,
) -> CmdResult<Vec<String>> {
    map(vault_crypto::two_factor_make(password, factors, vault_id))
}

#[tauri::command]
pub fn crypto_read_key_file(text: String) -> CmdResult<KeyFile> {
    map(vault_crypto::two_factor_key_file(text))
}

// ---- entries ----

#[tauri::command]
pub fn crypto_encrypt_entry(
    plaintext_json: String,
    vault_id: Option<String>,
) -> CmdResult<EncryptedPayload> {
    map(vault_crypto::encrypt_entry(plaintext_json, vault_id))
}

/// Batch form: a save seals every entry, so one IPC round trip rather than one per entry.
/// Order matches `plaintext_jsons`.
#[tauri::command]
pub fn crypto_encrypt_entries(
    plaintext_jsons: Vec<String>,
    vault_id: Option<String>,
) -> CmdResult<Vec<EncryptedPayload>> {
    map(vault_crypto::encrypt_entries_core(
        vault_id.as_deref(),
        &plaintext_jsons,
    ))
}

#[tauri::command]
pub fn crypto_decrypt_entry(
    payload: EncryptedPayload,
    vault_id: Option<String>,
) -> CmdResult<String> {
    map(vault_crypto::decrypt_entry(
        payload.ciphertext,
        payload.iv,
        payload.wrapped_dek,
        payload.dek_iv,
        vault_id,
    ))
}

/// Batch form: one IPC round trip for the whole vault rather than one per entry, which is
/// what dominates open time on large vaults. A failed entry is null; order matches `payloads`.
#[tauri::command]
pub fn crypto_decrypt_entries(
    payloads: Vec<EncryptedPayload>,
    vault_id: Option<String>,
) -> CmdResult<Vec<Option<String>>> {
    map(vault_crypto::decrypt_entries_core(
        vault_id.as_deref(),
        &payloads,
    ))
}

#[tauri::command]
pub fn crypto_encrypt_with_vek(
    plaintext: String,
    vault_id: Option<String>,
) -> CmdResult<MasterEncrypted> {
    map(vault_crypto::encrypt_with_vek(plaintext, vault_id))
}

#[tauri::command]
pub fn crypto_decrypt_with_vek(
    iv: String,
    ciphertext: String,
    vault_id: Option<String>,
) -> CmdResult<String> {
    map(vault_crypto::decrypt_with_vek(iv, ciphertext, vault_id))
}

// ---- Mailbox (docs/mailbox-service.md, "Keys and identity"): the VEK stays in the core ----

#[tauri::command]
pub fn crypto_mailbox_id(group_key_b64: String, vault_id: Option<String>) -> CmdResult<String> {
    map(vault_crypto::mailbox::mailbox_id(group_key_b64, vault_id))
}

#[tauri::command]
pub fn crypto_mailbox_seal(
    group_key_b64: String,
    aad: String,
    plaintext: String,
    vault_id: Option<String>,
) -> CmdResult<String> {
    map(vault_crypto::mailbox::mailbox_seal(
        group_key_b64,
        aad,
        plaintext,
        vault_id,
    ))
}

#[tauri::command]
pub fn crypto_mailbox_open(
    group_key_b64: String,
    aad: String,
    sealed_b64: String,
    vault_id: Option<String>,
) -> CmdResult<String> {
    map(vault_crypto::mailbox::mailbox_open(
        group_key_b64,
        aad,
        sealed_b64,
        vault_id,
    ))
}

// ---- Portable vault (.bramble) ----
//
// Sealed under a key made for that file alone, never the session VEK, so an exported file
// opens nothing else. Async so the password KDF runs off the main thread.

#[tauri::command(async)]
pub fn crypto_seal_portable_vault(
    entries_json: String,
    password: String,
    magic_version: Vec<u8>,
) -> CmdResult<PortableVault> {
    map(vault_crypto::seal_portable_vault(
        entries_json,
        password,
        magic_version,
    ))
}

/// The entries JSON, or `None` for a wrong password.
#[tauri::command(async)]
pub fn crypto_open_portable_vault(
    password: String,
    file: PortableVault,
    magic_version: Vec<u8>,
) -> CmdResult<Option<String>> {
    map(vault_crypto::open_portable_vault(
        password,
        file,
        magic_version,
    ))
}

/// A full backup opened to merge into the open vault, or `None` for a wrong password. Its file
/// keys come back wrapped under the session VEK.
#[tauri::command(async)]
pub fn crypto_open_vault_backup(
    password: String,
    file: PortableVault,
    magic_version: Vec<u8>,
    entries: Vec<EncryptedPayload>,
    files: Vec<WrappedFileKey>,
    vault_id: Option<String>,
) -> CmdResult<Option<OpenedVaultBackup>> {
    map(vault_crypto::open_vault_backup(
        password,
        file,
        magic_version,
        entries,
        files,
        vault_id,
    ))
}

// ---- Foreign-format import ----
//
// Both are pure conversions with no VEK involved: the caller encrypts what comes back
// through the ordinary entry path. They are commands rather than webview code only because
// the parsers live in this crate. See docs/passkey-import.md and docs/vault-format.md.

/// Convert a foreign P-256 PKCS#8 passkey into the scalar + COSE pair we store. Without
/// this every Bitwarden passkey is dropped on import, which is silent data loss at exactly
/// the moment a user is migrating in.
#[tauri::command]
pub fn crypto_passkey_import_pkcs8(pkcs8_b64: String) -> CmdResult<PasskeyImportResult> {
    map(vault_crypto::passkey_import_pkcs8(pkcs8_b64))
}

/// A KeePass database opened for import: its entries, its attachments unpacked as files for the
/// sealer to read, and the folder they are in, for `files_discard_kdbx` once they are sealed.
#[derive(Serialize)]
pub struct KdbxImport {
    entries: Vec<OutEntry>,
    attachments: Vec<KdbxGrantedFile>,
    dir: String,
}

/// An unpacked attachment, as a grant to seal it rather than its path.
#[derive(Serialize)]
pub struct KdbxGrantedFile {
    token: String,
    size: u64,
}

/// Open a KDBX4 database. The file rides as base64 rather than a byte array because Tauri's
/// IPC is JSON, where a `Vec<u8>` is a list of decimal numbers (~4x the bytes for a whole
/// database), and the webview already holds it as base64.
#[tauri::command(async)]
pub fn crypto_open_kdbx(
    window: tauri::Window,
    file_b64: String,
    password: String,
    keyfile_b64: Option<String>,
    vault_id: Option<String>,
) -> CmdResult<KdbxImport> {
    let file = decode_b64(&file_b64, "file")?;
    let keyfile = keyfile_b64
        .map(|k| decode_b64(&k, "key file"))
        .transpose()?;
    let vault = vault_id.as_deref();
    let was_open = vault.is_some_and(open_vaults::is_open);
    let dir = crate::files::new_kdbx_dir(&window, vault)?;
    let dir = dir.to_str().ok_or("import folder is not UTF-8")?.to_owned();
    let opened = map(vault_crypto::open_kdbx4(
        file,
        password,
        keyfile,
        dir.clone(),
    ))?;
    // Locked while the file was read: the lock deleted what was there before this was written.
    if was_open && !vault.is_some_and(open_vaults::is_open) {
        crate::files::sweep(vault);
        return Err("vault is locked".into());
    }
    let attachments = opened
        .attachments
        .into_iter()
        .map(|a| {
            let token = crate::path_grants::grant(crate::path_grants::Use::Read, a.path.into())?;
            Ok(KdbxGrantedFile {
                token,
                size: a.size,
            })
        })
        .collect::<CmdResult<Vec<_>>>()?;
    Ok(KdbxImport {
        entries: opened.entries,
        attachments,
        dir,
    })
}

/// Decode an IPC base64 argument. A failure here is a bug on our side, not a bad database,
/// so it deliberately carries no `KDBX_*` code: the UI must not blame the user's file.
fn decode_b64(value: &str, what: &str) -> CmdResult<Vec<u8>> {
    B64.decode(value)
        .map_err(|_| format!("could not decode the {what} sent over IPC"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as B64, Engine};

    #[test]
    fn the_mailbox_commands_round_trip_through_the_core() {
        let _g = crate::pairing::test_lock();
        let vault = Some("personal".to_owned());
        crypto_unlock_with_vek(B64.encode([0x33u8; 32]), vault.clone()).unwrap();
        crypto_generate_vek(Some("family".into())).unwrap();
        let group = B64.encode([5u8; 32]);
        assert_eq!(
            crypto_mailbox_id(group.clone(), vault.clone())
                .unwrap()
                .len(),
            43
        );
        let sealed =
            crypto_mailbox_seal(group.clone(), "aad".into(), "hello".into(), vault.clone())
                .unwrap();
        assert_eq!(
            crypto_mailbox_open(group.clone(), "aad".into(), sealed.clone(), vault).unwrap(),
            "hello"
        );
        // Another open vault's key opens none of it.
        let family = Some("family".to_owned());
        assert!(crypto_mailbox_open(group, "aad".into(), sealed, family).is_err());
        crypto_lock();
    }

    #[test]
    fn a_portable_vault_round_trips_and_a_wrong_password_is_none() {
        let magic = b"VLT1\x00\x01".to_vec();
        let sealed =
            crypto_seal_portable_vault("[{\"t\":1}]".into(), "pw".into(), magic.clone()).unwrap();
        let reopen = |pw: &str| {
            let file = serde_json::from_value(serde_json::to_value(&sealed).unwrap()).unwrap();
            crypto_open_portable_vault(pw.into(), file, magic.clone()).unwrap()
        };
        assert_eq!(reopen("pw").as_deref(), Some("[{\"t\":1}]"));
        assert_eq!(reopen("wrong"), None);
    }

    #[test]
    fn the_mailbox_commands_answer_a_locked_vault_with_an_error() {
        let _g = crate::pairing::test_lock();
        vault_crypto::lock();
        let err =
            crypto_mailbox_seal(B64.encode([5u8; 32]), "aad".into(), "x".into(), None).unwrap_err();
        assert!(err.contains("locked"), "{err}");
    }

    #[test]
    fn vaults_stay_open_side_by_side_and_each_has_its_own_key() {
        let _g = crate::pairing::test_lock();
        crypto_lock();
        let (personal, family) = (Some("personal".to_owned()), Some("family".to_owned()));
        crypto_generate_vek(personal.clone()).unwrap();
        crypto_generate_vek(family.clone()).unwrap();
        let payload = crypto_encrypt_entry("mine".into(), personal.clone()).unwrap();
        let copy = || serde_json::from_value(serde_json::to_value(&payload).unwrap()).unwrap();
        assert_eq!(
            crypto_decrypt_entry(copy(), personal.clone()).unwrap(),
            "mine"
        );
        assert!(crypto_decrypt_entry(copy(), family.clone()).is_err());

        crypto_close_vault(personal.clone());
        assert!(crypto_is_locked(personal.clone()));
        assert!(!crypto_is_locked(family.clone()));
        assert!(!crypto_is_locked(None), "one is still open");
        assert_eq!(crypto_open_vaults(), ["family"]);
        assert!(crypto_decrypt_entry(copy(), personal).is_err());

        crypto_lock();
        assert!(crypto_is_locked(family) && crypto_is_locked(None));
    }
}
