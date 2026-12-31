//! The vaults open in this process, and everything it holds for one: its key, its autofill index,
//! its SSH keys, the clock its auto-lock runs on and what's decrypted on disk. A vault closes here,
//! so all of it goes at once, with or without a window.
//! See docs/multiple-vaults.md, "Keeping several vaults open".

use crate::{autolock, biometric, files, held_key, index_store, path_grants, socket, ssh_agent};

/// No vault is open. The key a joining device was sent opens none: it has no vault yet.
pub fn none() -> bool {
    vault_crypto::open_vaults().is_empty()
}

pub fn is_open(vault: &str) -> bool {
    !vault_crypto::is_locked(Some(vault.to_owned()))
}

/// Close one vault, or with no name the key a joining device was sent. `idle` is the auto-lock's,
/// the only one that keeps a key for the fingerprint (Linux).
pub fn close(vault: Option<&str>, idle: bool) {
    if let Some(vault) = vault {
        crate::local_unlock::closing(Some(vault));
        biometric::before_lock(vault, idle);
    }
    vault_crypto::close_vault(vault.map(str::to_owned));
    if let Some(vault) = vault {
        index_store::clear(vault);
        ssh_agent::forget_keys_of(vault);
        held_key::vault_closed(Some(vault));
    }
    autolock::closed(vault);
    if vault.is_some() {
        forget_files(vault.filter(|_| !none()));
    }
    socket::recheck_browsers();
}

/// The decrypted copies of a vault that closed, or with none left open every one, and the paths
/// the user picked.
fn forget_files(vault: Option<&str>) {
    if vault.is_none() {
        path_grants::clear();
    }
    files::sweep(vault);
}

pub fn close_all() {
    crate::local_unlock::closing(None);
    biometric::forget_all();
    vault_crypto::lock();
    index_store::clear_all();
    ssh_agent::forget_keys();
    held_key::vault_closed(None);
    autolock::closed_all();
    forget_files(None);
    socket::recheck_browsers();
}

#[cfg(test)]
pub mod testing {
    /// Open `vault` with a key of its own.
    pub fn open(vault: &str) {
        vault_crypto::generate_vek(Some(vault.to_owned())).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index_store::IndexEntry;

    fn holds(vault: &str) -> bool {
        is_open(vault)
            && index_store::secret_for(vault, "a").is_some()
            && autolock::last_used(vault).is_some()
    }

    fn open(vault: &str) {
        testing::open(vault);
        index_store::set(
            vault,
            vec![IndexEntry {
                id: "a".into(),
                ..Default::default()
            }],
        );
        autolock::opened(Some(vault));
    }

    #[test]
    fn closing_a_vault_drops_what_is_held_for_it_and_nothing_of_another() {
        let _g = crate::pairing::test_lock();
        close_all();
        open("personal");
        open("family");
        close(Some("personal"), false);
        assert!(!is_open("personal"));
        assert!(index_store::secret_for("personal", "a").is_none());
        assert!(autolock::last_used("personal").is_none());
        assert!(holds("family"));
        assert!(!none());
        close_all();
        assert!(none() && !holds("family"));
    }

    #[test]
    fn a_vaults_decrypted_files_go_as_it_closes_with_no_window_to_ask() {
        let _g = crate::pairing::test_lock();
        close_all();
        let cache = tempfile::tempdir().unwrap();
        files::set_cache(Some(cache.path()));
        const FAMILY: &str = "11111111-2222-4333-8444-555555555555";
        const WORK: &str = "22222222-2222-4333-8444-555555555555";
        let copy_in = |folder: &str| {
            let dir = cache.path().join("open").join(folder).join("token");
            std::fs::create_dir_all(&dir).unwrap();
            let copy = dir.join("scan.pdf");
            std::fs::write(&copy, b"plain").unwrap();
            copy
        };
        let grant = || path_grants::grant(path_grants::Use::Read, "/picked".into()).unwrap();
        let spent = |token: &str| path_grants::take(path_grants::Use::Read, token).is_err();

        open(FAMILY);
        open(WORK);
        let (family, work, import) = (copy_in(FAMILY), copy_in(WORK), copy_in("import"));
        let picked = grant();
        // The key a joining device was sent has no files.
        close(None, false);
        assert!(family.exists() && work.exists() && import.exists());
        close(Some(FAMILY), true);
        assert!(!family.exists() && work.exists() && import.exists());
        assert!(!spent(&picked));
        // The last one open takes what no vault has yet too.
        let picked = grant();
        close(Some(WORK), true);
        assert!(!work.exists() && !import.exists());
        assert!(spent(&picked));

        open(FAMILY);
        let (family, import, picked) = (copy_in(FAMILY), copy_in("import"), grant());
        close_all();
        assert!(!family.exists() && !import.exists());
        assert!(spent(&picked));
        files::set_cache(None);
    }

    #[test]
    fn a_joining_devices_key_opens_no_vault_and_goes_by_itself() {
        let _g = crate::pairing::test_lock();
        close_all();
        vault_crypto::generate_vek(None).unwrap();
        assert!(none());
        open("personal");
        close(None, false);
        assert!(vault_crypto::is_locked(None));
        assert!(holds("personal"));
        close_all();
    }
}
