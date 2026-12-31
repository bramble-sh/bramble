//! The operating system's credential store, where the desktop app keeps this device's sync keys,
//! and where the CLI reads them when it shares the app's folder (docs/cli.md, "Sharing the desktop
//! app's vaults"). One service name and one way of picking the store, so the two apps always look
//! in the same place. Caching, and which names each app may touch, stay with each app.

use std::sync::Arc;

use keyring_core::CredentialStore;
pub use keyring_core::{Entry, Error};
use serde::Serialize;

pub type Res<T> = Result<T, String>;

/// Shared with the desktop app's browser link, which was there first.
pub const SERVICE: &str = "app.bramble.desktop";

/// Which store is answering on this machine.
///
/// A ladder rather than a yes/no, because Linux has two mechanisms and a session may have either,
/// both, or neither, and because the difference is visible to the user as *when their backups
/// run*. The app climbs it and never asks: choosing between these needs knowledge of what a given
/// distribution's Secret Service guarantees versus what a kernel keyring does, which is not a
/// judgement to hand to someone who just wants their vault backed up. See
/// docs/cloud-storage-backups.md.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    /// The platform's own credential store: Keychain, Credential Manager, or Secret Service.
    Os,
    /// Linux kernel keyutils. Not at-rest storage: the key is linked into the session keyring and
    /// the per-UID persistent keyring, so it outlives an app restart and even a logout (subject to
    /// the persistent keyring's expiry, refreshed on every access), but not a reboot. The answer
    /// for sessions with no Secret Service on the bus: minimal window managers, headless boxes.
    Kernel,
    /// Nothing usable. Callers fall back to keeping secrets under the vault key.
    None,
}

/// Build an entry against a specific tier's backend.
///
/// Two functions rather than one with cfg'd arms: only Linux has more than one backend to pick from.
#[cfg(any(target_os = "macos", windows))]
pub fn entry(tier: Tier, account: &str) -> Res<Entry> {
    match tier {
        Tier::None => Err("no credential store on this system".into()),
        // Keychain or Credential Manager: the same store either way, so the tier picks nothing.
        Tier::Os | Tier::Kernel => os_entry(SERVICE, account).map_err(unavailable),
    }
}

/// An entry in the platform's own store: the login keychain, or Credential Manager. Both stores
/// name an item exactly as keyring 3 did (service and account; `account.service`), so what that
/// version wrote reads back.
#[cfg(any(target_os = "macos", windows))]
pub fn os_entry(service: &str, account: &str) -> Result<Entry, Error> {
    #[cfg(target_os = "macos")]
    let store: Arc<CredentialStore> = apple_native_keyring_store::keychain::Store::new()?;
    #[cfg(windows)]
    let store: Arc<CredentialStore> = windows_native_keyring_store::Store::new()?;
    Entry::new_in_store(&store, service, account)
}

/// Keep device enrollments out of roaming Windows profiles.
#[cfg(windows)]
pub fn local_entry(account: &str) -> Result<Entry, Error> {
    let store: Arc<CredentialStore> = windows_native_keyring_store::Store::new()?;
    let modifiers = std::collections::HashMap::from([("persistence", "local")]);
    Entry::new_in_store_with_modifiers(&store, SERVICE, account, &modifiers)
}

/// Each call makes its store, as keyring 3 connected per operation, so no session-bus
/// connection outlives the call that needed it.
#[cfg(target_os = "linux")]
pub fn entry(tier: Tier, account: &str) -> Res<Entry> {
    let store: Arc<CredentialStore> = match tier {
        Tier::Os => dbus_secret_service_keyring_store::Store::new().map_err(unavailable)?,
        // keyring 3 described a key as `keyring-rs:{user}@{service}`; this store defaults to a
        // `keyring:` prefix, under which the keys already there would not be found.
        Tier::Kernel => linux_keyutils_keyring_store::Store::new_with_configuration(
            &std::collections::HashMap::from([("prefix", "keyring-rs:")]),
        )
        .map_err(unavailable)?,
        Tier::None => return Err("no credential store on this system".into()),
    };
    Entry::new_in_store(&store, SERVICE, account).map_err(unavailable)
}

fn unavailable(e: Error) -> String {
    format!("credential store unavailable: {e}")
}

/// The value kept under `account`, or None for none.
pub fn get(tier: Tier, account: &str) -> Res<Option<String>> {
    match entry(tier, account)?.get_password() {
        Ok(raw) => Ok(Some(raw)),
        Err(Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("credential store read: {e}")),
    }
}

pub fn set(tier: Tier, account: &str, value: &str) -> Res<()> {
    entry(tier, account)?
        .set_password(value)
        .map_err(|e| format!("credential store write: {e}"))
}

/// Deleting what isn't there is not an error.
pub fn delete(tier: Tier, account: &str) -> Res<()> {
    match entry(tier, account)?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("credential store delete: {e}")),
    }
}

/// Does this backend answer at all? Reads a name that is never written, so nothing is created:
/// "no such entry" is the healthy response, and anything else means the store is not usable.
fn probes_ok(tier: Tier) -> bool {
    matches!(
        entry(tier, PROBE).map(|e| e.get_password()),
        Ok(Ok(_)) | Ok(Err(Error::NoEntry))
    )
}

/// A name that is never written, used only to ask a backend whether it is there.
const PROBE: &str = ".probe";

/// The best store this machine offers. Each call probes, so callers resolve it once: the answer
/// does not change while a process runs (a keyring appearing mid-session is rare enough to be
/// worth a restart).
pub fn best_tier() -> Tier {
    for candidate in [Tier::Os, Tier::Kernel] {
        // On anything but Linux the two candidates are the same backend, so one probe decides.
        if !cfg!(target_os = "linux") && candidate == Tier::Kernel {
            break;
        }
        if probes_ok(candidate) {
            return candidate;
        }
    }
    Tier::None
}

/// What the released app stored through keyring 3, read back through this version on the real
/// store, and the other way round. An item this version names even slightly differently would
/// look, to everyone who updates, like a lost pairing and lost backup credentials; one going back
/// a version would lose whatever this one wrote.
///
/// Windows and Linux run this in every `cargo test`. macOS only runs it inside a throwaway
/// keychain (`pnpm test:keychain-compat` makes one under a scratch home), because a plain run would
/// write to the login keychain that holds this Mac's real Bramble secrets.
#[cfg(test)]
mod keyring3_compat {
    use super::*;

    /// Not ASCII, so an encoding difference between the versions shows up as a mismatch.
    const OLD: &str = "written by keyring 3 · ключ 🔑";
    const NEW: &str = "written by keyring-core · ключ 🔑";

    fn account(case: &str) -> String {
        format!("compat-test-{case}-{}", std::process::id())
    }

    /// The entry the released app built for `account` on this tier.
    #[cfg(any(target_os = "macos", windows))]
    fn old_entry(_tier: Tier, account: &str) -> keyring3::Entry {
        keyring3::Entry::new(SERVICE, account).expect("keyring 3 builds an entry")
    }

    #[cfg(target_os = "linux")]
    fn old_entry(tier: Tier, account: &str) -> keyring3::Entry {
        let builder = match tier {
            Tier::Os => keyring3::secret_service::default_credential_builder(),
            Tier::Kernel => keyring3::keyutils::default_credential_builder(),
            Tier::None => unreachable!("no store to compare"),
        };
        let credential = builder
            .build(None, SERVICE, account)
            .expect("keyring 3 builds a credential");
        keyring3::Entry::new_with_credential(credential)
    }

    fn new_entry(tier: Tier, account: &str) -> Entry {
        entry(tier, account).expect("this version builds an entry")
    }

    fn gone_for_old(tier: Tier, account: &str) -> bool {
        matches!(
            old_entry(tier, account).get_password(),
            Err(keyring3::Error::NoEntry)
        )
    }

    /// Both directions on one store. Each case cleans up through both versions before it asserts,
    /// so a failure leaves nothing behind in a real store.
    fn compatible(tier: Tier) {
        // An item the released app wrote: read, overwritten in place, and deleted by this one.
        let a = account("old-first");
        old_entry(tier, &a)
            .set_password(OLD)
            .expect("keyring 3 writes");
        let read = new_entry(tier, &a).get_password();
        let overwrote = new_entry(tier, &a).set_password(NEW);
        let old_sees = old_entry(tier, &a).get_password();
        let deleted = new_entry(tier, &a).delete_credential();
        let gone = gone_for_old(tier, &a);
        let _ = old_entry(tier, &a).delete_credential();
        assert_eq!(read.expect("this version reads keyring 3's item"), OLD);
        overwrote.expect("this version overwrites keyring 3's item");
        assert_eq!(
            old_sees.expect("the overwrite landed on the same item"),
            NEW,
            "this version wrote a second item beside keyring 3's"
        );
        deleted.expect("this version deletes keyring 3's item");
        assert!(gone, "keyring 3's item survived this version's delete");

        // An item this version wrote, as found by the released app after a downgrade.
        let b = account("new-first");
        new_entry(tier, &b)
            .set_password(NEW)
            .expect("this version writes");
        let read = old_entry(tier, &b).get_password();
        let deleted = old_entry(tier, &b).delete_credential();
        let gone = matches!(new_entry(tier, &b).get_password(), Err(Error::NoEntry));
        let _ = new_entry(tier, &b).delete_credential();
        assert_eq!(read.expect("keyring 3 reads this version's item"), NEW);
        deleted.expect("keyring 3 deletes this version's item");
        assert!(gone, "this version's item survived keyring 3's delete");
    }

    #[cfg(windows)]
    #[test]
    fn credential_manager_items_cross_versions() {
        compatible(Tier::Os);
    }

    /// Kernel keyutils is there on any Linux, and is where keyring 4's new default name prefix
    /// would have lost every key. CI insists on it; a developer box without it says so and passes.
    #[cfg(target_os = "linux")]
    #[test]
    fn keyutils_items_cross_versions() {
        if !probes_ok(Tier::Kernel) {
            assert!(std::env::var_os("CI").is_none(), "no kernel keyring on CI");
            eprintln!("keyring3_compat: no kernel keyring here; skipped");
            return;
        }
        compatible(Tier::Kernel);
    }

    /// Only where a Secret Service is on the session bus, which CI runners have not.
    #[cfg(target_os = "linux")]
    #[test]
    fn secret_service_items_cross_versions() {
        if !probes_ok(Tier::Os) {
            eprintln!("keyring3_compat: no Secret Service on this bus; skipped");
            return;
        }
        compatible(Tier::Os);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn keychain_items_cross_versions() {
        let Some(scratch) = std::env::var_os("BRAMBLE_SCRATCH_KEYCHAIN") else {
            eprintln!("keyring3_compat: run through `pnpm test:keychain-compat`; skipped");
            return;
        };
        // Belt and braces: the default keychain must be the throwaway one, never login's.
        let out = std::process::Command::new("security")
            .args(["default-keychain", "-d", "user"])
            .output()
            .expect("security runs");
        let default = String::from_utf8_lossy(&out.stdout);
        assert!(
            default.contains(&*scratch.to_string_lossy()),
            "default keychain is {default}, not the scratch one; refusing to write"
        );
        compatible(Tier::Os);
    }
}
