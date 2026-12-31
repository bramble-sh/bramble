//! macOS: the VEK in a data protection keychain item whose access control asks for Touch ID or a
//! paired Apple Watch, or with passcode fallback either of those or the login password. The iOS
//! design (clients/mobile/ios/App/App/BiometricVault.swift) on the same Security framework.
//!
//! Needs the signed app: the data protection keychain refuses a build without the
//! `keychain-access-groups` entitlement and its embedded provisioning profile, and `status` reports
//! that as unavailable so the webview never offers a toggle that can only fail.

use std::sync::mpsc;

use block2::RcBlock;
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use objc2::{
    class, msg_send,
    rc::{autoreleasepool, Retained},
    runtime::{AnyObject, Bool},
};
use objc2_foundation::NSString;
use security_framework::{
    access_control::{ProtectionMode, SecAccessControl},
    base::Error as SecError,
    item::{ItemClass, ItemSearchOptions, Limit, SearchResult},
    passwords::{delete_generic_password_options, set_generic_password_options},
    passwords_options::{AccessControlOptions, PasswordOptions},
};
use zeroize::Zeroizing;

use super::{install_vek, session_vek, BioError, BioResult, Status};

#[link(name = "LocalAuthentication", kind = "framework")]
extern "C" {}

const SERVICE: &str = "app.bramble.desktop.biometric";
/// The app's own group, as the provisioning profile grants it: team prefix, then bundle id.
const ACCESS_GROUP: &str = "BHGR3PP64J.app.bramble.desktop";

// LAPolicy. Watch is ...WithCompanion since macOS 15, same value.
const POLICY_BIOMETRICS: isize = 1;
const POLICY_OWNER: isize = 2;
const POLICY_WATCH: isize = 3;
const POLICY_BIOMETRICS_OR_WATCH: isize = 4;
// LABiometryType
const BIOMETRY_TOUCH_ID: isize = 1;
// LAError
const LA_BIOMETRY_LOCKOUT: isize = -8;

// OSStatus
const ERR_USER_CANCELED: i32 = -128;
const ERR_AUTH_FAILED: i32 = -25293;
const ERR_ITEM_NOT_FOUND: i32 = -25300;
const ERR_INTERACTION_NOT_ALLOWED: i32 = -25308;
const ERR_MISSING_ENTITLEMENT: i32 = -34018;

/// The label of an item written before the watch: Touch ID alone, or `.userPresence`. Its gate
/// isn't recorded, so the core's passcode setting picks the prompt.
const LEGACY_LABEL: &str = "Bramble vault key";

/// What opens an item. Fixed when it is written, and named in its label so an unlock asks for
/// exactly that without reading the item first, which can prompt. The AutoFill extension reads
/// the same labels (CredentialProviderViewController.swift).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Gate {
    /// Touch ID from the fingers enrolled when it was written, or the watch.
    TouchIdOrWatch,
    /// A Mac without Touch ID.
    Watch,
    /// `.userPresence`: Touch ID, the watch or the login password.
    Passcode,
}

impl Gate {
    const ALL: [Gate; 3] = [Gate::TouchIdOrWatch, Gate::Watch, Gate::Passcode];

    fn label(self) -> &'static str {
        match self {
            Gate::TouchIdOrWatch => "Bramble vault key (Touch ID or Apple Watch)",
            Gate::Watch => "Bramble vault key (Apple Watch)",
            Gate::Passcode => "Bramble vault key (Touch ID, Apple Watch or password)",
        }
    }

    fn access(self) -> AccessControlOptions {
        match self {
            Gate::TouchIdOrWatch => {
                AccessControlOptions::BIOMETRY_CURRENT_SET
                    | AccessControlOptions::WATCH
                    | AccessControlOptions::OR
            }
            Gate::Watch => AccessControlOptions::WATCH,
            Gate::Passcode => AccessControlOptions::USER_PRESENCE,
        }
    }

    fn policy(self) -> isize {
        match self {
            Gate::TouchIdOrWatch => POLICY_BIOMETRICS_OR_WATCH,
            Gate::Watch => POLICY_WATCH,
            Gate::Passcode => POLICY_OWNER,
        }
    }
}

fn account(vault_id: &str) -> String {
    format!("vek:{vault_id}")
}

fn query(vault_id: &str) -> ItemSearchOptions {
    let mut q = ItemSearchOptions::new();
    q.class(ItemClass::generic_password())
        .service(SERVICE)
        .account(&account(vault_id))
        .access_group(ACCESS_GROUP)
        .ignore_legacy_keychains();
    q
}

fn sec_failure(e: SecError) -> BioError {
    BioError::new("failed", format!("Keychain error {}", e.code()))
}

pub fn status() -> Status {
    autoreleasepool(|_| {
        if !entitled() {
            return Status::default();
        }
        let touch_id = touch_id_ready();
        let watch = can_evaluate(&la_context(), POLICY_WATCH).is_ok();
        // With neither, the gate would be the login password alone, mostly a weaker master
        // password. See docs/desktop-biometric-unlock.md.
        Status {
            available: touch_id || watch,
            biometry_type: match (touch_id, watch) {
                (true, false) => "touchId",
                (false, true) => "appleWatch",
                // Both, or neither: then it names what would turn this on.
                _ => "touchIdOrWatch",
            },
            biometry_enrolled: touch_id || watch,
        }
    })
}

fn touch_id_ready() -> bool {
    let ctx = la_context();
    let check = can_evaluate(&ctx, POLICY_BIOMETRICS);
    // Only meaningful after a canEvaluatePolicy call, which is why it is read second.
    let kind: isize = unsafe { msg_send![&*ctx, biometryType] };
    touch_id_set_up(check, kind)
}

/// Locked out still means set up, as on iOS: macOS wants the login password first, after too many
/// tries or on its own timer. Reported as missing, the switch read as turned off and Settings said
/// to set up Touch ID; offered, the unlock button names the way out.
fn touch_id_set_up(check: Result<(), isize>, kind: isize) -> bool {
    kind == BIOMETRY_TOUCH_ID && matches!(check, Ok(()) | Err(LA_BIOMETRY_LOCKOUT))
}

/// Whether this build may use the data protection keychain at all. A lookup of an item that never
/// exists answers "not found" for the signed app and "missing entitlement" for anything else.
fn entitled() -> bool {
    match query("probe")
        .load_attributes(true)
        .limit(Limit::Max(1))
        .search()
    {
        Ok(_) => true,
        Err(e) => e.code() != ERR_MISSING_ENTITLEMENT,
    }
}

/// Whether an item matching `q` exists, without ever prompting. Even an attribute read can make
/// macOS ask (its generic "needs to authenticate to continue" sheet, seen at launch before the
/// real unlock), so the read carries a context that may not show UI, and "would have needed you"
/// counts as present, as iOS's check does.
fn exists(q: &mut ItemSearchOptions) -> bool {
    let ctx = la_context();
    no_ui(&ctx);
    match q
        .local_authentication_context(Some(cf(&ctx)))
        .load_attributes(true)
        .limit(Limit::Max(1))
        .search()
    {
        Ok(found) => !found.is_empty(),
        Err(e) => e.code() == ERR_INTERACTION_NOT_ALLOWED,
    }
}

pub fn has(vault_id: &str) -> bool {
    autoreleasepool(|_| exists(&mut query(vault_id)))
}

/// The gate an item was written with, from its label; `None` for one from before the watch.
fn gate_of(vault_id: &str) -> Option<Gate> {
    Gate::ALL
        .into_iter()
        .find(|g| exists(query(vault_id).label(g.label())))
}

pub fn arm(vault_id: &str, allow_passcode: bool) -> BioResult<()> {
    let vek = session_vek(vault_id)?;
    // The gate is fixed at write time, so re-arming replaces the item rather than updating it.
    delete(vault_id)?;
    write_for(vault_id, vek.as_bytes(), allow_passcode)
}

fn write_for(vault_id: &str, secret: &[u8], allow_passcode: bool) -> BioResult<()> {
    let put = |gate: Gate| write(vault_id, secret, gate.access(), gate.label());
    if allow_passcode {
        return put(Gate::Passcode);
    }
    match put(Gate::TouchIdOrWatch) {
        // Touch ID's half needs Touch ID set up. Tried anyway when it is only out of reach (the
        // lid closed on an external display), so it comes back with the lid open.
        Err(_) if !touch_id_ready() => put(Gate::Watch),
        result => result,
    }
}

pub(crate) fn device_available() -> bool {
    autoreleasepool(|_| entitled())
}

// The common password already protects this item. It must not sync or migrate.
pub(crate) fn device_write(id: &str, sealed: &[u8]) -> BioResult<()> {
    write(
        &format!("device:{id}"),
        sealed,
        AccessControlOptions::empty(),
        "Bramble local unlock",
    )
}

pub(crate) fn device_read(id: &str) -> BioResult<Vec<u8>> {
    let result = query(&format!("device:{id}"))
        .load_data(true)
        .limit(Limit::Max(1))
        .search()
        .map_err(sec_failure)?;
    match result.into_iter().next() {
        Some(SearchResult::Data(bytes)) => Ok(bytes),
        _ => Err(BioError::unavailable()),
    }
}

pub(crate) fn device_delete(id: &str) {
    let _ = delete(&format!("device:{id}"));
}

pub(crate) fn group_create(id: &str) -> BioResult<Zeroizing<String>> {
    let secret = crate::local_unlock::random_id().map_err(|_| BioError::unavailable())?;
    write_for(&format!("group:{id}"), secret.as_bytes(), false)?;
    // Saving a Keychain item alone does not prove presence.
    let opened = group_open(id)?;
    if opened != secret {
        return Err(BioError::unavailable());
    }
    Ok(opened)
}

pub(crate) fn group_open(id: &str) -> BioResult<Zeroizing<String>> {
    let account = format!("group:{id}");
    match gate_of(&account) {
        Some(Gate::TouchIdOrWatch | Gate::Watch) => load(&account, false),
        _ => Err(BioError::unavailable()),
    }
}

pub(crate) fn group_delete(id: &str) {
    let _ = delete(&format!("group:{id}"));
}

pub fn unlock(vault_id: &str, allow_passcode: bool) -> BioResult<()> {
    install_vek(vault_id, load(vault_id, allow_passcode)?)
}

fn write(vault_id: &str, secret: &[u8], gate: AccessControlOptions, label: &str) -> BioResult<()> {
    let access = SecAccessControl::create_with_protection(
        Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
        gate.bits(),
    )
    .map_err(sec_failure)?;
    let mut opts = PasswordOptions::new_generic_password(SERVICE, &account(vault_id));
    opts.use_protected_keychain();
    opts.set_access_group(ACCESS_GROUP);
    opts.set_access_control(access);
    opts.set_label(label);
    set_generic_password_options(secret, opts).map_err(sec_failure)
}

fn load(vault_id: &str, allow_passcode: bool) -> BioResult<Zeroizing<String>> {
    autoreleasepool(|_| {
        let gate = gate_of(vault_id);
        let policy = match gate {
            Some(g) => g.policy(),
            None if allow_passcode => POLICY_OWNER,
            None => POLICY_BIOMETRICS,
        };
        // Authenticate first, as iOS does, so a cancel and a lockout are told apart, then read
        // the item with that context rather than letting the keychain prompt a second time.
        let ctx = la_context();
        // Without the password in the gate, the sheet's "Use Password…" only ends it.
        if policy != POLICY_OWNER {
            hide_fallback(&ctx);
        }
        evaluate(&ctx, policy, &crate::i18n::t("biometric.reason")).map_err(|code| {
            BioError::new(la_code(code), format!("Authentication failed ({code})"))
        })?;
        let found = query(vault_id)
            .local_authentication_context(Some(cf(&ctx)))
            .load_data(true)
            .limit(Limit::Max(1))
            .search();
        let vek = match found {
            Ok(results) => match results.into_iter().next() {
                Some(SearchResult::Data(bytes)) => {
                    let bytes = Zeroizing::new(bytes);
                    let vek = std::str::from_utf8(&bytes)
                        .map_err(|_| BioError::new("failed", "The stored key is unreadable"))?;
                    Zeroizing::new(vek.to_owned())
                }
                _ => return Err(BioError::new("no-secret", "No key stored for this vault")),
            },
            Err(e) if e.code() == ERR_ITEM_NOT_FOUND => {
                return Err(BioError::new("no-secret", "No key stored for this vault"))
            }
            // Authenticated, yet the item won't open: Touch ID's half killed by a change to the
            // enrolled fingers. It can never open that way again, so it goes.
            Err(e) if e.code() == ERR_AUTH_FAILED => {
                let _ = delete(vault_id);
                return Err(BioError::new(
                    "invalidated",
                    "Touch ID changed; the cached key was discarded",
                ));
            }
            Err(e) if e.code() == ERR_USER_CANCELED => {
                return Err(BioError::new("cancelled", "Cancelled"))
            }
            Err(e) => return Err(sec_failure(e)),
        };
        if gate.is_none() {
            upgrade(vault_id, &ctx, vek.as_bytes(), allow_passcode);
        }
        Ok(vek)
    })
}

/// Re-arms an item from before the watch with the context that just opened it, so the watch
/// works from the next unlock on. Never prompts: the context may no longer show UI, so a delete
/// that would need it fails and the old item stays.
fn upgrade(vault_id: &str, ctx: &AnyObject, secret: &[u8], allow_passcode: bool) {
    no_ui(ctx);
    if let Err(e) = query(vault_id)
        .local_authentication_context(Some(cf(ctx)))
        .delete()
    {
        log::info!(
            "[biometric] kept an older item: macOS refused the delete ({})",
            e.code()
        );
        return;
    }
    match write_for(vault_id, secret, allow_passcode) {
        Ok(()) => log::info!("[biometric] re-armed an older item for the watch"),
        Err(e) => {
            log::warn!("[biometric] re-arming an older item failed: {}", e.message);
            let old = if allow_passcode {
                AccessControlOptions::USER_PRESENCE
            } else {
                AccessControlOptions::BIOMETRY_CURRENT_SET
            };
            let _ = write(vault_id, secret, old, LEGACY_LABEL);
        }
    }
}

pub fn delete(vault_id: &str) -> BioResult<()> {
    let mut opts = PasswordOptions::new_generic_password(SERVICE, &account(vault_id));
    opts.use_protected_keychain();
    opts.set_access_group(ACCESS_GROUP);
    match delete_generic_password_options(opts) {
        Err(e) if e.code() != ERR_ITEM_NOT_FOUND => Err(sec_failure(e)),
        _ => Ok(()),
    }
}

/// The core's code for an LAError, by its documented value.
fn la_code(code: isize) -> &'static str {
    match code {
        // userCancel, appCancel, and userFallback, should a hidden "Use Password…" still show.
        -2 | -9 | -3 => "cancelled",
        // systemCancel (another app took focus), notInteractive.
        -4 | -1004 => "interrupted",
        -8 => "lockout",
        // passcodeNotSet, biometryNotAvailable, biometryNotEnrolled, watchNotAvailable,
        // biometryNotPaired (no Touch ID keyboard), biometryDisconnected (lid closed).
        -5 | -6 | -7 | -11 | -12 | -13 => "unavailable",
        _ => "failed",
    }
}

fn la_context() -> Retained<AnyObject> {
    unsafe { msg_send![class!(LAContext), new] }
}

fn no_ui(ctx: &AnyObject) {
    unsafe {
        let _: () = msg_send![ctx, setInteractionNotAllowed: Bool::YES];
    }
}

fn hide_fallback(ctx: &AnyObject) {
    let empty = NSString::from_str("");
    unsafe {
        let _: () = msg_send![ctx, setLocalizedFallbackTitle: &*empty];
    }
}

fn cf(ctx: &AnyObject) -> CFType {
    unsafe { CFType::wrap_under_get_rule(ctx as *const AnyObject as CFTypeRef) }
}

fn can_evaluate(ctx: &AnyObject, policy: isize) -> Result<(), isize> {
    let mut error: *mut AnyObject = std::ptr::null_mut();
    let ok: Bool = unsafe { msg_send![ctx, canEvaluatePolicy: policy, error: &mut error] };
    if ok.as_bool() {
        Ok(())
    } else {
        Err(error_code(error))
    }
}

/// Runs the prompt and waits for its answer. Commands run off the main thread, and the reply
/// arrives on a private queue, so blocking here holds up nothing else.
fn evaluate(ctx: &AnyObject, policy: isize, reason: &str) -> Result<(), isize> {
    let (tx, rx) = mpsc::channel();
    let reply = RcBlock::new(move |ok: Bool, error: *mut AnyObject| {
        let _ = tx.send(if ok.as_bool() {
            Ok(())
        } else {
            Err(error_code(error))
        });
    });
    let reason = NSString::from_str(reason);
    unsafe {
        let _: () =
            msg_send![ctx, evaluatePolicy: policy, localizedReason: &*reason, reply: &*reply];
    }
    rx.recv().unwrap_or(Err(0))
}

fn error_code(error: *mut AnyObject) -> isize {
    if error.is_null() {
        0
    } else {
        unsafe { msg_send![error, code] }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The Objective-C side for real, short of the prompt: wrong selector or argument types fail
    // here rather than on a user's Mac, and so does a policy this macOS doesn't know.
    #[test]
    fn asks_local_authentication_what_the_mac_has_without_prompting() {
        autoreleasepool(|_| {
            for policy in [
                POLICY_BIOMETRICS,
                POLICY_OWNER,
                POLICY_WATCH,
                POLICY_BIOMETRICS_OR_WATCH,
            ] {
                let ctx = la_context();
                hide_fallback(&ctx);
                let _ = can_evaluate(&ctx, policy);
                let kind: isize = unsafe { msg_send![&*ctx, biometryType] };
                assert!((0..=4).contains(&kind), "{kind}");
            }
        });
    }

    // The test binary carries no keychain-access-groups entitlement, like a dev build.
    #[test]
    fn an_unsigned_build_reports_the_gate_unavailable() {
        assert!(!entitled());
        assert!(!status().available);
        assert!(!has("0f8c2a6e-5b1d-4c7e-9a3f-2d6b8e1c4a90"));
        assert_eq!(gate_of("0f8c2a6e-5b1d-4c7e-9a3f-2d6b8e1c4a90"), None);
    }

    // What macOS 27.2 answered in a lockout that no failed touch caused: biometryType still Touch
    // ID, canEvaluatePolicy -8.
    #[test]
    fn a_locked_out_touch_id_is_still_set_up() {
        assert!(touch_id_set_up(Ok(()), BIOMETRY_TOUCH_ID));
        assert!(touch_id_set_up(Err(LA_BIOMETRY_LOCKOUT), BIOMETRY_TOUCH_ID));
        // biometryNotEnrolled, biometryNotAvailable, biometryDisconnected: not there to ask.
        for code in [-7, -6, -13] {
            assert!(!touch_id_set_up(Err(code), BIOMETRY_TOUCH_ID), "{code}");
        }
        assert!(!touch_id_set_up(Ok(()), 0));
        assert!(!touch_id_set_up(Err(LA_BIOMETRY_LOCKOUT), 0));
    }

    #[test]
    fn each_gate_prompts_for_what_its_item_accepts() {
        assert_eq!(Gate::TouchIdOrWatch.policy(), POLICY_BIOMETRICS_OR_WATCH);
        assert_eq!(Gate::Watch.policy(), POLICY_WATCH);
        assert_eq!(Gate::Passcode.policy(), POLICY_OWNER);
        for gate in Gate::ALL {
            SecAccessControl::create_with_protection(
                Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
                gate.access().bits(),
            )
            .unwrap_or_else(|e| panic!("{gate:?}: {}", e.code()));
        }
    }

    // The label is how an unlock and the AutoFill extension tell the gates apart, and an item
    // from before the watch must not pass for any of them.
    #[test]
    fn every_gate_has_its_own_label() {
        let labels: Vec<_> = Gate::ALL.iter().map(|g| g.label()).collect();
        for (i, label) in labels.iter().enumerate() {
            assert_ne!(*label, LEGACY_LABEL);
            assert!(!labels[i + 1..].contains(label), "{label}");
        }
    }

    #[test]
    fn maps_each_la_error_to_the_code_the_core_reads() {
        assert_eq!(la_code(-2), "cancelled");
        assert_eq!(la_code(-3), "cancelled");
        assert_eq!(la_code(-9), "cancelled");
        assert_eq!(la_code(-4), "interrupted");
        assert_eq!(la_code(-8), "lockout");
        assert_eq!(la_code(-7), "unavailable");
        assert_eq!(la_code(-11), "unavailable");
        assert_eq!(la_code(-13), "unavailable");
        assert_eq!(la_code(-1), "failed");
    }
}
