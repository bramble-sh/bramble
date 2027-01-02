//! macOS and Linux: CTAP2 over USB HID through authenticator-rs, the stack Firefox itself runs
//! there. PRF goes in as PRF values, so the library applies WebAuthn's PRF-to-hmac-secret hash, the
//! same bytes a browser gets for the same credential (measured in the 2026-12-05 spike). Each
//! slot's own salt rides `eval_by_credential`, so several keys still cost one prompt. The PIN comes
//! with the request, typed in Bramble; when the library asks for it again it was wrong, and the
//! screen asks the user rather than anything here.

use super::{
    encode_secret, not_allowed, CreateOut, CreateReq, Emit, GetOut, GetReq, KeyError, SecurityKeys,
    Status, B64, TIMEOUT_MS,
};
use authenticator::authenticatorservice::{AuthenticatorService, RegisterArgs, SignArgs};
use authenticator::crypto::COSEAlgorithm;
use authenticator::ctap2::attestation::AuthenticatorDataFlags;
use authenticator::ctap2::commands::StatusCode;
use authenticator::ctap2::server::{
    AuthenticationExtensionsClientInputs, AuthenticationExtensionsPRFInputs,
    AuthenticationExtensionsPRFValues, PublicKeyCredentialDescriptor,
    PublicKeyCredentialParameters, PublicKeyCredentialUserEntity, RelyingParty,
    ResidentKeyRequirement, Transport, UserVerificationRequirement,
};
use authenticator::errors::{AuthenticatorError, CommandError, HIDError, PinError, U2FTokenError};
use authenticator::statecallback::StateCallback;
use authenticator::{Pin, RegisterResult, SignResult, StatusPinUv, StatusUpdate};
use base64::Engine as _;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// How long a key may say nothing before the screen asks for a touch anyway. The library reports a
/// touch it waits for, but not a fingerprint; checking a typed PIN takes less than this.
const SILENCE: Duration = Duration::from_millis(if cfg!(test) { 20 } else { 1000 });

/// The key, as a ceremony sees it: blocking calls, so a test can stand in for the hardware.
pub trait Token: Send + Sync {
    fn register(
        &self,
        timeout_ms: u64,
        args: RegisterArgs,
        status: Sender<StatusUpdate>,
    ) -> Result<RegisterResult, AuthenticatorError>;
    fn sign(
        &self,
        timeout_ms: u64,
        args: SignArgs,
        status: Sender<StatusUpdate>,
    ) -> Result<SignResult, AuthenticatorError>;
    fn set_pin(
        &self,
        timeout_ms: u64,
        pin: Pin,
        status: Sender<StatusUpdate>,
    ) -> Result<(), AuthenticatorError>;
    fn cancel(&self);
    /// Whether a key is plugged in, so the screen asks for one only when none is.
    fn present(&self) -> bool {
        true
    }
}

/// Every USB key plugged in. The service lock is held only while a request starts, never while
/// it waits, so a cancel always gets through.
pub struct HidToken(Mutex<AuthenticatorService>);

impl HidToken {
    pub fn open() -> Result<Arc<dyn Token>, KeyError> {
        let mut service =
            AuthenticatorService::new().map_err(|e| KeyError::new("Internal", e.to_string()))?;
        service.add_u2f_usb_hid_platform_transports();
        Ok(Arc::new(HidToken(Mutex::new(service))))
    }

    fn service(&self) -> std::sync::MutexGuard<'_, AuthenticatorService> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Start a callback-style request and wait for its answer.
fn wait<T: Send + 'static>(
    start: impl FnOnce(StateCallback<authenticator::Result<T>>) -> authenticator::Result<()>,
) -> Result<T, AuthenticatorError> {
    let (tx, rx) = channel();
    start(StateCallback::new(Box::new(move |result| {
        let _ = tx.send(result);
    })))?;
    rx.recv()
        .unwrap_or(Err(AuthenticatorError::CancelledByUser))
}

impl Token for HidToken {
    fn register(
        &self,
        timeout_ms: u64,
        args: RegisterArgs,
        status: Sender<StatusUpdate>,
    ) -> Result<RegisterResult, AuthenticatorError> {
        wait(|done| self.service().register(timeout_ms, args, status, done))
    }

    fn sign(
        &self,
        timeout_ms: u64,
        args: SignArgs,
        status: Sender<StatusUpdate>,
    ) -> Result<SignResult, AuthenticatorError> {
        wait(|done| self.service().sign(timeout_ms, args, status, done))
    }

    fn set_pin(
        &self,
        timeout_ms: u64,
        pin: Pin,
        status: Sender<StatusUpdate>,
    ) -> Result<(), AuthenticatorError> {
        wait(|done| self.service().set_pin(timeout_ms, pin, status, done))
    }

    fn cancel(&self) {
        let _ = self.service().cancel();
    }

    fn present(&self) -> bool {
        key_present()
    }
}

/// PIN trouble the library can only report by asking for the PIN again. Nothing here answers, so
/// the request ends, and this says why.
#[derive(Clone, Copy, Debug, PartialEq)]
enum PinTrouble {
    Wrong(Option<u8>),
    Required,
}

type Trouble = Arc<Mutex<Option<PinTrouble>>>;

fn pin_required() -> KeyError {
    KeyError::new("PinRequired", "Enter your security key's PIN.")
}

/// A failed request, named for the screen. A cancel wins whatever the library reports on the way
/// out (on macOS, an I/O error once the device is dropped); then PIN trouble; then WebAuthn's names.
fn explain(error: AuthenticatorError, trouble: &Trouble, cancelled: &AtomicBool) -> KeyError {
    if cancelled.load(Ordering::SeqCst) {
        return not_allowed();
    }
    if matches!(error, AuthenticatorError::CancelledByUser) {
        match *trouble.lock().unwrap_or_else(|e| e.into_inner()) {
            Some(PinTrouble::Wrong(left)) => return KeyError::wrong_pin(left),
            Some(PinTrouble::Required) => return pin_required(),
            None => {}
        }
    }
    map_error(error)
}

/// Take the key for one ceremony. The cancel flag lets a cancel win over whatever error the
/// library reports on the way out, and stops a ceremony from starting another request after it.
fn begin_turn<'a>(
    keys: &'a SecurityKeys,
    token: &Arc<dyn Token>,
) -> Result<(super::Guard<'a>, Arc<AtomicBool>), KeyError> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let (canceller, flag) = (token.clone(), cancelled.clone());
    let turn = keys.begin(Box::new(move || {
        flag.store(true, Ordering::SeqCst);
        canceller.cancel();
    }))?;
    Ok((turn, cancelled))
}

/// Add a key with its PIN: one touch. Most keys give the secret only on a read, so the read
/// follows at once with the same PIN and user presence off: the touch that created the key a
/// moment ago is the user's. A key with no PIN gets `new_pin` first. No PIN at all is for a key
/// that reads a fingerprint instead; one that can't asks for its PIN.
pub fn create(
    keys: &Arc<SecurityKeys>,
    token: Arc<dyn Token>,
    emit: Emit,
    req: CreateReq,
) -> Result<CreateOut, KeyError> {
    let (_turn, cancelled) = begin_turn(keys, &token)?;
    let finished = Arc::new(AtomicBool::new(false));
    let trouble: Trouble = Arc::default();
    let watch = |touch, presence| listen(&emit, &finished, &trouble, &token, touch, presence);
    let fail = |e| explain(e, &trouble, &cancelled);
    let result = start(&emit, token.as_ref()).and_then(|()| {
        if let Some(new_pin) = &req.new_pin {
            token
                .set_pin(TIMEOUT_MS, Pin::new(new_pin), watch(Status::Touch, true))
                .map_err(fail)?;
        }
        let pin = req.new_pin.as_ref().or(req.pin.as_ref());
        let pin = pin.map(|pin| pin.as_str());
        let args = build_register_args(
            &req.rp_id,
            &req.user_name,
            &req.user_id,
            &req.salt,
            pin,
            &req.exclude,
        );
        let made = token
            .register(TIMEOUT_MS, args, watch(Status::Touch, true))
            .map_err(fail)?;
        let credential_id = made
            .att_obj
            .auth_data
            .credential_data
            .as_ref()
            .map(|c| c.credential_id.clone())
            .ok_or_else(|| KeyError::new("Internal", "The key returned no credential."))?;
        let mut out = created(made)?;
        if out.prf_first_b64.is_some() || out.prf_enabled == Some(false) {
            return Ok(out);
        }
        let allow = [(credential_id, req.salt.clone())];
        let read = |presence| -> Result<SignResult, KeyError> {
            if cancelled.load(Ordering::SeqCst) {
                return Err(not_allowed());
            }
            let args = build_sign_args(&req.rp_id, &allow, &req.salt, "required", pin, presence)?;
            token
                .sign(TIMEOUT_MS, args, watch(Status::TouchAgain, presence))
                .map_err(fail)
        };
        let answer = match read(false) {
            Ok(answer) => answer,
            // A key that will not read without a touch gets one; the PIN still goes with it. Not
            // after a cancel, a timeout or PIN trouble: another touch would not fix those. A
            // YubiKey 5.7 says UpRequired here, so adding one takes two touches.
            Err(e) if e.code == "Internal" => {
                emit(Status::TouchAgain);
                read(true)?
            }
            Err(e) => return Err(e),
        };
        let read = asserted(answer, &allow)?;
        out.prf_first_b64 = read.prf_first_b64;
        // What unlock must reproduce is how this read was made.
        out.uv = read.uv;
        Ok(out)
    });
    finished.store(true, Ordering::SeqCst);
    emit(Status::Done);
    result
}

/// Read a key's secret: one prompt for every allowed key, each with its own salt.
pub fn get(
    keys: &Arc<SecurityKeys>,
    token: Arc<dyn Token>,
    emit: Emit,
    req: GetReq,
) -> Result<GetOut, KeyError> {
    let (_turn, cancelled) = begin_turn(keys, &token)?;
    let finished = Arc::new(AtomicBool::new(false));
    let trouble: Trouble = Arc::default();
    let result = start(&emit, token.as_ref()).and_then(|()| {
        let pin = req.pin.as_deref().map(String::as_str);
        let args = build_sign_args(
            &req.rp_id,
            &req.allow,
            &req.salt,
            &req.user_verification,
            pin,
            true,
        )?;
        let answer = token
            .sign(
                TIMEOUT_MS,
                args,
                listen(&emit, &finished, &trouble, &token, Status::Touch, true),
            )
            .map_err(|e| explain(e, &trouble, &cancelled))?;
        asserted(answer, &req.allow)
    });
    finished.store(true, Ordering::SeqCst);
    emit(Status::Done);
    result
}

/// The first word to the screen, unless this user cannot open the key at all: "insert" only when
/// no key is plugged in, so the hint does not flash past someone whose key is already there.
fn start(emit: &Emit, token: &dyn Token) -> Result<(), KeyError> {
    #[cfg(target_os = "linux")]
    if fido_hidraw_unreadable(Path::new("/sys/class/hidraw"), Path::new("/dev")) {
        return Err(KeyError::new(
            "NoAccess",
            "Bramble can't open your security key. See \"Security keys on Linux\" in Bramble's help.",
        ));
    }
    if !token.present() {
        emit(Status::Insert);
    }
    Ok(())
}

/// Forward what the key needs to the screen. Stops once the ceremony has finished, so a late
/// update cannot bring back a hint that no longer applies.
/// `touch` is what a wait for the finger shows: a second touch while adding says so. `presence` is
/// whether the request needs one; the library announces it either way.
fn listen(
    emit: &Emit,
    finished: &Arc<AtomicBool>,
    trouble: &Trouble,
    token: &Arc<dyn Token>,
    touch: Status,
    presence: bool,
) -> Sender<StatusUpdate> {
    let (tx, rx) = channel::<StatusUpdate>();
    let (emit, finished, trouble) = (emit.clone(), finished.clone(), trouble.clone());
    let token = token.clone();
    std::thread::spawn(move || {
        let show = |status| {
            if !finished.load(Ordering::SeqCst) {
                emit(status);
            }
        };
        let note = |what| *trouble.lock().unwrap_or_else(|e| e.into_inner()) = Some(what);
        let mut heard = false;
        loop {
            let update = match rx.recv_timeout(SILENCE) {
                Ok(update) => update,
                Err(RecvTimeoutError::Timeout) => {
                    if !heard && token.present() {
                        heard = true;
                        show(touch.clone());
                    }
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => return,
            };
            if !presence && matches!(update, StatusUpdate::PresenceRequired) {
                continue;
            }
            heard = true;
            match update {
                StatusUpdate::PresenceRequired => show(touch.clone()),
                StatusUpdate::SelectDeviceNotice => show(Status::Choose),
                // The PIN came with the request, so being asked again means it was wrong (or
                // missing). Dropping the reply ends the request; the screen asks the user.
                StatusUpdate::PinUvError(StatusPinUv::InvalidPin(_reply, left)) => {
                    note(PinTrouble::Wrong(left))
                }
                StatusUpdate::PinUvError(StatusPinUv::PinRequired(_reply)) => {
                    note(PinTrouble::Required)
                }
                // A key with a fingerprint reader that did not match asks for another touch.
                StatusUpdate::PinUvError(StatusPinUv::InvalidUv(_) | StatusPinUv::UvBlocked) => {
                    show(touch.clone())
                }
                // A blocked PIN or a key without one ends the request with its own error.
                StatusUpdate::PinUvError(_) => {}
                // Only for discoverable credentials and key management, which Bramble never asks
                // for; dropping the request's reply ends it.
                StatusUpdate::InteractiveManagement(_) | StatusUpdate::SelectResultNotice(..) => {}
            }
        }
    });
    tx
}

fn random_hash() -> [u8; 32] {
    // No relying party checks this: there is no server, only the key's secret.
    let mut hash = [0u8; 32];
    getrandom::fill(&mut hash).expect("the OS random source is available");
    hash
}

fn prf(first: &[u8]) -> AuthenticationExtensionsPRFValues {
    AuthenticationExtensionsPRFValues {
        first: first.to_vec(),
        second: None,
    }
}

pub fn build_register_args(
    rp_id: &str,
    user_name: &str,
    user_id: &[u8],
    salt: &[u8],
    pin: Option<&str>,
    exclude: &[Vec<u8>],
) -> RegisterArgs {
    RegisterArgs {
        client_data_hash: random_hash(),
        relying_party: RelyingParty {
            id: rp_id.into(),
            name: Some("Vault".into()),
        },
        origin: format!("https://{rp_id}"),
        user: PublicKeyCredentialUserEntity {
            id: user_id.to_vec(),
            name: Some(user_name.into()),
            display_name: Some(user_name.into()),
        },
        pub_cred_params: vec![
            PublicKeyCredentialParameters {
                alg: COSEAlgorithm::ES256,
            },
            PublicKeyCredentialParameters {
                alg: COSEAlgorithm::RS256,
            },
        ],
        // A key that already unlocks this vault refuses, rather than being added twice.
        exclude_list: exclude
            .iter()
            .map(|id| PublicKeyCredentialDescriptor {
                id: id.clone(),
                transports: vec![],
            })
            .collect(),
        // A key computes a different secret without its PIN, so a new key always uses it.
        user_verification_req: UserVerificationRequirement::Required,
        // The unlock handle lives in the vault file; resident slots on a key are few.
        resident_key_req: ResidentKeyRequirement::Discouraged,
        extensions: AuthenticationExtensionsClientInputs {
            prf: Some(AuthenticationExtensionsPRFInputs {
                eval: Some(prf(salt)),
                eval_by_credential: None,
            }),
            ..Default::default()
        },
        pin: pin.map(Pin::new),
        use_ctap1_fallback: false,
    }
}

pub fn build_sign_args(
    rp_id: &str,
    allow: &[(Vec<u8>, Vec<u8>)],
    salt: &[u8],
    user_verification: &str,
    pin: Option<&str>,
    presence: bool,
) -> Result<SignArgs, KeyError> {
    let user_verification_req = match user_verification {
        "required" => UserVerificationRequirement::Required,
        "preferred" => UserVerificationRequirement::Preferred,
        "discouraged" => UserVerificationRequirement::Discouraged,
        other => {
            return Err(KeyError::new(
                "Internal",
                format!("Unknown user verification requirement: {other}"),
            ))
        }
    };
    let by_credential: HashMap<Vec<u8>, AuthenticationExtensionsPRFValues> = allow
        .iter()
        .map(|(id, slot_salt)| (id.clone(), prf(slot_salt)))
        .collect();
    Ok(SignArgs {
        client_data_hash: random_hash(),
        origin: format!("https://{rp_id}"),
        relying_party_id: rp_id.into(),
        allow_list: allow
            .iter()
            .map(|(id, _)| PublicKeyCredentialDescriptor {
                id: id.clone(),
                transports: vec![Transport::USB],
            })
            .collect(),
        user_verification_req,
        user_presence_req: presence,
        extensions: AuthenticationExtensionsClientInputs {
            prf: Some(AuthenticationExtensionsPRFInputs {
                eval: Some(prf(salt)),
                eval_by_credential: (!by_credential.is_empty()).then_some(by_credential),
            }),
            ..Default::default()
        },
        pin: pin.map(Pin::new),
        use_ctap1_fallback: false,
    })
}

fn created(made: RegisterResult) -> Result<CreateOut, KeyError> {
    let credential = made
        .att_obj
        .auth_data
        .credential_data
        .as_ref()
        .ok_or_else(|| KeyError::new("Internal", "The key returned no credential."))?;
    let prf = made.extensions.prf;
    Ok(CreateOut {
        raw_id_b64: B64.encode(&credential.credential_id),
        prf_enabled: prf.as_ref().and_then(|p| p.enabled),
        prf_first_b64: prf.and_then(|p| p.results).map(|v| encode_secret(v.first)),
        uv: made
            .att_obj
            .auth_data
            .flags
            .contains(AuthenticatorDataFlags::USER_VERIFIED),
    })
}

fn asserted(answer: SignResult, allow: &[(Vec<u8>, Vec<u8>)]) -> Result<GetOut, KeyError> {
    // CTAP 2.0 keys may leave the credential out when only one was allowed.
    let raw_id = match (answer.assertion.credentials, allow) {
        (Some(descriptor), _) => descriptor.id,
        (None, [(only, _)]) => only.clone(),
        (None, _) => {
            return Err(KeyError::new(
                "Internal",
                "The key did not say which credential answered.",
            ))
        }
    };
    Ok(GetOut {
        raw_id_b64: B64.encode(raw_id),
        prf_first_b64: answer
            .extensions
            .prf
            .and_then(|p| p.results)
            .map(|v| encode_secret(v.first)),
        uv: answer
            .assertion
            .auth_data
            .flags
            .contains(AuthenticatorDataFlags::USER_VERIFIED),
    })
}

/// WebAuthn's names for what went wrong, so core's copy applies to the desktop unchanged.
pub fn map_error(error: AuthenticatorError) -> KeyError {
    match error {
        AuthenticatorError::CredentialExcluded => {
            KeyError::new("AlreadyAdded", "This key is already added to this vault.")
        }
        // A cancel, the request's timeout, or a key pulled out mid-request: authenticator-rs ends
        // the first two with U2FToken(NotAllowed) and the last with an I/O error.
        AuthenticatorError::CancelledByUser
        | AuthenticatorError::U2FToken(U2FTokenError::NotAllowed)
        | AuthenticatorError::HIDError(HIDError::IO(..)) => not_allowed(),
        // Nothing matched, the touch never came, or the key refused: WebAuthn says NotAllowed for
        // all of them, deliberately, and so does core's copy.
        AuthenticatorError::HIDError(HIDError::Command(CommandError::StatusCode(
            StatusCode::NoCredentials
            | StatusCode::OperationDenied
            | StatusCode::UserActionTimeout
            | StatusCode::ActionTimeout
            | StatusCode::KeepaliveCancel
            | StatusCode::NotAllowed,
            _,
        ))) => not_allowed(),
        AuthenticatorError::PinError(PinError::PinBlocked) => KeyError::new(
            "PinBlocked",
            "This key's PIN is blocked. Reset the key to use it again.",
        ),
        AuthenticatorError::PinError(PinError::PinAuthBlocked) => KeyError::new(
            "PinAuthBlocked",
            "Unplug your key, plug it back in, and try again.",
        ),
        AuthenticatorError::PinError(PinError::PinNotSet) => KeyError::new(
            "PinNotSet",
            "This key has no PIN yet. Choose one to add it.",
        ),
        AuthenticatorError::PinError(PinError::PinIsTooShort | PinError::PinIsTooLong(_)) => {
            KeyError::new(
                "PinPolicy",
                "Your key doesn't accept that PIN. Try a longer one.",
            )
        }
        other => KeyError::new("Internal", other.to_string()),
    }
}

/// The hidraw nodes whose report descriptor names the FIDO usage page (0xF1D0). sysfs report
/// descriptors are world-readable, so this needs no access to the keys themselves.
fn fido_nodes(sys_class_hidraw: &Path) -> Vec<PathBuf> {
    let Ok(nodes) = std::fs::read_dir(sys_class_hidraw) else {
        return vec![];
    };
    nodes
        .flatten()
        .filter(|node| {
            std::fs::read(node.path().join("device/report_descriptor"))
                .is_ok_and(|d| d.windows(3).any(|w| w == [0x06, 0xD0, 0xF1]))
        })
        .map(|node| PathBuf::from(node.file_name()))
        .collect()
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn fido_present_in(sys_class_hidraw: &Path) -> bool {
    !fido_nodes(sys_class_hidraw).is_empty()
}

/// True when FIDO keys are plugged in but this user may open none of them, which is what a missing
/// udev rule looks like. A keyboard or a mouse nobody may open does not count, and one key this
/// user may open is enough to go ahead with.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn fido_hidraw_unreadable(sys_class_hidraw: &Path, dev: &Path) -> bool {
    let nodes = fido_nodes(sys_class_hidraw);
    !nodes.is_empty()
        && nodes.iter().all(|node| {
            matches!(
                std::fs::OpenOptions::new().read(true).write(true).open(dev.join(node)),
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied
            )
        })
}

#[cfg(target_os = "linux")]
pub fn key_present() -> bool {
    fido_present_in(Path::new("/sys/class/hidraw"))
}

#[cfg(target_os = "macos")]
pub fn key_present() -> bool {
    macos::fido_present()
}

/// Enumerating HID devices by the FIDO usage page needs no permission: nothing is opened.
#[cfg(target_os = "macos")]
mod macos {
    use core_foundation::base::{kCFAllocatorDefault, CFAllocatorRef, CFRelease, CFType, TCFType};
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::number::CFNumber;
    use core_foundation::set::{CFSetGetCount, CFSetRef};
    use core_foundation::string::CFString;
    use std::ffi::c_void;

    type IOHIDManagerRef = *mut c_void;

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOHIDManagerCreate(allocator: CFAllocatorRef, options: u32) -> IOHIDManagerRef;
        fn IOHIDManagerSetDeviceMatching(manager: IOHIDManagerRef, matching: CFDictionaryRef);
        fn IOHIDManagerCopyDevices(manager: IOHIDManagerRef) -> CFSetRef;
    }

    pub fn fido_present() -> bool {
        let matching = CFDictionary::<CFType, CFType>::from_CFType_pairs(&[(
            CFString::new("DeviceUsagePage").as_CFType(),
            CFNumber::from(0xF1D0_i32).as_CFType(),
        )]);
        // SAFETY: each Create/Copy result is released once, and only when non-null.
        unsafe {
            let manager = IOHIDManagerCreate(kCFAllocatorDefault, 0);
            if manager.is_null() {
                return false;
            }
            IOHIDManagerSetDeviceMatching(manager, matching.as_concrete_TypeRef());
            let devices = IOHIDManagerCopyDevices(manager);
            let present = !devices.is_null() && CFSetGetCount(devices) > 0;
            if !devices.is_null() {
                CFRelease(devices.cast());
            }
            CFRelease(manager.cast_const());
            present
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::UNLOCK_RP_ID;
    use super::*;
    use authenticator::crypto::{COSEEC2Key, COSEKey, COSEKeyType, Curve};
    use authenticator::ctap2::attestation::{
        AAGuid, AttestationObject, AttestationStatement, AttestedCredentialData, AuthenticatorData,
        Extension,
    };
    use authenticator::ctap2::server::{
        AuthenticationExtensionsClientOutputs, AuthenticationExtensionsPRFOutputs,
        AuthenticatorAttachment, RpIdHash,
    };
    use authenticator::{Assertion, GetAssertionResult, MakeCredentialsResult};
    use std::sync::mpsc::Receiver;
    use std::sync::Mutex as StdMutex;
    use zeroize::Zeroizing;

    const SALT: [u8; 32] = [5; 32];
    const CRED: [u8; 3] = [9, 9, 9];
    const SECRET: [u8; 32] = [7; 32];

    fn pin(p: &str) -> Option<Zeroizing<String>> {
        Some(Zeroizing::new(p.to_string()))
    }

    fn flags(uv: bool) -> AuthenticatorDataFlags {
        let mut f = AuthenticatorDataFlags::USER_PRESENT;
        if uv {
            f |= AuthenticatorDataFlags::USER_VERIFIED;
        }
        f
    }

    fn auth_data(uv: bool, credential: bool) -> AuthenticatorData {
        AuthenticatorData {
            rp_id_hash: RpIdHash([0; 32]),
            flags: flags(uv),
            counter: 1,
            credential_data: credential.then(|| AttestedCredentialData {
                aaguid: AAGuid([0; 16]),
                credential_id: CRED.to_vec(),
                credential_public_key: COSEKey {
                    alg: COSEAlgorithm::ES256,
                    key: COSEKeyType::EC2(COSEEC2Key {
                        curve: Curve::SECP256R1,
                        x: vec![0; 32],
                        y: vec![0; 32],
                    }),
                },
            }),
            extensions: Extension::default(),
        }
    }

    /// What a YubiKey 5.7 answers at create: PRF on, but no secret until a read.
    fn made_without_secret() -> RegisterResult {
        MakeCredentialsResult {
            att_obj: AttestationObject {
                auth_data: auth_data(true, true),
                att_stmt: AttestationStatement::None,
            },
            attachment: AuthenticatorAttachment::CrossPlatform,
            extensions: AuthenticationExtensionsClientOutputs {
                prf: Some(AuthenticationExtensionsPRFOutputs {
                    enabled: Some(true),
                    results: None,
                }),
                ..Default::default()
            },
        }
    }

    fn read_with_secret() -> SignResult {
        GetAssertionResult {
            assertion: Assertion {
                credentials: Some(PublicKeyCredentialDescriptor {
                    id: CRED.to_vec(),
                    transports: vec![],
                }),
                auth_data: auth_data(true, false),
                signature: vec![],
                user: None,
            },
            attachment: AuthenticatorAttachment::CrossPlatform,
            extensions: AuthenticationExtensionsClientOutputs {
                prf: Some(AuthenticationExtensionsPRFOutputs {
                    enabled: None,
                    results: Some(prf(&SECRET)),
                }),
                ..Default::default()
            },
        }
    }

    type SignAnswer =
        fn(&SignArgs, &Sender<StatusUpdate>) -> Result<SignResult, AuthenticatorError>;
    type RegisterAnswer =
        fn(&RegisterArgs, &Sender<StatusUpdate>) -> Result<RegisterResult, AuthenticatorError>;

    /// A key scripted per call, recording what it was asked.
    struct Scripted {
        register: StdMutex<Vec<RegisterAnswer>>,
        sign: StdMutex<Vec<SignAnswer>>,
        reads: StdMutex<Vec<(bool, bool)>>,
        pins_set: StdMutex<usize>,
        registered_with_pin: StdMutex<Vec<bool>>,
        excluded: StdMutex<Vec<Vec<u8>>>,
    }

    impl Scripted {
        fn new(register: Vec<RegisterAnswer>, sign: Vec<SignAnswer>) -> Arc<Self> {
            Arc::new(Self {
                register: StdMutex::new(register),
                sign: StdMutex::new(sign),
                reads: StdMutex::new(vec![]),
                pins_set: StdMutex::new(0),
                registered_with_pin: StdMutex::new(vec![]),
                excluded: StdMutex::new(vec![]),
            })
        }
    }

    impl Token for Scripted {
        fn register(
            &self,
            _: u64,
            args: RegisterArgs,
            status: Sender<StatusUpdate>,
        ) -> Result<RegisterResult, AuthenticatorError> {
            self.registered_with_pin
                .lock()
                .unwrap()
                .push(args.pin.is_some());
            self.excluded
                .lock()
                .unwrap()
                .extend(args.exclude_list.iter().map(|d| d.id.clone()));
            let next = self.register.lock().unwrap().remove(0);
            next(&args, &status)
        }
        fn sign(
            &self,
            _: u64,
            args: SignArgs,
            status: Sender<StatusUpdate>,
        ) -> Result<SignResult, AuthenticatorError> {
            self.reads
                .lock()
                .unwrap()
                .push((args.user_presence_req, args.pin.is_some()));
            let next = self.sign.lock().unwrap().remove(0);
            next(&args, &status)
        }
        fn set_pin(
            &self,
            _: u64,
            _: Pin,
            _: Sender<StatusUpdate>,
        ) -> Result<(), AuthenticatorError> {
            *self.pins_set.lock().unwrap() += 1;
            Ok(())
        }
        fn cancel(&self) {}
    }

    fn quiet() -> Emit {
        Arc::new(|_| {})
    }

    fn add(
        token: Arc<Scripted>,
        pin_: Option<Zeroizing<String>>,
        new_pin: Option<Zeroizing<String>>,
    ) -> Result<CreateOut, KeyError> {
        add_with(token, pin_, new_pin, vec![], quiet())
    }

    fn add_with(
        token: Arc<Scripted>,
        pin_: Option<Zeroizing<String>>,
        new_pin: Option<Zeroizing<String>>,
        exclude: Vec<Vec<u8>>,
        emit: Emit,
    ) -> Result<CreateOut, KeyError> {
        create(
            &Arc::new(SecurityKeys::default()),
            token,
            emit,
            CreateReq {
                rp_id: UNLOCK_RP_ID.into(),
                user_name: "YubiKey".into(),
                user_id: vec![1],
                salt: SALT.to_vec(),
                pin: pin_,
                new_pin,
                exclude,
            },
        )
    }

    /// The statuses a ceremony showed, in order.
    fn watched() -> (Emit, Arc<StdMutex<Vec<Status>>>) {
        let seen = Arc::new(StdMutex::new(vec![]));
        let log = seen.clone();
        (Arc::new(move |s| log.lock().unwrap().push(s)), seen)
    }

    #[test]
    fn the_keys_a_vault_already_has_go_with_the_request() {
        let key = Scripted::new(
            vec![|_, _| Ok(made_without_secret())],
            vec![|_, _| Ok(read_with_secret())],
        );
        add_with(key.clone(), pin("1234"), None, vec![vec![4, 2]], quiet()).unwrap();
        assert_eq!(*key.excluded.lock().unwrap(), vec![vec![4, 2]]);
    }

    #[test]
    fn a_key_already_in_the_vault_is_not_added_twice() {
        let key = Scripted::new(
            vec![|_, _| Err(AuthenticatorError::CredentialExcluded)],
            vec![],
        );
        let refused = add_with(key, pin("1234"), None, vec![CRED.to_vec()], quiet()).unwrap_err();
        assert_eq!(refused.code, "AlreadyAdded");
    }

    #[test]
    fn the_second_touch_says_it_is_one() {
        // A YubiKey 5.7 will not hand over its secret without a fresh touch (UpRequired): the
        // screen asks for that touch as a second one, so the first doesn't look lost.
        let key = Scripted::new(
            vec![|_, status| {
                let _ = status.send(StatusUpdate::PresenceRequired);
                Ok(made_without_secret())
            }],
            vec![
                |_, _| {
                    Err(AuthenticatorError::HIDError(HIDError::Command(
                        CommandError::StatusCode(StatusCode::UpRequired, None),
                    )))
                },
                |_, status| {
                    let _ = status.send(StatusUpdate::PresenceRequired);
                    Ok(read_with_secret())
                },
            ],
        );
        let (emit, seen) = watched();
        add_with(key, pin("1234"), None, vec![], emit).unwrap();
        let seen = seen.lock().unwrap().clone();
        assert!(seen.contains(&Status::TouchAgain), "{seen:?}");
    }

    #[test]
    fn a_key_that_reads_without_a_touch_never_asks_for_a_second() {
        let key = Scripted::new(
            vec![|_, _| Ok(made_without_secret())],
            vec![|_, _| Ok(read_with_secret())],
        );
        let (emit, seen) = watched();
        add_with(key, pin("1234"), None, vec![], emit).unwrap();
        assert!(!seen.lock().unwrap().contains(&Status::TouchAgain));
    }

    #[test]
    fn create_asks_for_pin_and_prf() {
        let args = build_register_args(UNLOCK_RP_ID, "YubiKey", &[1, 2], &SALT, Some("1234"), &[]);
        assert_eq!(args.relying_party.id, UNLOCK_RP_ID);
        assert_eq!(
            args.user_verification_req,
            UserVerificationRequirement::Required
        );
        assert_eq!(args.resident_key_req, ResidentKeyRequirement::Discouraged);
        let algs: Vec<_> = args.pub_cred_params.iter().map(|p| p.alg).collect();
        assert_eq!(algs, vec![COSEAlgorithm::ES256, COSEAlgorithm::RS256]);
        let prf = args.extensions.prf.expect("prf is requested at create");
        assert_eq!(prf.eval.map(|v| v.first), Some(SALT.to_vec()));
        assert!(
            args.pin.is_some(),
            "the PIN typed in Bramble goes with the request"
        );
    }

    #[test]
    fn get_sends_each_slots_salt_by_credential() {
        let allow = vec![(vec![1u8], vec![11u8; 32]), (vec![2u8], vec![22u8; 32])];
        let args =
            build_sign_args(UNLOCK_RP_ID, &allow, &SALT, "required", Some("1234"), true).unwrap();
        assert_eq!(args.relying_party_id, UNLOCK_RP_ID);
        assert_eq!(
            args.user_verification_req,
            UserVerificationRequirement::Required
        );
        assert!(args.user_presence_req);
        assert!(args.pin.is_some());
        let ids: Vec<_> = args.allow_list.iter().map(|d| d.id.clone()).collect();
        assert_eq!(ids, vec![vec![1u8], vec![2u8]]);
        let prf = args.extensions.prf.expect("prf is requested");
        assert_eq!(prf.eval.map(|v| v.first), Some(SALT.to_vec()));
        let by_cred = prf.eval_by_credential.expect("each key gets its own salt");
        assert_eq!(
            by_cred.get(&vec![1u8]).map(|v| v.first.clone()),
            Some(vec![11u8; 32])
        );
        assert_eq!(
            by_cred.get(&vec![2u8]).map(|v| v.first.clone()),
            Some(vec![22u8; 32])
        );
    }

    #[test]
    fn get_asks_the_way_the_key_was_added() {
        let allow = vec![(vec![1u8], vec![11u8; 32])];
        for (asked, expected) in [
            ("required", UserVerificationRequirement::Required),
            ("preferred", UserVerificationRequirement::Preferred),
            ("discouraged", UserVerificationRequirement::Discouraged),
        ] {
            let args = build_sign_args(UNLOCK_RP_ID, &allow, &SALT, asked, None, true).unwrap();
            assert_eq!(args.user_verification_req, expected);
        }
        assert!(build_sign_args(UNLOCK_RP_ID, &allow, &SALT, "sometimes", None, true).is_err());
    }

    #[test]
    fn a_refusal_or_a_timeout_reads_as_webauthns_not_allowed() {
        // Core's copy ("cancelled or timed out", "registered per browser") keys off this name.
        assert_eq!(
            map_error(AuthenticatorError::CancelledByUser).code,
            "NotAllowedError"
        );
        let no_credentials = AuthenticatorError::HIDError(HIDError::Command(
            CommandError::StatusCode(StatusCode::NoCredentials, None),
        ));
        assert_eq!(map_error(no_credentials).code, "NotAllowedError");
        let denied = AuthenticatorError::HIDError(HIDError::Command(CommandError::StatusCode(
            StatusCode::OperationDenied,
            None,
        )));
        assert_eq!(map_error(denied).code, "NotAllowedError");
        assert_eq!(
            map_error(AuthenticatorError::PinError(PinError::PinBlocked)).code,
            "PinBlocked"
        );
        assert_eq!(
            map_error(AuthenticatorError::PinError(PinError::PinNotSet)).code,
            "PinNotSet"
        );
    }

    #[test]
    fn adding_a_key_costs_one_touch() {
        // The create needs the touch; the read that follows reuses the PIN and skips presence.
        let key = Scripted::new(
            vec![|_, _| Ok(made_without_secret())],
            vec![|_, _| Ok(read_with_secret())],
        );
        let made = add(key.clone(), pin("1234"), None).unwrap();

        assert_eq!(made.raw_id_b64, B64.encode(CRED));
        assert_eq!(made.prf_first_b64, Some(B64.encode(SECRET)));
        assert!(made.uv);
        assert_eq!(*key.reads.lock().unwrap(), vec![(false, true)]);
    }

    #[test]
    fn a_key_that_insists_on_a_touch_gets_one_more() {
        let key = Scripted::new(
            vec![|_, _| Ok(made_without_secret())],
            vec![
                |_, _| {
                    Err(AuthenticatorError::HIDError(HIDError::Command(
                        CommandError::StatusCode(StatusCode::InvalidOption, None),
                    )))
                },
                |_, _| Ok(read_with_secret()),
            ],
        );
        let made = add(key.clone(), pin("1234"), None).unwrap();

        assert_eq!(made.prf_first_b64, Some(B64.encode(SECRET)));
        // The second read needs a touch, never the PIN again from the user: it still carries it.
        assert_eq!(
            *key.reads.lock().unwrap(),
            vec![(false, true), (true, true)]
        );
    }

    #[test]
    fn a_wrong_pin_says_how_many_tries_are_left() {
        // The library asks again for a PIN it was given wrong; nobody is waiting to answer, so the
        // ceremony ends and the screen asks.
        let key = Scripted::new(
            vec![|_, status| {
                let (tx, rx) = channel();
                status
                    .send(StatusUpdate::PinUvError(StatusPinUv::InvalidPin(
                        tx,
                        Some(7),
                    )))
                    .unwrap();
                match rx.recv() {
                    Ok(_) => Err(AuthenticatorError::InternalError("a PIN came back".into())),
                    Err(_) => Err(AuthenticatorError::CancelledByUser),
                }
            }],
            vec![],
        );
        let error = add(key, pin("0000"), None).unwrap_err();
        assert_eq!(error, KeyError::wrong_pin(Some(7)));
    }

    #[test]
    fn a_key_without_a_pin_asks_for_one() {
        let key = Scripted::new(
            vec![|_, _| Err(AuthenticatorError::PinError(PinError::PinNotSet))],
            vec![],
        );
        assert_eq!(add(key, pin("1234"), None).unwrap_err().code, "PinNotSet");
    }

    #[test]
    fn a_new_pin_is_set_before_the_key_is_added_with_it() {
        let key = Scripted::new(
            vec![|_, _| Ok(made_without_secret())],
            vec![|_, _| Ok(read_with_secret())],
        );
        add(key.clone(), None, pin("4321")).unwrap();
        assert_eq!(*key.pins_set.lock().unwrap(), 1);
        assert_eq!(*key.registered_with_pin.lock().unwrap(), vec![true]);
    }

    /// What the library does when a key needs its PIN and none came: asks, and ends when nobody
    /// answers.
    fn needs_a_pin(status: &Sender<StatusUpdate>) -> AuthenticatorError {
        let (tx, rx) = channel();
        status
            .send(StatusUpdate::PinUvError(StatusPinUv::PinRequired(tx)))
            .unwrap();
        match rx.recv() {
            Ok(_) => AuthenticatorError::InternalError("a PIN came back".into()),
            Err(_) => AuthenticatorError::CancelledByUser,
        }
    }

    fn unlock(
        token: Arc<dyn Token>,
        pin: Option<Zeroizing<String>>,
        emit: Emit,
    ) -> Result<GetOut, KeyError> {
        get(
            &Arc::new(SecurityKeys::default()),
            token,
            emit,
            GetReq {
                rp_id: UNLOCK_RP_ID.into(),
                allow: vec![(CRED.to_vec(), SALT.to_vec())],
                salt: SALT.to_vec(),
                user_verification: "required".into(),
                pin,
            },
        )
    }

    #[test]
    fn a_key_that_reads_a_fingerprint_needs_no_pin() {
        let key = Scripted::new(
            vec![|_, _| Ok(made_without_secret())],
            vec![|_, _| Ok(read_with_secret()), |_, _| Ok(read_with_secret())],
        );
        assert!(add(key.clone(), None, None).unwrap().uv);
        assert!(unlock(key.clone(), None, quiet()).unwrap().uv);
        assert_eq!(*key.registered_with_pin.lock().unwrap(), vec![false]);
        assert_eq!(
            *key.reads.lock().unwrap(),
            vec![(false, false), (true, false)]
        );
    }

    #[test]
    fn a_key_that_needs_its_pin_says_so_when_none_was_typed() {
        let key = Scripted::new(
            vec![|_, status| Err(needs_a_pin(status))],
            vec![|_, status| Err(needs_a_pin(status))],
        );
        assert_eq!(
            add(key.clone(), None, None).unwrap_err().code,
            "PinRequired"
        );
        assert_eq!(unlock(key, None, quiet()).unwrap_err().code, "PinRequired");
    }

    /// A key with a fingerprint reader: the library says nothing while the key waits for the
    /// finger, which comes here once the screen has asked for it.
    struct WaitsForFinger(StdMutex<Receiver<Status>>);
    impl WaitsForFinger {
        fn new() -> (Arc<Self>, Emit) {
            let (tx, rx) = channel();
            let emit: Emit = Arc::new(move |status| {
                let _ = tx.send(status);
            });
            (Arc::new(Self(StdMutex::new(rx))), emit)
        }
        fn finger(&self, asked: Status) -> Result<(), AuthenticatorError> {
            let shown = self.0.lock().unwrap();
            match shown.recv_timeout(Duration::from_secs(5)) {
                Ok(status) if status == asked => Ok(()),
                other => Err(AuthenticatorError::InternalError(format!("{other:?}"))),
            }
        }
    }
    impl Token for WaitsForFinger {
        fn register(
            &self,
            _: u64,
            _: RegisterArgs,
            _status: Sender<StatusUpdate>,
        ) -> Result<RegisterResult, AuthenticatorError> {
            self.finger(Status::Touch).map(|()| made_without_secret())
        }
        fn sign(
            &self,
            _: u64,
            args: SignArgs,
            _status: Sender<StatusUpdate>,
        ) -> Result<SignResult, AuthenticatorError> {
            let asked = if args.user_presence_req {
                Status::Touch
            } else {
                Status::TouchAgain
            };
            self.finger(asked).map(|()| read_with_secret())
        }
        fn set_pin(
            &self,
            _: u64,
            _: Pin,
            _: Sender<StatusUpdate>,
        ) -> Result<(), AuthenticatorError> {
            unreachable!()
        }
        fn cancel(&self) {}
    }

    #[test]
    fn a_key_waiting_for_a_finger_asks_for_a_touch() {
        let (key, emit) = WaitsForFinger::new();
        unlock(key, None, emit).unwrap();
    }

    #[test]
    fn adding_a_key_that_reads_a_fingerprint_asks_for_each_touch() {
        // Reading the secret takes the finger again, so the screen asks for it as a second touch.
        let (key, emit) = WaitsForFinger::new();
        create(
            &Arc::new(SecurityKeys::default()),
            key,
            emit,
            CreateReq {
                rp_id: UNLOCK_RP_ID.into(),
                user_name: "Token2".into(),
                user_id: vec![1],
                salt: SALT.to_vec(),
                pin: None,
                new_pin: None,
                exclude: vec![],
            },
        )
        .unwrap();
    }

    #[test]
    fn choosing_between_keys_is_not_taken_for_a_silent_key() {
        let key = Scripted::new(
            vec![],
            vec![|_, status| {
                status.send(StatusUpdate::SelectDeviceNotice).unwrap();
                std::thread::sleep(SILENCE * 5);
                Ok(read_with_secret())
            }],
        );
        let (emit, seen) = watched();
        unlock(key, None, emit).unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![Status::Choose, Status::Done]);
    }

    /// A key waiting for its touch until the ceremony is cancelled.
    struct WaitsForTouch(StdMutex<Option<Sender<()>>>);
    impl Token for WaitsForTouch {
        fn register(
            &self,
            _: u64,
            _: RegisterArgs,
            status: Sender<StatusUpdate>,
        ) -> Result<RegisterResult, AuthenticatorError> {
            let (tx, rx) = channel::<()>();
            *self.0.lock().unwrap() = Some(tx);
            status.send(StatusUpdate::PresenceRequired).unwrap();
            let _ = rx.recv();
            Err(AuthenticatorError::CancelledByUser)
        }
        fn sign(
            &self,
            _: u64,
            _: SignArgs,
            _: Sender<StatusUpdate>,
        ) -> Result<SignResult, AuthenticatorError> {
            unreachable!()
        }
        fn set_pin(
            &self,
            _: u64,
            _: Pin,
            _: Sender<StatusUpdate>,
        ) -> Result<(), AuthenticatorError> {
            unreachable!()
        }
        fn cancel(&self) {
            self.0.lock().unwrap().take();
        }
    }

    #[test]
    fn cancel_unblocks_a_waiting_ceremony() {
        let keys = Arc::new(SecurityKeys::default());
        let seen = Arc::new(StdMutex::new(Vec::<Status>::new()));
        let log = seen.clone();
        let emit: Emit = Arc::new(move |s| log.lock().unwrap().push(s));
        let ceremony_keys = keys.clone();
        let ceremony = std::thread::spawn(move || {
            create(
                &ceremony_keys,
                Arc::new(WaitsForTouch(StdMutex::new(None))),
                emit,
                CreateReq {
                    rp_id: UNLOCK_RP_ID.into(),
                    user_name: "YubiKey".into(),
                    user_id: vec![1],
                    salt: SALT.to_vec(),
                    pin: pin("1234"),
                    new_pin: None,
                    exclude: vec![],
                },
            )
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !seen.lock().unwrap().contains(&Status::Touch) {
            assert!(
                std::time::Instant::now() < deadline,
                "the key never asked for a touch"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        keys.cancel();

        let result = ceremony.join().unwrap();
        assert_eq!(result.err().map(|e| e.code), Some("NotAllowedError"));
        assert_eq!(seen.lock().unwrap().last(), Some(&Status::Done));
        assert!(keys.begin(Box::new(|| {})).is_ok());
    }

    fn fake_sysfs(root: &Path, nodes: &[(&str, &[u8])]) -> std::path::PathBuf {
        let sys = root.join("sys");
        for (node, descriptor) in nodes {
            std::fs::create_dir_all(sys.join(node).join("device")).unwrap();
            std::fs::write(sys.join(node).join("device/report_descriptor"), descriptor).unwrap();
        }
        sys
    }

    const FIDO_DESCRIPTOR: [u8; 7] = [0x06, 0xD0, 0xF1, 0x09, 0x01, 0xA1, 0x01];
    const KEYBOARD_DESCRIPTOR: [u8; 6] = [0x05, 0x01, 0x09, 0x06, 0xA1, 0x01];

    #[test]
    fn a_plugged_in_key_is_seen_by_its_usage_page() {
        let root = tempfile::tempdir().unwrap();
        let keyboard_only =
            fake_sysfs(&root.path().join("a"), &[("hidraw0", &KEYBOARD_DESCRIPTOR)]);
        assert!(!fido_present_in(&keyboard_only));
        let with_key = fake_sysfs(
            &root.path().join("b"),
            &[
                ("hidraw0", &KEYBOARD_DESCRIPTOR),
                ("hidraw1", &FIDO_DESCRIPTOR),
            ],
        );
        assert!(fido_present_in(&with_key));
    }

    #[test]
    fn a_key_the_user_may_not_open_is_reported() {
        // sysfs says which hidraw node is a FIDO key (usage page 0xF1D0); the node itself is what
        // a missing udev rule leaves unreadable.
        let root = tempfile::tempdir().unwrap();
        let sys = fake_sysfs(
            root.path(),
            &[
                ("hidraw0", &KEYBOARD_DESCRIPTOR),
                ("hidraw1", &FIDO_DESCRIPTOR),
            ],
        );
        let dev = root.path().join("dev");
        std::fs::create_dir_all(&dev).unwrap();
        for node in ["hidraw0", "hidraw1"] {
            std::fs::write(dev.join(node), b"").unwrap();
        }
        let mode = |node: &str, bits: u32| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dev.join(node), std::fs::Permissions::from_mode(bits))
                .unwrap();
        };

        // Only the FIDO node counts: an unreadable keyboard is not our business.
        mode("hidraw0", 0o000);
        assert!(!fido_hidraw_unreadable(&sys, &dev));
        mode("hidraw1", 0o000);
        // Root opens a mode-000 file regardless (a build container), so there is nothing to see.
        if std::fs::File::open(dev.join("hidraw1")).is_ok() {
            eprintln!("skipped: this process may open any file, so no key can be unreadable to it");
            mode("hidraw0", 0o600);
            mode("hidraw1", 0o600);
            return;
        }
        assert!(fido_hidraw_unreadable(&sys, &dev));
        // A second key this user may open is enough to go ahead with.
        std::fs::create_dir_all(sys.join("hidraw2").join("device")).unwrap();
        std::fs::write(
            sys.join("hidraw2/device/report_descriptor"),
            FIDO_DESCRIPTOR,
        )
        .unwrap();
        std::fs::write(dev.join("hidraw2"), b"").unwrap();
        assert!(!fido_hidraw_unreadable(&sys, &dev));
        mode("hidraw1", 0o600);
        assert!(!fido_hidraw_unreadable(&sys, &dev));
        mode("hidraw0", 0o600);
    }

    #[test]
    fn a_timeout_or_a_lost_key_reads_as_not_allowed() {
        // authenticator-rs ends a timed-out or cancelled transaction with U2FToken(NotAllowed),
        // and a key pulled out mid-request with an I/O error.
        let timed_out =
            AuthenticatorError::U2FToken(authenticator::errors::U2FTokenError::NotAllowed);
        assert_eq!(map_error(timed_out).code, "NotAllowedError");
        let unplugged = AuthenticatorError::HIDError(HIDError::IO(
            None,
            std::io::Error::other("channel is empty and sending half is closed"),
        ));
        assert_eq!(map_error(unplugged).code, "NotAllowedError");
    }

    /// A key waiting for its touch until the ceremony is cancelled, then failing the way the
    /// library really does on macOS: an I/O error, not CancelledByUser.
    struct WaitsThenBreaks {
        waiting: StdMutex<Option<Sender<()>>>,
        made: bool,
        reads: StdMutex<usize>,
    }
    impl WaitsThenBreaks {
        fn wait(&self) -> AuthenticatorError {
            let (tx, rx) = channel::<()>();
            *self.waiting.lock().unwrap() = Some(tx);
            let _ = rx.recv();
            AuthenticatorError::HIDError(HIDError::IO(None, std::io::Error::other("closed")))
        }
    }
    impl Token for WaitsThenBreaks {
        fn register(
            &self,
            _: u64,
            _: RegisterArgs,
            status: Sender<StatusUpdate>,
        ) -> Result<RegisterResult, AuthenticatorError> {
            if self.made {
                return Ok(made_without_secret());
            }
            status.send(StatusUpdate::PresenceRequired).unwrap();
            Err(self.wait())
        }
        fn sign(
            &self,
            _: u64,
            _: SignArgs,
            status: Sender<StatusUpdate>,
        ) -> Result<SignResult, AuthenticatorError> {
            *self.reads.lock().unwrap() += 1;
            status.send(StatusUpdate::PresenceRequired).unwrap();
            Err(self.wait())
        }
        fn set_pin(
            &self,
            _: u64,
            _: Pin,
            _: Sender<StatusUpdate>,
        ) -> Result<(), AuthenticatorError> {
            unreachable!()
        }
        fn cancel(&self) {
            self.waiting.lock().unwrap().take();
        }
    }

    fn add_then_cancel(token: Arc<WaitsThenBreaks>) -> Result<CreateOut, KeyError> {
        let keys = Arc::new(SecurityKeys::default());
        let seen = Arc::new(StdMutex::new(Vec::<Status>::new()));
        let log = seen.clone();
        let emit: Emit = Arc::new(move |s| log.lock().unwrap().push(s));
        let (ceremony_keys, ceremony_token) = (keys.clone(), token.clone());
        let ceremony = std::thread::spawn(move || {
            create(
                &ceremony_keys,
                ceremony_token,
                emit,
                CreateReq {
                    rp_id: UNLOCK_RP_ID.into(),
                    user_name: "YubiKey".into(),
                    user_id: vec![1],
                    salt: SALT.to_vec(),
                    pin: pin("1234"),
                    new_pin: None,
                    exclude: vec![],
                },
            )
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let asked =
            |seen: &[Status]| seen.contains(&Status::Touch) || seen.contains(&Status::TouchAgain);
        while !asked(&seen.lock().unwrap()) {
            assert!(
                std::time::Instant::now() < deadline,
                "the key never asked for a touch"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        keys.cancel();
        ceremony.join().unwrap()
    }

    #[test]
    fn a_cancelled_request_reads_as_not_allowed_whatever_the_key_says() {
        let key = Arc::new(WaitsThenBreaks {
            waiting: StdMutex::new(None),
            made: false,
            reads: StdMutex::new(0),
        });
        assert_eq!(
            add_then_cancel(key).err().map(|e| e.code),
            Some("NotAllowedError")
        );
    }

    #[test]
    fn a_cancel_during_the_read_after_create_starts_nothing_more() {
        // The read with presence off must not take a cancel for "this key wants a touch".
        let key = Arc::new(WaitsThenBreaks {
            waiting: StdMutex::new(None),
            made: true,
            reads: StdMutex::new(0),
        });
        let result = add_then_cancel(key.clone());
        assert_eq!(result.err().map(|e| e.code), Some("NotAllowedError"));
        assert_eq!(*key.reads.lock().unwrap(), 1);
    }

    struct Absent;
    impl Token for Absent {
        fn register(
            &self,
            _: u64,
            _: RegisterArgs,
            _: Sender<StatusUpdate>,
        ) -> Result<RegisterResult, AuthenticatorError> {
            Err(AuthenticatorError::CancelledByUser)
        }
        fn sign(
            &self,
            _: u64,
            _: SignArgs,
            _: Sender<StatusUpdate>,
        ) -> Result<SignResult, AuthenticatorError> {
            unreachable!()
        }
        fn set_pin(
            &self,
            _: u64,
            _: Pin,
            _: Sender<StatusUpdate>,
        ) -> Result<(), AuthenticatorError> {
            unreachable!()
        }
        fn cancel(&self) {}
        fn present(&self) -> bool {
            false
        }
    }

    #[test]
    fn the_insert_hint_shows_only_without_a_key() {
        let seen = Arc::new(StdMutex::new(Vec::<Status>::new()));
        let log = seen.clone();
        let emit: Emit = Arc::new(move |s| log.lock().unwrap().push(s));
        start(&emit, &Absent).unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![Status::Insert]);

        seen.lock().unwrap().clear();
        let plugged_in = Scripted::new(vec![], vec![]);
        start(&emit, plugged_in.as_ref()).unwrap();
        assert!(seen.lock().unwrap().is_empty());
    }
}
