//! The vault crypto core, as the desktop app exposes it (clients/desktop/src-tauri/src/crypto.rs).
//!
//! Thin wrappers over `vault_crypto`, linked natively. The vault key lives in this process and is
//! never handed to JavaScript: `export_vek` exists for pairing only, as on the desktop.

use serde::Deserialize;
use serde_json::Value;
use vault_crypto::{CryptoError, EncryptedPayload, PortableVault, WrappedFileKey};
use zeroize::Zeroizing;

use super::{args, CmdResult, Reply};

/// Core's messages are already sanitized (no key material), so they pass through as they are.
fn map<T: serde::Serialize>(r: Result<T, CryptoError>) -> CmdResult {
    Reply::json(r.map_err(|e| e.to_string())?)
}

/// The core hands a new key back to its caller; this process keeps it loaded, so the copy goes.
fn wipe(vek_b64: String) {
    drop(Zeroizing::new(vek_b64));
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VekB64 {
    vek_b64: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WrapPassword {
    password: Zeroizing<String>,
    salt_b64: String,
    slot_id_b64: String,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnwrapPassword {
    password: Zeroizing<String>,
    salt_b64: String,
    slot_id_b64: String,
    verifier_b64: String,
    wrap_iv_b64: String,
    wrapped_vek_b64: String,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyPassword {
    password: Zeroizing<String>,
    salt_b64: String,
    slot_id_b64: String,
    verifier_b64: String,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnwrapTwoFactor {
    password: Zeroizing<String>,
    payload_b64: String,
    secret_b64: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyTwoFactor {
    password: Zeroizing<String>,
    payload_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RewrapTwoFactor {
    password: Zeroizing<String>,
    payloads_b64: Vec<String>,
}

#[derive(Deserialize)]
struct MakeTwoFactor {
    password: Zeroizing<String>,
    factors: Vec<vault_crypto::NewFactor>,
}

#[derive(Deserialize)]
struct KeyFileText {
    text: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaintextJson {
    plaintext_json: String,
}

#[derive(Deserialize)]
struct Payload {
    payload: EncryptedPayload,
}

#[derive(Deserialize)]
struct Payloads {
    payloads: Vec<EncryptedPayload>,
}

#[derive(Deserialize)]
struct Plaintext {
    plaintext: String,
}

#[derive(Deserialize)]
struct VekSealed {
    iv: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MailboxKey {
    group_key_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MailboxSeal {
    group_key_b64: String,
    aad: String,
    plaintext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MailboxOpen {
    group_key_b64: String,
    aad: String,
    sealed_b64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealPortable {
    entries_json: String,
    password: Zeroizing<String>,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenPortable {
    password: Zeroizing<String>,
    file: PortableVault,
    magic_version: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenBackup {
    password: Zeroizing<String>,
    file: PortableVault,
    magic_version: Vec<u8>,
    entries: Vec<EncryptedPayload>,
    files: Vec<WrappedFileKey>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pkcs8 {
    pkcs8_b64: Zeroizing<String>,
}

pub fn dispatch(name: &str, raw: Value) -> CmdResult {
    match name {
        "is_locked" => Reply::json(vault_crypto::is_locked(None)),
        "lock" => {
            vault_crypto::lock();
            Ok(Reply::unit())
        }
        "generate_vek" => map(vault_crypto::generate_vek(None).map(wipe)),
        "unlock_with_vek" => {
            let a: VekB64 = args(raw)?;
            map(vault_crypto::unlock_with_vek(a.vek_b64.to_string(), None))
        }
        "export_vek" => map(vault_crypto::export_vek(None)),
        "generate_salt" => map(vault_crypto::generate_salt()),
        "generate_slot_id" => map(vault_crypto::generate_slot_id()),
        "wrap_vek_password" => {
            let a: WrapPassword = args(raw)?;
            map(vault_crypto::wrap_vek_password(
                a.password.to_string(),
                a.salt_b64,
                a.slot_id_b64,
                a.magic_version,
                None,
            ))
        }
        "unwrap_vek_password" => {
            let a: UnwrapPassword = args(raw)?;
            map(vault_crypto::unwrap_vek_password(
                a.password.to_string(),
                a.salt_b64,
                a.slot_id_b64,
                a.verifier_b64,
                a.wrap_iv_b64,
                a.wrapped_vek_b64,
                a.magic_version,
                None,
            ))
        }
        "verify_password_slot" => {
            let a: VerifyPassword = args(raw)?;
            map(vault_crypto::verify_password_slot(
                a.password.to_string(),
                a.salt_b64,
                a.slot_id_b64,
                a.verifier_b64,
                a.magic_version,
            ))
        }
        "unwrap_vek_two_factor" => {
            let a: UnwrapTwoFactor = args(raw)?;
            map(vault_crypto::two_factor_unlock(
                a.password.to_string(),
                a.payload_b64,
                a.secret_b64.to_string(),
                None,
            ))
        }
        "verify_two_factor_password" => {
            let a: VerifyTwoFactor = args(raw)?;
            map(vault_crypto::two_factor_password_matches(
                a.password.to_string(),
                a.payload_b64,
                None,
            ))
        }
        "rewrap_two_factor_slots" => {
            let a: RewrapTwoFactor = args(raw)?;
            map(vault_crypto::two_factor_rekey(
                a.password.to_string(),
                a.payloads_b64,
                None,
            ))
        }
        "make_two_factor_slots" => {
            let a: MakeTwoFactor = args(raw)?;
            map(vault_crypto::two_factor_make(
                a.password.to_string(),
                a.factors,
                None,
            ))
        }
        "read_key_file" => map(vault_crypto::two_factor_key_file(
            args::<KeyFileText>(raw)?.text.to_string(),
        )),
        "encrypt_entry" => map(vault_crypto::encrypt_entry(
            args::<PlaintextJson>(raw)?.plaintext_json,
            None,
        )),
        "decrypt_entry" => {
            let p = args::<Payload>(raw)?.payload;
            map(vault_crypto::decrypt_entry(
                p.ciphertext,
                p.iv,
                p.wrapped_dek,
                p.dek_iv,
                None,
            ))
        }
        // One call for the whole vault; an entry that fails is null, in order.
        "decrypt_entries" => map(vault_crypto::decrypt_entries_core(
            None,
            &args::<Payloads>(raw)?.payloads,
        )),
        "encrypt_with_vek" => map(vault_crypto::encrypt_with_vek(
            args::<Plaintext>(raw)?.plaintext,
            None,
        )),
        "decrypt_with_vek" => {
            let a: VekSealed = args(raw)?;
            map(vault_crypto::decrypt_with_vek(a.iv, a.ciphertext, None))
        }
        "mailbox_id" => map(vault_crypto::mailbox::mailbox_id(
            args::<MailboxKey>(raw)?.group_key_b64,
            None,
        )),
        "mailbox_seal" => {
            let a: MailboxSeal = args(raw)?;
            map(vault_crypto::mailbox::mailbox_seal(
                a.group_key_b64,
                a.aad,
                a.plaintext,
                None,
            ))
        }
        "mailbox_open" => {
            let a: MailboxOpen = args(raw)?;
            map(vault_crypto::mailbox::mailbox_open(
                a.group_key_b64,
                a.aad,
                a.sealed_b64,
                None,
            ))
        }
        // A .bramble file, under a key made for that file alone, never the vault's.
        "seal_portable_vault" => {
            let a: SealPortable = args(raw)?;
            map(vault_crypto::seal_portable_vault(
                a.entries_json,
                a.password.to_string(),
                a.magic_version,
            ))
        }
        // null is a wrong password, not an error.
        "open_portable_vault" => {
            let a: OpenPortable = args(raw)?;
            map(vault_crypto::open_portable_vault(
                a.password.to_string(),
                a.file,
                a.magic_version,
            ))
        }
        // A full backup merged into the open vault, as `import` from a .bramble does. None for a
        // wrong password.
        "open_vault_backup" => {
            let a: OpenBackup = args(raw)?;
            map(vault_crypto::open_vault_backup(
                a.password.to_string(),
                a.file,
                a.magic_version,
                a.entries,
                a.files,
                None,
            ))
        }
        // A passkey from another manager's export, so an import keeps it rather than dropping it.
        "passkey_import_pkcs8" => {
            let a: Pkcs8 = args(raw)?;
            map(vault_crypto::passkey_import_pkcs8(a.pkcs8_b64.to_string()))
        }
        other => Err(format!("unknown command crypto_{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn value(r: CmdResult) -> Value {
        match r.unwrap() {
            Reply::Json(v) => v,
            Reply::Bytes(_) => panic!("expected JSON"),
        }
    }

    // One test, because the vault key is process-wide state and tests run in parallel.
    #[test]
    fn a_password_slot_unlocks_and_entries_round_trip() {
        let magic = json!([86, 76, 84, 49]);
        value(dispatch("generate_vek", json!({})));
        let salt = value(dispatch("generate_salt", json!({})));
        let slot = value(dispatch("generate_slot_id", json!({})));
        let wrapped = value(dispatch(
            "wrap_vek_password",
            json!({ "password": "pw", "saltB64": salt, "slotIdB64": slot, "magicVersion": magic }),
        ));
        let sealed = value(dispatch(
            "encrypt_entry",
            json!({ "plaintextJson": "{\"n\":1}" }),
        ));
        dispatch("lock", json!({})).unwrap();
        assert_eq!(value(dispatch("is_locked", json!({}))), json!(true));

        let unwrap = |password: &str| {
            value(dispatch(
                "unwrap_vek_password",
                json!({
                    "password": password, "saltB64": salt, "slotIdB64": slot,
                    "verifierB64": wrapped["verifier"], "wrapIvB64": wrapped["wrapIv"],
                    "wrappedVekB64": wrapped["wrappedVek"], "magicVersion": magic,
                }),
            ))
        };
        assert_eq!(unwrap("wrong"), json!(false));
        assert_eq!(unwrap("pw"), json!(true));
        assert_eq!(
            value(dispatch(
                "decrypt_entries",
                json!({ "payloads": [sealed, sealed] })
            )),
            json!(["{\"n\":1}", "{\"n\":1}"])
        );
        dispatch("lock", json!({})).unwrap();
        assert!(dispatch("decrypt_entry", json!({ "payload": sealed })).is_err());

        a_two_factor_slot_unlocks_with_both_halves();
    }

    // The key file's slot from packages/core-rust/tests/fixtures/two-factor.json.
    fn a_two_factor_slot_unlocks_with_both_halves() {
        let payload = concat!(
            "AQEDMDEyMzQ1Njc4OTo7PD0+PyAhIiMkJSYnKCkqKywtLi8ABEs3UU3Le++o2nF715bSgrU9pJRz",
            "mZw97EFqukJmRWMkTTGTZQMEBQYHCAkKCwwNDoSqZldior37TMlNzHbY6pqWaogVEOopxoaZd7RB",
            "ige2t0aNMe0WY2+ymGsoOAxEsnN0dXZ3eHl6e3x9fk2EEKsrzJ7Nu1+4XDW+JBZ80D4MLig6AtqV",
            "o+VCRkQDQeseQoJx/1WskNpOYZOfbQ==",
        );
        let unwrap = |password: &str| {
            value(dispatch(
                "unwrap_vek_two_factor",
                json!({
                    "password": password, "payloadB64": payload,
                    "secretB64": "XWn0LeH3crmO5vdMwMmt2q3G4O1y0irA6CbTfOXAJX4=",
                }),
            ))
        };
        assert_eq!(unwrap("wrong"), json!(false));
        assert_eq!(unwrap("caf\u{e9} horse"), json!(true));
        assert_eq!(
            value(dispatch("export_vek", json!({}))),
            json!("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=")
        );
        assert_eq!(
            value(dispatch(
                "verify_two_factor_password",
                json!({ "password": "wrong", "payloadB64": payload })
            )),
            json!(false)
        );
        let made = value(dispatch(
            "rewrap_two_factor_slots",
            json!({ "password": "new", "payloadsB64": [payload, "AA=="] }),
        ));
        assert!(made[0].is_string());
        assert_eq!(made[1], Value::Null);
        assert_eq!(
            value(dispatch(
                "read_key_file",
                json!({ "text": "K7QM-0123-4567-89AB-CDEF-GHJK-MNPQ-RS1B" })
            )),
            json!({
                "found": "ok", "keyId": "K7QM",
                "secret": "XWn0LeH3crmO5vdMwMmt2q3G4O1y0irA6CbTfOXAJX4=",
            })
        );
        dispatch("lock", json!({})).unwrap();
    }

    #[test]
    fn unknown_commands_and_bad_arguments_are_errors() {
        assert!(dispatch("nope", json!({})).is_err());
        assert!(dispatch("encrypt_entry", json!({ "wrong": 1 })).is_err());
    }
}
