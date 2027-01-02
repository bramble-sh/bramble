//! The keys of the vaults that are open, one per vault.
//!
//! An operation names its vault and only ever gets that vault's key: with several open, a save that
//! finishes late can't seal one vault's entries under another's. `None` names the one vault of a
//! process that never opens two (the AutoFill extensions, the command line, the browser extension,
//! which keeps its keys itself). Where vaults are named nothing opens `None`, so an operation that
//! forgot to say which finds the vault locked. See docs/multiple-vaults.md, "Keeping several vaults
//! open".

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use base64::Engine;
use zeroize::Zeroizing;

use crate::{b64_decode, err, random_bytes, CryptoError, B64, KEY_LEN};

/// Boxed, so a map that grows moves pointers and leaves no key behind in the memory it frees.
type Key = Box<Zeroizing<[u8; KEY_LEN]>>;

fn keys() -> MutexGuard<'static, HashMap<String, Key>> {
    static KEYS: OnceLock<Mutex<HashMap<String, Key>>> = OnceLock::new();
    KEYS.get_or_init(Mutex::default).lock().unwrap()
}

fn name(vault: Option<&str>) -> &str {
    vault.unwrap_or_default()
}

/// Run `f` with the vault's key.
pub(crate) fn with_vek<F, R>(vault: Option<&str>, f: F) -> Result<R, CryptoError>
where
    F: FnOnce(&[u8]) -> Result<R, CryptoError>,
{
    let keys = keys();
    let key = keys
        .get(name(vault))
        .ok_or_else(|| err("vault is locked"))?;
    f(key.as_slice())
}

pub(crate) fn load_vek(vault: Option<&str>, bytes: &[u8]) -> Result<(), CryptoError> {
    if bytes.len() != KEY_LEN {
        return Err(err(format!("VEK must be {} bytes", KEY_LEN)));
    }
    // Filled in place: moving a filled array in would leave its bytes on the stack.
    keys()
        .entry(name(vault).to_owned())
        .or_insert_with(|| Box::new(Zeroizing::new([0u8; KEY_LEN])))
        .copy_from_slice(bytes);
    Ok(())
}

fn new_vek() -> Result<Zeroizing<[u8; KEY_LEN]>, CryptoError> {
    let mut vek = Zeroizing::new([0u8; KEY_LEN]);
    random_bytes(vek.as_mut_slice())?;
    Ok(vek)
}

pub(crate) fn generate(vault: Option<&str>) -> Result<String, CryptoError> {
    let vek = new_vek()?;
    load_vek(vault, vek.as_slice())?;
    Ok(B64.encode(vek.as_slice()))
}

/// A fresh key in place of the one held. Refused on a locked vault, also one locked meanwhile.
pub(crate) fn rotate(vault: Option<&str>) -> Result<String, CryptoError> {
    let vek = new_vek()?;
    keys()
        .get_mut(name(vault))
        .ok_or_else(|| err("vault is locked"))?
        .copy_from_slice(vek.as_slice());
    Ok(B64.encode(vek.as_slice()))
}

pub(crate) fn unlock(vault: Option<&str>, vek_b64: String) -> Result<(), CryptoError> {
    let vek_b64 = Zeroizing::new(vek_b64);
    load_vek(vault, &Zeroizing::new(b64_decode(&vek_b64)?))
}

pub(crate) fn is_locked(vault: Option<&str>) -> bool {
    !keys().contains_key(name(vault))
}

pub(crate) fn close(vault: Option<&str>) {
    keys().remove(name(vault));
}

pub(crate) fn close_all() {
    keys().clear();
}

/// Every open vault that has a name, in no particular order.
pub(crate) fn open() -> Vec<String> {
    keys().keys().filter(|id| !id.is_empty()).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::VEK_SLOT_LOCK;

    const PERSONAL: Option<&str> = Some("personal");
    const FAMILY: Option<&str> = Some("family");

    /// Both open, each with its own key, and the lock the other key tests hold.
    fn both_open() -> MutexGuard<'static, ()> {
        let held = VEK_SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        close_all();
        load_vek(PERSONAL, &[1; KEY_LEN]).unwrap();
        load_vek(FAMILY, &[2; KEY_LEN]).unwrap();
        held
    }

    fn first_byte(vault: Option<&str>) -> Option<u8> {
        with_vek(vault, |vek| Ok(vek[0])).ok()
    }

    #[test]
    fn each_vault_gets_its_own_key() {
        let _held = both_open();
        assert_eq!(first_byte(PERSONAL), Some(1));
        assert_eq!(first_byte(FAMILY), Some(2));
        let mut open = open();
        open.sort();
        assert_eq!(open, ["family", "personal"]);
        close_all();
    }

    #[test]
    fn an_operation_that_names_no_vault_gets_none_of_their_keys() {
        let _held = both_open();
        assert_eq!(first_byte(None), None);
        assert!(is_locked(None));
        close_all();
    }

    #[test]
    fn closing_one_leaves_the_other_open() {
        let _held = both_open();
        close(PERSONAL);
        assert!(is_locked(PERSONAL));
        assert_eq!(first_byte(FAMILY), Some(2));
        close(Some("never opened"));
        assert_eq!(first_byte(FAMILY), Some(2));
        close_all();
    }

    #[test]
    fn a_lock_closes_every_vault() {
        let _held = both_open();
        load_vek(None, &[3; KEY_LEN]).unwrap();
        close_all();
        assert!(is_locked(PERSONAL) && is_locked(FAMILY) && is_locked(None));
        assert!(open().is_empty());
    }

    #[test]
    fn rotating_changes_one_key_and_needs_the_vault_open() {
        let _held = both_open();
        let new = rotate(PERSONAL).unwrap();
        assert_eq!(with_vek(PERSONAL, |vek| Ok(B64.encode(vek))).unwrap(), new);
        assert_eq!(first_byte(FAMILY), Some(2));
        close(PERSONAL);
        assert!(rotate(PERSONAL).is_err());
        assert!(is_locked(PERSONAL));
        close_all();
    }

    #[test]
    fn what_one_vault_seals_another_cannot_open() {
        let _held = both_open();
        let sealed = crate::encrypt_with_vek_core(PERSONAL, "for me").unwrap();
        let open = |vault: Option<&str>| {
            crate::decrypt_with_vek(
                sealed.iv.clone(),
                sealed.ciphertext.clone(),
                vault.map(str::to_owned),
            )
        };
        assert_eq!(open(PERSONAL).unwrap(), "for me");
        assert!(open(FAMILY).is_err());
        assert!(open(None).is_err());
        close_all();
    }
}
