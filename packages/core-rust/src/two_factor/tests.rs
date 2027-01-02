use super::*;
use crate::tests::VEK_SLOT_LOCK;
use serde_json::Value;

// Made by a second implementation of the format, in Node.
const VECTORS: &str = include_str!("../../tests/fixtures/two-factor.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn unhex(v: &Value) -> Vec<u8> {
    let s = v.as_str().unwrap();
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn key(v: &Value) -> Key {
    key_from(&unhex(v)).unwrap()
}

fn text<'a>(v: &'a Value, name: &str) -> &'a str {
    v[name].as_str().unwrap()
}

fn slots(v: &Value) -> &Vec<Value> {
    v["slots"].as_array().unwrap()
}

#[test]
fn every_key_and_byte_matches_the_other_implementation() {
    let v = vectors();
    let salt: [u8; SALT_LEN] = unhex(&v["salt"]).try_into().unwrap();
    let password_key = password_key(text(&v, "password"), &salt).unwrap();
    assert_eq!(*password_key, *key(&v["passwordKey"]));
    let vek = key(&v["vek"]);
    for s in slots(&v) {
        let name = text(s, "name");
        let payload = unhex(&s["payload"]);
        let secret = key(&s["factorSecret"]);
        let params = unhex(&s["params"]);
        let new = NewSlot {
            factor: s["factor"].as_u64().unwrap() as u8,
            params: &params,
            salt: &salt,
            slot_id: unhex(&s["slotId"]).try_into().unwrap(),
            wrap_iv: unhex(&s["wrapIv"]).try_into().unwrap(),
            sealed_iv: unhex(&s["sealedIv"]).try_into().unwrap(),
        };
        let slot = parse(&payload).unwrap();
        let keys = SlotKeys::new(&password_key, &secret, slot.header).unwrap();
        assert_eq!(keys.0[..KEY_LEN], unhex(&s["macKey"]), "{name}");
        assert_eq!(keys.wrap_key(), unhex(&s["wrapKey"]), "{name}");
        assert_eq!(
            seal_key(vek.as_slice(), slot.header).unwrap(),
            key(&s["sealKey"]),
            "{name}"
        );
        assert_eq!(
            build(&new, &password_key, &secret, vek.as_slice()).unwrap(),
            payload,
            "{name}"
        );
        assert_eq!(
            open_sealed(vek.as_slice(), &slot).unwrap(),
            secret,
            "{name}"
        );
    }
}

#[test]
fn opens_with_both_halves_and_with_neither_alone() {
    let v = vectors();
    let slot = &slots(&v)[0];
    let payload = unhex(&slot["payload"]);
    let secret = key(&slot["factorSecret"]);
    let vek = unhex(&v["vek"]);
    for typed in ["password", "passwordNfd"] {
        let opened = unwrap(text(&v, typed), &payload, &secret).unwrap().unwrap();
        assert_eq!(*opened, vek, "{typed}");
    }
    assert!(unwrap("another password", &payload, &secret)
        .unwrap()
        .is_none());
    let other = Zeroizing::new([0u8; KEY_LEN]);
    assert!(unwrap(text(&v, "password"), &payload, &other)
        .unwrap()
        .is_none());
}

#[test]
fn a_changed_header_bit_opens_nothing() {
    let v = vectors();
    let salt = unhex(&v["salt"]);
    let vek = key(&v["vek"]);
    let password_key = key(&v["passwordKey"]);
    for s in slots(&v).iter().take(3) {
        let good = unhex(&s["payload"]);
        let secret = key(&s["factorSecret"]);
        for bit in 0..parse(&good).unwrap().header.len() * 8 {
            let mut bad = good.clone();
            bad[bit / 8] ^= 1 << (bit % 8);
            // `frame` lets more through than `parse`, and what it lets through can be made again.
            let Some(slot) = frame(&bad) else { continue };
            assert!(
                open_sealed(vek.as_slice(), &slot).is_none(),
                "sealed opened at bit {bit}"
            );
            if slot.salt != salt {
                continue; // another password key, so nothing here could match
            }
            let keys = SlotKeys::new(&password_key, &secret, slot.header).unwrap();
            assert_ne!(keys.verifier(slot.slot_id), slot.verifier, "bit {bit}");
            assert!(
                aes_decrypt(keys.wrap_key(), &slot.wrap_iv, slot.wrapped_vek).is_err(),
                "the key opened at bit {bit}"
            );
        }
    }
}

#[test]
fn a_slot_it_cant_use_is_told_from_one_it_can() {
    let v = vectors();
    for (name, payload) in v["unusable"].as_object().unwrap() {
        assert!(parse(&unhex(payload)).is_none(), "{name}");
    }
    for s in slots(&v) {
        assert!(parse(&unhex(&s["payload"])).is_some());
    }
}

#[test]
fn a_damaged_slot_is_an_error_and_not_a_wrong_password() {
    let v = vectors();
    let s = &slots(&v)[2];
    let mut payload = unhex(&s["payload"]);
    let at = payload.len() - (SEALED_LEN + IV_LEN + 1); // the last byte of wrappedVek
    payload[at] ^= 1;
    let secret = key(&s["factorSecret"]);
    assert!(unwrap(text(&v, "password"), &payload, &secret).is_err());
    assert!(unwrap("another password", &payload, &secret)
        .unwrap()
        .is_none());
}

#[test]
fn an_open_vault_checks_and_changes_the_password_without_the_factor() {
    let _guard = VEK_SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let v = vectors();
    let b64 = |v: &Value| B64.encode(unhex(v));
    let payloads: Vec<String> = slots(&v).iter().map(|s| b64(&s["payload"])).collect();
    let password = text(&v, "password").to_string();

    crate::lock();
    assert!(two_factor_password_matches(password.clone(), payloads[0].clone(), None).is_err());
    let secret = b64(&slots(&v)[0]["factorSecret"]);
    assert!(!two_factor_unlock("no".into(), payloads[0].clone(), secret.clone(), None).unwrap());
    assert!(crate::is_locked(None));
    assert!(two_factor_unlock(password.clone(), payloads[0].clone(), secret, None).unwrap());

    let matches =
        |pw: &str, p: &str| two_factor_password_matches(pw.into(), p.into(), None).unwrap();
    assert_eq!(matches(&password, &payloads[1]), Some(true));
    assert_eq!(matches("no", &payloads[1]), Some(false));

    // One from a newer build, still in this layout: a factor it doesn't know is made again as it is.
    let vek = key(&v["vek"]);
    let secret = Zeroizing::new([7u8; KEY_LEN]);
    let newer = NewSlot {
        factor: 9,
        params: b"whatever a newer build puts here",
        salt: &[1; SALT_LEN],
        slot_id: [2; SLOT_ID_LEN],
        wrap_iv: [3; IV_LEN],
        sealed_iv: [4; IV_LEN],
    };
    let p = password_key(&password, newer.salt).unwrap();
    let mut asked = payloads.clone();
    asked.push(B64.encode(build(&newer, &p, &secret, vek.as_slice()).unwrap()));
    asked.push(b64(&v["unusable"]["another layout"]));

    let made = rekey_core(None, "a new password", &asked).unwrap();
    assert_eq!(made.len(), 7);
    assert!(made[6].is_none(), "another layout can't be made again");
    let made: Vec<Vec<u8>> = made
        .iter()
        .flatten()
        .map(|p| B64.decode(p).unwrap())
        .collect();
    let salts: std::collections::HashSet<_> = made
        .iter()
        .map(|p| frame(p).unwrap().salt.to_vec())
        .collect();
    assert_eq!(salts.len(), 1, "one password, one salt");
    for (i, s) in slots(&v).iter().enumerate() {
        let slot = parse(&made[i]).unwrap();
        assert_eq!(slot.params, unhex(&s["params"]));
        assert_ne!(slot.slot_id, unhex(&s["slotId"]));
    }
    let slot = &slots(&v)[1];
    let opened = unwrap("a new password", &made[1], &key(&slot["factorSecret"]))
        .unwrap()
        .unwrap();
    assert_eq!(*opened, unhex(&v["vek"]));
    assert!(unwrap(&password, &made[1], &key(&slot["factorSecret"]))
        .unwrap()
        .is_none());
    assert_eq!(
        (
            frame(&made[5]).unwrap().factor,
            frame(&made[5]).unwrap().params
        ),
        (9, newer.params)
    );

    // Another vault's key: it can't tell, and makes nothing.
    load_vek(None, &[9; KEY_LEN]).unwrap();
    assert_eq!(matches(&password, &payloads[1]), None);
    assert!(rekey_core(None, "a new password", &payloads)
        .unwrap()
        .iter()
        .all(Option::is_none));
    crate::lock();
}

fn new_factor(slot: &Value) -> NewFactor {
    NewFactor {
        factor: slot["factor"].as_u64().unwrap() as u8,
        params_b64: B64.encode(unhex(&slot["params"])),
        secret_b64: B64.encode(unhex(&slot["factorSecret"])),
    }
}

#[test]
fn an_open_vault_makes_slots_that_open_it_with_both_halves() {
    let _held = VEK_SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let v = vectors();
    let vek = key(&v["vek"]);
    load_vek(None, vek.as_slice()).unwrap();
    let given: Vec<&Value> = slots(&v)
        .iter()
        .filter(|s| s["factor"] != u64::from(FACTOR_DEVICE))
        .collect();
    assert!(given.len() >= 2);
    let factors: Vec<NewFactor> = given.iter().map(|s| new_factor(s)).collect();
    let made = make_core(None, "a new password", &factors).unwrap();
    assert_eq!(made.len(), given.len());

    let made: Vec<Vec<u8>> = made.iter().map(|p| B64.decode(p).unwrap()).collect();
    let salt = parse(&made[0]).unwrap().salt.to_vec();
    assert_ne!(salt, unhex(&v["salt"]));
    for (payload, from) in made.iter().zip(&given) {
        let slot = parse(payload).unwrap();
        assert_eq!(slot.params, unhex(&from["params"]));
        assert_eq!(slot.salt, salt, "one password, one salt");
        let secret = key(&from["factorSecret"]);
        let opened = unwrap("a new password", payload, &secret).unwrap().unwrap();
        assert_eq!(*opened, *vek);
        assert!(unwrap("another password", payload, &secret)
            .unwrap()
            .is_none());
        let other = key_from(&[7; KEY_LEN]).unwrap();
        assert!(unwrap("a new password", payload, &other).unwrap().is_none());
    }
}

#[test]
fn makes_no_slot_it_could_not_open_or_should_not_see() {
    let _held = VEK_SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let v = vectors();
    load_vek(None, key(&v["vek"]).as_slice()).unwrap();
    let of = |factor: u8| {
        slots(&v)
            .iter()
            .find(|s| s["factor"] == u64::from(factor))
            .map(new_factor)
            .unwrap()
    };
    assert!(make_core(None, "pw", &[of(FACTOR_DEVICE)]).is_err());
    let bad = [
        NewFactor {
            factor: 9,
            ..of(FACTOR_KEY_FILE)
        },
        NewFactor {
            params_b64: B64.encode("ABCU"),
            ..of(FACTOR_KEY_FILE)
        },
        NewFactor {
            secret_b64: B64.encode([1; 31]),
            ..of(FACTOR_KEY_FILE)
        },
    ];
    for factor in bad {
        // One bad factor makes none, rather than a vault missing one it was given.
        assert!(make_core(None, "pw", &[of(FACTOR_KEY_FILE), factor]).is_err());
    }
    assert!(make_core(None, "\u{378}", &[of(FACTOR_KEY_FILE)]).is_err());
    crate::lock();
    assert!(make_core(None, "pw", &[of(FACTOR_KEY_FILE)]).is_err());
}

#[test]
fn a_new_password_takes_only_characters_that_will_normalize_the_same_later() {
    assert!(check_new_password("caf\u{e9} \u{1f600} \u{e000}").is_ok());
    let refused = check_new_password("\u{378}").unwrap_err().to_string();
    assert!(refused.starts_with(PASSWORD_UNSUPPORTED));
}

#[test]
fn a_backup_opens_with_both_halves_and_leaves_the_open_vault_alone() {
    let _guard = VEK_SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let v = vectors();
    let s = &slots(&v)[2];
    load_vek(None, &[9; KEY_LEN]).unwrap();
    let iv = [5u8; IV_LEN];
    let mut file = crate::PortableVault {
        slot_id: String::new(),
        salt: String::new(),
        verifier: String::new(),
        wrap_iv: String::new(),
        wrapped_vek: String::new(),
        entries_iv: B64.encode(iv),
        entries_ciphertext: B64.encode(aes_encrypt(&unhex(&v["vek"]), &iv, b"{}").unwrap()),
        two_factor: Some(TwoFactorOpen {
            payload: B64.encode(unhex(&s["payload"])),
            secret: B64.encode(unhex(&s["factorSecret"])),
        }),
    };
    let open = |pw: &str, f: &crate::PortableVault| {
        crate::open_portable_vault_core(pw, f, VERIFIER_PREFIX)
    };
    let password = text(&v, "password");
    assert_eq!(open(password, &file).unwrap().as_deref(), Some("{}"));
    assert_eq!(open("no", &file).unwrap(), None);
    assert_eq!(
        with_vek(None, key_from).unwrap(),
        key_from(&[9; KEY_LEN]).unwrap()
    );

    // Without the slot, the empty password fields open nothing.
    file.two_factor = None;
    assert!(!matches!(open(password, &file), Ok(Some(_))));
    crate::lock();
}

#[test]
fn reads_a_key_file_however_it_comes() {
    let v = &vectors()["keyFile"];
    let code = text(v, "code");
    let ok = KeyFile {
        found: "ok".into(),
        key_id: text(v, "keyId").into(),
        secret: B64.encode(unhex(&v["factorSecret"])),
    };
    let line = format!("bramble-key-1 {code}");
    let intro = "Bramble key file. Keep it apart from your vault and its backups.";
    let mut good = vec![
        code.to_string(),
        format!("  {code}\n"),
        line.clone(),
        format!("{intro}\n{line}\n"),
        format!("\u{feff}{intro}\r\n  {line}  \r\n"),
        format!("bramble-key-2 something\n{line}"),
        format!("{line}\nbramble-key-1 not this one"),
    ];
    good.extend(
        v["same"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().to_string()),
    );
    for t in good {
        assert_eq!(read_key_file(&t).unwrap(), ok, "{t:?}");
    }

    let mut bad: Vec<String> = v["refused"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().into())
        .collect();
    bad.extend([
        format!("bramble-key-1 {code} and more"),
        format!("bramble-key-1 not this one\n{line}"),
        format!("{line}{}", " ".repeat(KEY_FILE_MAX)),
        "bramble-key-x".into(),
    ]);
    for t in bad {
        assert_eq!(
            read_key_file(&t).unwrap(),
            KeyFile::without_key("not-a-key-file"),
            "{t:?}"
        );
    }
    let newer = read_key_file(&format!("{intro}\nbramble-key-2 abc")).unwrap();
    assert_eq!(newer, KeyFile::without_key("newer"));
}
