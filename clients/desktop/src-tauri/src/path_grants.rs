//! Paths a command may read or write, handed to the webview as single-use tokens. Each is a path
//! the user chose in a native dialog, or a file this crate wrote itself. The webview never names a
//! path: a script in a window could otherwise read any file into the vault, or write anywhere the
//! user can.

use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Mutex, MutexGuard},
};

type CmdResult<T> = Result<T, String>;

/// What a grant lets a command do with its path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Use {
    /// Read it into the vault: a file picked to attach, or one a KeePass import unpacked.
    Read,
    /// Write an export there: a path picked in the save dialog.
    Write,
}

struct Grant {
    path: PathBuf,
    for_use: Use,
    seq: u64,
}

/// A KeePass import grants one per attachment; past this the oldest go first.
const MAX_GRANTS: usize = 65_536;

static GRANTS: Mutex<BTreeMap<String, Grant>> = Mutex::new(BTreeMap::new());
static SEQ: Mutex<u64> = Mutex::new(0);

fn grants() -> MutexGuard<'static, BTreeMap<String, Grant>> {
    GRANTS.lock().unwrap_or_else(|e| e.into_inner())
}

/// A token for one `for_use` of `path`.
pub fn grant(for_use: Use, path: PathBuf) -> CmdResult<String> {
    let mut id = [0u8; 16];
    getrandom::fill(&mut id).map_err(|e| format!("path grant: {e}"))?;
    let token: String = id.iter().map(|b| format!("{b:02x}")).collect();
    let seq = {
        let mut seq = SEQ.lock().unwrap_or_else(|e| e.into_inner());
        *seq += 1;
        *seq
    };
    let mut grants = grants();
    if grants.len() >= MAX_GRANTS {
        let oldest = grants
            .iter()
            .min_by_key(|(_, g)| g.seq)
            .map(|(t, _)| t.clone());
        if let Some(oldest) = oldest {
            grants.remove(&oldest);
        }
    }
    grants.insert(token.clone(), Grant { path, for_use, seq });
    Ok(token)
}

/// The path behind `token`, once: the grant is spent whether or not it was for `for_use`.
pub fn take(for_use: Use, token: &str) -> CmdResult<PathBuf> {
    match grants().remove(token) {
        Some(g) if g.for_use == for_use => Ok(g.path),
        _ => Err("that file is no longer available; choose it again".into()),
    }
}

/// Spend every grant: on lock and at startup, with the decrypted copies.
pub fn clear() {
    grants().clear();
}

#[cfg(test)]
pub(crate) fn test_lock() -> MutexGuard<'static, ()> {
    // Locking a vault spends every grant, so not beside a test that does.
    crate::pairing::test_lock()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_grant_is_spent_by_its_first_use() {
        let _g = test_lock();
        let token = grant(Use::Read, PathBuf::from("/picked/scan.pdf")).unwrap();
        assert_eq!(token.len(), 32);
        assert_eq!(
            take(Use::Read, &token).unwrap(),
            PathBuf::from("/picked/scan.pdf")
        );
        assert!(take(Use::Read, &token).is_err());
    }

    #[test]
    fn a_grant_serves_only_its_own_use() {
        let _g = test_lock();
        let read = grant(Use::Read, PathBuf::from("/picked/scan.pdf")).unwrap();
        assert!(take(Use::Write, &read).is_err());
        // Spent by the wrong use too, so it can't be retried as the right one.
        assert!(take(Use::Read, &read).is_err());
    }

    #[test]
    fn a_path_is_not_a_token() {
        let _g = test_lock();
        grant(Use::Write, PathBuf::from("/Users/me/export.bramble")).unwrap();
        assert!(take(Use::Write, "/Users/me/export.bramble").is_err());
        assert!(take(Use::Write, "").is_err());
    }

    #[test]
    fn clear_spends_every_grant() {
        let _g = test_lock();
        let a = grant(Use::Read, PathBuf::from("/a")).unwrap();
        let b = grant(Use::Write, PathBuf::from("/b")).unwrap();
        clear();
        assert!(take(Use::Read, &a).is_err());
        assert!(take(Use::Write, &b).is_err());
    }
}
