//! Windows: every app, browsers included, reaches a security key through Windows' WebAuthn API
//! (webauthn.dll), because since Windows 10 1903 only administrators may open a FIDO HID device.
//! Windows draws its own PIN and touch prompts, so nothing here asks for the PIN or reports status.
//! PRF inputs go in as PRF values, which Windows hashes exactly as a browser does, and each slot's
//! own salt rides `pCredWithHmacSecretSaltList`, so several keys still cost one prompt. From API
//! version 8 the salt goes in at create too, and Windows reads the secret in the same dialog: one
//! PIN, then a second touch. Before that, adding a key takes two whole prompts, as in a browser.
//! The structures come from `webauthn_bindings`, which reaches API 9; the `windows` crate stops
//! at 7. See docs/security-keys-desktop-firefox.md, section 5.

use super::webauthn_bindings::*;
use super::{
    encode_secret, not_allowed, unsupported, CreateOut, CreateReq, GetOut, GetReq, Guard, KeyError,
    SecurityKeys, B64, TIMEOUT_MS,
};
use ::windows::core::{s, w, HRESULT};
use ::windows::Win32::Foundation::HWND;
use ::windows::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

type VersionFn = unsafe extern "system" fn() -> u32;
type MakeCredentialFn = unsafe extern "system" fn(
    HWND,
    *const WEBAUTHN_RP_ENTITY_INFORMATION,
    *const WEBAUTHN_USER_ENTITY_INFORMATION,
    *const WEBAUTHN_COSE_CREDENTIAL_PARAMETERS,
    *const WEBAUTHN_CLIENT_DATA,
    *const WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS,
    *mut *mut WEBAUTHN_CREDENTIAL_ATTESTATION,
) -> HRESULT;
type GetAssertionFn = unsafe extern "system" fn(
    HWND,
    PCWSTR,
    *const WEBAUTHN_CLIENT_DATA,
    *const WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS,
    *mut *mut WEBAUTHN_ASSERTION,
) -> HRESULT;
type FreeAttestationFn = unsafe extern "system" fn(*const WEBAUTHN_CREDENTIAL_ATTESTATION);
type FreeAssertionFn = unsafe extern "system" fn(*const WEBAUTHN_ASSERTION);
type CancellationIdFn = unsafe extern "system" fn(*mut GUID) -> HRESULT;
type CancelFn = unsafe extern "system" fn(*const GUID) -> HRESULT;
type ErrorNameFn = unsafe extern "system" fn(HRESULT) -> PCWSTR;

/// webauthn.dll's entry points, looked up at run time. Linked at load time instead, a Windows
/// without the DLL (Windows 10 before 1903, LTSC 2019 among them) could not start the app at all.
struct Api {
    version: u32,
    make_credential: MakeCredentialFn,
    get_assertion: GetAssertionFn,
    free_attestation: FreeAttestationFn,
    free_assertion: FreeAssertionFn,
    cancellation_id: CancellationIdFn,
    cancel: CancelFn,
    error_name: ErrorNameFn,
}

fn api() -> Option<&'static Api> {
    static API: OnceLock<Option<Api>> = OnceLock::new();
    API.get_or_init(load).as_ref()
}

fn load() -> Option<Api> {
    // SAFETY: the DLL is the system's own, never unloaded, and each symbol is cast to the
    // signature webauthn.h declares for it.
    unsafe {
        let dll = LoadLibraryExW(w!("webauthn.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        macro_rules! entry {
            ($name:literal) => {
                std::mem::transmute(GetProcAddress(dll, s!($name))?)
            };
        }
        let version: VersionFn = entry!("WebAuthNGetApiVersionNumber");
        Some(Api {
            version: version(),
            make_credential: entry!("WebAuthNAuthenticatorMakeCredential"),
            get_assertion: entry!("WebAuthNAuthenticatorGetAssertion"),
            free_attestation: entry!("WebAuthNFreeCredentialAttestation"),
            free_assertion: entry!("WebAuthNFreeAssertion"),
            cancellation_id: entry!("WebAuthNGetCancellationId"),
            cancel: entry!("WebAuthNCancelCurrentOperation"),
            error_name: entry!("WebAuthNGetErrorName"),
        })
    }
}

/// "system" where Windows' WebAuthn API can read a key's secret, which API version 4 brought
/// (`pHmacSecretSaltValues`); "system-once" from API 8, where it reads the secret as it adds the
/// key, so adding takes one dialog rather than two; "none" otherwise, which hides the feature.
pub fn support() -> &'static str {
    support_for(api().map(|api| api.version))
}

fn support_for(version: Option<u32>) -> &'static str {
    match version {
        Some(v) if v >= WEBAUTHN_API_VERSION_8 as u32 => "system-once",
        Some(v) if v >= WEBAUTHN_API_VERSION_4 as u32 => "system",
        _ => "none",
    }
}

fn usable_api() -> Result<&'static Api, KeyError> {
    api()
        .filter(|api| api.version >= WEBAUTHN_API_VERSION_4 as u32)
        .ok_or_else(unsupported)
}

/// Add a key: Windows asks for its PIN (or for a new one) and a touch. From API version 8 it hands
/// back the secret with the key; before that the secret comes from the read core makes next.
pub fn create(keys: &SecurityKeys, window: isize, req: CreateReq) -> Result<CreateOut, KeyError> {
    let api = usable_api()?;
    let (_turn, cancel_id, cancelled) = begin_turn(keys, api)?;
    let request = build_registration(
        api.version,
        &req.rp_id,
        &req.user_name,
        &req.user_id,
        &req.salt,
        &req.exclude,
        cancel_id,
    );
    let mut made: *mut WEBAUTHN_CREDENTIAL_ATTESTATION = std::ptr::null_mut();
    // SAFETY: every pointer in `request` points into `request`, which outlives the call.
    let hr = unsafe {
        (api.make_credential)(
            owner(window),
            &request.rp,
            &request.user,
            &request.params,
            &request.client_data,
            &request.options,
            &mut made,
        )
    };
    // SAFETY: null, or filled in by Windows and valid until freed below.
    let result = match unsafe { made.as_ref() } {
        _ if cancelled.load(Ordering::SeqCst) => Err(not_allowed()),
        Some(made) if hr.is_ok() => unsafe { read_attestation(made) },
        _ => Err(failure(api, hr)),
    };
    if !made.is_null() {
        // SAFETY: allocated by webauthn.dll for this call, freed once.
        unsafe { (api.free_attestation)(made) };
    }
    result
}

pub fn get(keys: &SecurityKeys, window: isize, req: GetReq) -> Result<GetOut, KeyError> {
    let api = usable_api()?;
    let (_turn, cancel_id, cancelled) = begin_turn(keys, api)?;
    let request = build_assertion(
        api.version,
        &req.rp_id,
        &req.allow,
        &req.salt,
        &req.user_verification,
        cancel_id,
    );
    let mut answer: *mut WEBAUTHN_ASSERTION = std::ptr::null_mut();
    // SAFETY: every pointer in `request` points into `request`, which outlives the call.
    let hr = unsafe {
        (api.get_assertion)(
            owner(window),
            request.rp_id.as_ptr(),
            &request.client_data,
            &request.options,
            &mut answer,
        )
    };
    // SAFETY: null, or filled in by Windows and valid until freed below.
    let result = match unsafe { answer.as_ref() } {
        _ if cancelled.load(Ordering::SeqCst) => Err(not_allowed()),
        Some(answer) if hr.is_ok() => unsafe { read_assertion(answer, &req.allow) },
        _ => Err(failure(api, hr)),
    };
    if !answer.is_null() {
        // SAFETY: allocated by webauthn.dll for this call, freed once.
        unsafe { (api.free_assertion)(answer) };
    }
    result
}

fn owner(window: isize) -> HWND {
    HWND(window as *mut c_void)
}

/// Take the key for one ceremony. Windows cancels by id, and the flag lets a cancel win over
/// whatever Windows reports on the way out.
fn begin_turn<'a>(
    keys: &'a SecurityKeys,
    api: &'static Api,
) -> Result<(Guard<'a>, GUID, Arc<AtomicBool>), KeyError> {
    let mut id = GUID::default();
    // SAFETY: writes one GUID.
    let hr = unsafe { (api.cancellation_id)(&mut id) };
    if hr.is_err() {
        return Err(failure(api, hr));
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    let flag = cancelled.clone();
    let turn = keys.begin(Box::new(move || {
        flag.store(true, Ordering::SeqCst);
        // SAFETY: reads one GUID. A request that already ended makes this a no-op.
        let _ = unsafe { (api.cancel)(&id) };
    }))?;
    Ok((turn, id, cancelled))
}

/// WebAuthn's own name for a failure, so a cancel or a timeout reads as NotAllowedError and
/// core's copy applies unchanged.
fn explain(name: &str, hr: HRESULT) -> KeyError {
    match name {
        "NotAllowedError" | "AbortError" => not_allowed(),
        // The key holds one of the credentials it was told to leave out.
        "InvalidStateError" => {
            KeyError::new("AlreadyAdded", "This key is already added to this vault.")
        }
        _ => KeyError::new(
            "Internal",
            format!(
                "Windows couldn't use the security key ({name}, {:#010x}).",
                hr.0 as u32
            ),
        ),
    }
}

fn failure(api: &Api, hr: HRESULT) -> KeyError {
    // SAFETY: returns a static string owned by webauthn.dll.
    let name = unsafe { wide_str((api.error_name)(hr)) }.unwrap_or_default();
    explain(&name, hr)
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// A string Windows handed over, or None for a null pointer or broken UTF-16.
///
/// # Safety
/// `text` must be null or point at a NUL-terminated UTF-16 string.
unsafe fn wide_str(text: PCWSTR) -> Option<String> {
    if text.is_null() {
        return None;
    }
    let len = (0..).take_while(|&i| *text.add(i) != 0).count();
    String::from_utf16(std::slice::from_raw_parts(text, len)).ok()
}

/// The client data Windows hashes for the key. No relying party checks it, as there is no
/// server, only the key's secret; the challenge is fresh all the same.
fn client_data_json(kind: &str, rp_id: &str) -> Vec<u8> {
    let mut challenge = [0u8; 32];
    getrandom::fill(&mut challenge).expect("the OS random source is available");
    serde_json::json!({
        "type": kind,
        "challenge": URL_SAFE_NO_PAD.encode(challenge),
        "origin": format!("https://{rp_id}"),
        "crossOrigin": false,
    })
    .to_string()
    .into_bytes()
}

fn client_data(json: &mut [u8]) -> WEBAUTHN_CLIENT_DATA {
    WEBAUTHN_CLIENT_DATA {
        dwVersion: WEBAUTHN_CLIENT_DATA_CURRENT_VERSION as u32,
        cbClientDataJSON: json.len() as u32,
        pbClientDataJSON: json.as_mut_ptr(),
        pwszHashAlgId: WEBAUTHN_HASH_ALGORITHM_SHA_256,
    }
}

fn uv_requirement(asked: &str) -> u32 {
    (match asked {
        "required" => WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED,
        "discouraged" => WEBAUTHN_USER_VERIFICATION_REQUIREMENT_DISCOURAGED,
        _ => WEBAUTHN_USER_VERIFICATION_REQUIREMENT_PREFERRED,
    }) as u32
}

/// Where a security key answers: never a phone (hybrid) or this PC (internal).
const KEY_TRANSPORTS: u32 = (WEBAUTHN_CTAP_TRANSPORT_USB
    | WEBAUTHN_CTAP_TRANSPORT_NFC
    | WEBAUTHN_CTAP_TRANSPORT_BLE) as u32;

/// One make-credential request: the buffers and the structures pointing into them, boxed and
/// filled in place so every pointer stays valid for as long as the request lives.
struct Registration {
    rp_id: Vec<u16>,
    rp_name: Vec<u16>,
    user_name: Vec<u16>,
    user_id: Vec<u8>,
    json: Vec<u8>,
    hmac_secret: BOOL,
    extension: WEBAUTHN_EXTENSION,
    prf_salt: Vec<u8>,
    prf_eval: WEBAUTHN_HMAC_SECRET_SALT,
    hints: [PCWSTR; 1],
    algorithms: [WEBAUTHN_COSE_CREDENTIAL_PARAMETER; 2],
    params: WEBAUTHN_COSE_CREDENTIAL_PARAMETERS,
    rp: WEBAUTHN_RP_ENTITY_INFORMATION,
    user: WEBAUTHN_USER_ENTITY_INFORMATION,
    client_data: WEBAUTHN_CLIENT_DATA,
    exclude_ids: Vec<Vec<u8>>,
    exclude_credentials: Vec<WEBAUTHN_CREDENTIAL_EX>,
    exclude_ptrs: Vec<*mut WEBAUTHN_CREDENTIAL_EX>,
    exclude_list: WEBAUTHN_CREDENTIAL_LIST,
    cancel_id: GUID,
    options: WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS,
}

/// Every Windows asks the key for hmac-secret, the extension PRF runs on. `bEnablePrf` (options
/// version 6, from API 6) is set as well, but it does not do that by itself: with it alone, Windows
/// sends the key no hmac-secret and the key makes a credential without a secret (#361). Firefox
/// and python-fido2 set both.
///
/// From API 8 (options version 8) the salt goes in as `pPRFGlobalEval`, as Firefox does, and Windows
/// hands back the secret with the key, within its one dialog. Before 8 it cannot, and core reads the
/// secret in a second whole prompt. API 8 also takes the `security-key` hint, so Windows opens on
/// the key's PIN rather than asking where to save a passkey. `exclude` is the vault's own
/// credential ids, so a key that already unlocks it refuses.
fn build_registration(
    api: u32,
    rp_id: &str,
    user_name: &str,
    user_id: &[u8],
    salt: &[u8],
    exclude: &[Vec<u8>],
    cancel_id: GUID,
) -> Box<Registration> {
    let mut boxed = Box::new(Registration {
        rp_id: wide(rp_id),
        rp_name: wide("Vault"),
        user_name: wide(user_name),
        user_id: user_id.to_vec(),
        json: client_data_json("webauthn.create", rp_id),
        hmac_secret: BOOL::from(true),
        extension: WEBAUTHN_EXTENSION::default(),
        prf_salt: salt.to_vec(),
        prf_eval: WEBAUTHN_HMAC_SECRET_SALT::default(),
        hints: [WEBAUTHN_CREDENTIAL_HINT_SECURITY_KEY],
        algorithms: [WEBAUTHN_COSE_CREDENTIAL_PARAMETER::default(); 2],
        params: WEBAUTHN_COSE_CREDENTIAL_PARAMETERS::default(),
        rp: WEBAUTHN_RP_ENTITY_INFORMATION::default(),
        user: WEBAUTHN_USER_ENTITY_INFORMATION::default(),
        client_data: WEBAUTHN_CLIENT_DATA::default(),
        exclude_ids: exclude.to_vec(),
        exclude_credentials: Vec::new(),
        exclude_ptrs: Vec::new(),
        exclude_list: WEBAUTHN_CREDENTIAL_LIST::default(),
        cancel_id,
        options: WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS::default(),
    });
    let r = &mut *boxed;
    r.exclude_credentials = r
        .exclude_ids
        .iter_mut()
        .map(|id| security_key(id))
        .collect();
    r.exclude_ptrs = r
        .exclude_credentials
        .iter_mut()
        .map(|c| c as *mut _)
        .collect();
    r.exclude_list = WEBAUTHN_CREDENTIAL_LIST {
        cCredentials: r.exclude_ptrs.len() as u32,
        ppCredentials: r.exclude_ptrs.as_mut_ptr(),
    };
    let exclude_list: *mut WEBAUTHN_CREDENTIAL_LIST = if r.exclude_ptrs.is_empty() {
        std::ptr::null_mut()
    } else {
        &mut r.exclude_list
    };
    let algorithm = |alg| WEBAUTHN_COSE_CREDENTIAL_PARAMETER {
        dwVersion: WEBAUTHN_COSE_CREDENTIAL_PARAMETER_CURRENT_VERSION as u32,
        pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
        lAlg: alg,
    };
    r.algorithms = [
        algorithm(WEBAUTHN_COSE_ALGORITHM_ECDSA_P256_WITH_SHA256),
        algorithm(WEBAUTHN_COSE_ALGORITHM_RSASSA_PKCS1_V1_5_WITH_SHA256),
    ];
    r.params = WEBAUTHN_COSE_CREDENTIAL_PARAMETERS {
        cCredentialParameters: r.algorithms.len() as u32,
        pCredentialParameters: r.algorithms.as_mut_ptr(),
    };
    r.rp = WEBAUTHN_RP_ENTITY_INFORMATION {
        dwVersion: WEBAUTHN_RP_ENTITY_INFORMATION_CURRENT_VERSION as u32,
        pwszId: r.rp_id.as_ptr(),
        pwszName: r.rp_name.as_ptr(),
        pwszIcon: std::ptr::null(),
    };
    r.user = WEBAUTHN_USER_ENTITY_INFORMATION {
        dwVersion: WEBAUTHN_USER_ENTITY_INFORMATION_CURRENT_VERSION as u32,
        cbId: r.user_id.len() as u32,
        pbId: r.user_id.as_mut_ptr(),
        pwszName: r.user_name.as_ptr(),
        pwszIcon: std::ptr::null(),
        pwszDisplayName: r.user_name.as_ptr(),
    };
    r.client_data = client_data(&mut r.json);
    r.extension = WEBAUTHN_EXTENSION {
        pwszExtensionIdentifier: WEBAUTHN_EXTENSIONS_IDENTIFIER_HMAC_SECRET,
        cbExtension: std::mem::size_of::<BOOL>() as u32,
        pvExtension: (&mut r.hmac_secret as *mut BOOL).cast(),
    };
    let enable_prf = api >= WEBAUTHN_API_VERSION_6 as u32;
    let read_at_create = api >= WEBAUTHN_API_VERSION_8 as u32;
    r.prf_eval = salt_of(&mut r.prf_salt);
    r.options = WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS {
        dwVersion: if read_at_create {
            WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_8
        } else if enable_prf {
            WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_6
        } else {
            WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_5
        } as u32,
        dwTimeoutMilliseconds: TIMEOUT_MS as u32,
        Extensions: WEBAUTHN_EXTENSIONS {
            cExtensions: 1,
            pExtensions: &mut r.extension,
        },
        dwAuthenticatorAttachment: WEBAUTHN_AUTHENTICATOR_ATTACHMENT_CROSS_PLATFORM as u32,
        // The unlock handle lives in the vault file; resident slots on a key are few.
        bRequireResidentKey: BOOL::from(false),
        // A key computes a different secret without its PIN, so a new key always uses it.
        dwUserVerificationRequirement: WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED as u32,
        dwAttestationConveyancePreference: WEBAUTHN_ATTESTATION_CONVEYANCE_PREFERENCE_NONE as u32,
        pCancellationId: &mut r.cancel_id,
        pExcludeCredentialList: exclude_list,
        bEnablePrf: BOOL::from(enable_prf),
        // A PRF input, which Windows hashes as a browser does: no HMAC_SECRET_VALUES flag.
        pPRFGlobalEval: if read_at_create {
            &mut r.prf_eval
        } else {
            std::ptr::null_mut()
        },
        // Bramble takes security keys only, so Windows need not ask which kind.
        cCredentialHints: if read_at_create {
            r.hints.len() as u32
        } else {
            0
        },
        ppwszCredentialHints: if read_at_create {
            r.hints.as_mut_ptr()
        } else {
            std::ptr::null_mut()
        },
        ..Default::default()
    };
    boxed
}

/// One get-assertion request, built like [`Registration`].
struct Assertion {
    rp_id: Vec<u16>,
    json: Vec<u8>,
    ids: Vec<Vec<u8>>,
    salts: Vec<Vec<u8>>,
    shared_salt: Vec<u8>,
    shared: WEBAUTHN_HMAC_SECRET_SALT,
    own: Vec<WEBAUTHN_HMAC_SECRET_SALT>,
    per_credential: Vec<WEBAUTHN_CRED_WITH_HMAC_SECRET_SALT>,
    salt_values: WEBAUTHN_HMAC_SECRET_SALT_VALUES,
    credentials: Vec<WEBAUTHN_CREDENTIAL_EX>,
    credential_ptrs: Vec<*mut WEBAUTHN_CREDENTIAL_EX>,
    allow_list: WEBAUTHN_CREDENTIAL_LIST,
    client_data: WEBAUTHN_CLIENT_DATA,
    hints: [PCWSTR; 1],
    cancel_id: GUID,
    options: WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS,
}

/// A credential on a security key, as an allow or exclude list names it.
fn security_key(id: &mut [u8]) -> WEBAUTHN_CREDENTIAL_EX {
    WEBAUTHN_CREDENTIAL_EX {
        dwVersion: WEBAUTHN_CREDENTIAL_EX_CURRENT_VERSION as u32,
        cbId: id.len() as u32,
        pbId: id.as_mut_ptr(),
        pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
        dwTransports: KEY_TRANSPORTS,
    }
}

fn salt_of(salt: &mut [u8]) -> WEBAUTHN_HMAC_SECRET_SALT {
    WEBAUTHN_HMAC_SECRET_SALT {
        cbFirst: salt.len() as u32,
        pbFirst: salt.as_mut_ptr(),
        ..Default::default()
    }
}

/// From API 8 (options version 8) the read carries the `security-key` hint, so Windows opens on the
/// key's PIN rather than asking where the passkey is.
fn build_assertion(
    api: u32,
    rp_id: &str,
    allow: &[(Vec<u8>, Vec<u8>)],
    salt: &[u8],
    user_verification: &str,
    cancel_id: GUID,
) -> Box<Assertion> {
    let mut boxed = Box::new(Assertion {
        rp_id: wide(rp_id),
        json: client_data_json("webauthn.get", rp_id),
        ids: allow.iter().map(|(id, _)| id.clone()).collect(),
        salts: allow.iter().map(|(_, own)| own.clone()).collect(),
        shared_salt: salt.to_vec(),
        shared: WEBAUTHN_HMAC_SECRET_SALT::default(),
        own: Vec::new(),
        per_credential: Vec::new(),
        salt_values: WEBAUTHN_HMAC_SECRET_SALT_VALUES::default(),
        credentials: Vec::new(),
        credential_ptrs: Vec::new(),
        allow_list: WEBAUTHN_CREDENTIAL_LIST::default(),
        client_data: WEBAUTHN_CLIENT_DATA::default(),
        hints: [WEBAUTHN_CREDENTIAL_HINT_SECURITY_KEY],
        cancel_id,
        options: WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS::default(),
    });
    let a = &mut *boxed;
    a.shared = salt_of(&mut a.shared_salt);
    a.own = a.salts.iter_mut().map(|own| salt_of(own)).collect();
    a.per_credential = a
        .ids
        .iter_mut()
        .zip(a.own.iter_mut())
        .map(|(id, own)| WEBAUTHN_CRED_WITH_HMAC_SECRET_SALT {
            cbCredID: id.len() as u32,
            pbCredID: id.as_mut_ptr(),
            pHmacSecretSalt: own,
        })
        .collect();
    a.salt_values = WEBAUTHN_HMAC_SECRET_SALT_VALUES {
        pGlobalHmacSalt: &mut a.shared,
        cCredWithHmacSecretSaltList: a.per_credential.len() as u32,
        pCredWithHmacSecretSaltList: a.per_credential.as_mut_ptr(),
    };
    a.credentials = a.ids.iter_mut().map(|id| security_key(id)).collect();
    a.credential_ptrs = a.credentials.iter_mut().map(|c| c as *mut _).collect();
    a.allow_list = WEBAUTHN_CREDENTIAL_LIST {
        cCredentials: a.credential_ptrs.len() as u32,
        ppCredentials: a.credential_ptrs.as_mut_ptr(),
    };
    a.client_data = client_data(&mut a.json);
    let hinted = api >= WEBAUTHN_API_VERSION_8 as u32;
    a.options = WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS {
        // pHmacSecretSaltValues came with version 6 (API 4), the hints with 8.
        dwVersion: if hinted {
            WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_8
        } else {
            WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_6
        } as u32,
        dwTimeoutMilliseconds: TIMEOUT_MS as u32,
        dwAuthenticatorAttachment: WEBAUTHN_AUTHENTICATOR_ATTACHMENT_CROSS_PLATFORM as u32,
        dwUserVerificationRequirement: uv_requirement(user_verification),
        // No WEBAUTHN_AUTHENTICATOR_HMAC_SECRET_VALUES_FLAG: the salts are PRF inputs.
        dwFlags: 0,
        pCancellationId: &mut a.cancel_id,
        pAllowCredentialList: &mut a.allow_list,
        pHmacSecretSaltValues: &mut a.salt_values,
        cCredentialHints: if hinted { a.hints.len() as u32 } else { 0 },
        ppwszCredentialHints: if hinted {
            a.hints.as_mut_ptr()
        } else {
            std::ptr::null_mut()
        },
        ..Default::default()
    };
    boxed
}

/// # Safety
/// `ptr` must point at `len` readable bytes, or be null.
unsafe fn bytes<'a>(ptr: *const u8, len: u32) -> &'a [u8] {
    if ptr.is_null() || len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len as usize)
    }
}

/// The UV bit of the authenticator data's flags, the byte after the 32-byte rpIdHash.
fn user_verified(auth_data: &[u8]) -> bool {
    auth_data.get(32).is_some_and(|flags| flags & 0x04 != 0)
}

/// The PRF output Windows read from the key, if it read one.
///
/// # Safety
/// `secret` must be null or point at a salt structure webauthn.dll filled in, still unfreed.
unsafe fn prf_output(secret: *const WEBAUTHN_HMAC_SECRET_SALT) -> Option<String> {
    let secret = secret.as_ref()?;
    let first = bytes(secret.pbFirst, secret.cbFirst);
    (!first.is_empty()).then(|| encode_secret(first.to_vec()))
}

/// A finished registration, read only as far as this Windows filled it in.
///
/// # Safety
/// `made` must be what webauthn.dll returned, still unfreed.
unsafe fn read_attestation(made: &WEBAUTHN_CREDENTIAL_ATTESTATION) -> Result<CreateOut, KeyError> {
    // dwUsedTransport came with version 3.
    if made.dwVersion >= WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_3 as u32
        && made.dwUsedTransport
            & (WEBAUTHN_CTAP_TRANSPORT_HYBRID | WEBAUTHN_CTAP_TRANSPORT_INTERNAL) as u32
            != 0
    {
        return Err(KeyError::new(
            "NotSecurityKey",
            "Bramble Desktop adds security keys only.",
        ));
    }
    let id = bytes(made.pbCredentialId, made.cbCredentialId);
    if id.is_empty() {
        return Err(KeyError::new("Internal", "The key returned no credential."));
    }
    // Extensions came with version 2, bPrfEnabled with version 5. Either one saying yes is enough,
    // as in Firefox: a "no" here skips the read, so a key that did make its secret must not lose
    // it to whichever of the two Windows left unset.
    let hmac_secret = if made.dwVersion >= WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_2 as u32 {
        hmac_secret_output(&made.Extensions)
    } else {
        None
    };
    let prf_enabled = if made.dwVersion >= WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_5 as u32 {
        Some(made.bPrfEnabled != 0 || hmac_secret == Some(true))
    } else {
        hmac_secret
    };
    // pHmacSecret came with version 7 (API 8): the secret Windows read before its dialog closed,
    // which spares core its second prompt.
    let prf_first_b64 = if made.dwVersion >= WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_7 as u32 {
        prf_output(made.pHmacSecret)
    } else {
        None
    };
    Ok(CreateOut {
        raw_id_b64: B64.encode(id),
        prf_enabled: if prf_first_b64.is_some() {
            Some(true)
        } else {
            prf_enabled
        },
        prf_first_b64,
        uv: user_verified(bytes(made.pbAuthenticatorData, made.cbAuthenticatorData)),
    })
}

/// The key's own answer to the hmac-secret extension: whether it made the credential a secret.
unsafe fn hmac_secret_output(extensions: &WEBAUTHN_EXTENSIONS) -> Option<bool> {
    if extensions.pExtensions.is_null() {
        return None;
    }
    std::slice::from_raw_parts(extensions.pExtensions, extensions.cExtensions as usize)
        .iter()
        .find(|e| wide_str(e.pwszExtensionIdentifier).is_some_and(|id| id == "hmac-secret"))
        .filter(|e| {
            !e.pvExtension.is_null() && e.cbExtension as usize >= std::mem::size_of::<BOOL>()
        })
        .map(|e| *(e.pvExtension as *const BOOL) != 0)
}

/// A finished assertion, read only as far as this Windows filled it in.
///
/// # Safety
/// `answer` must be what webauthn.dll returned, still unfreed.
unsafe fn read_assertion(
    answer: &WEBAUTHN_ASSERTION,
    allow: &[(Vec<u8>, Vec<u8>)],
) -> Result<GetOut, KeyError> {
    let raw_id = match (bytes(answer.Credential.pbId, answer.Credential.cbId), allow) {
        ([], [(only, _)]) => only.clone(),
        ([], _) => {
            return Err(KeyError::new(
                "Internal",
                "The key did not say which credential answered.",
            ))
        }
        (id, _) => id.to_vec(),
    };
    // pHmacSecret came with version 3.
    let secret = if answer.dwVersion >= WEBAUTHN_ASSERTION_VERSION_3 as u32 {
        prf_output(answer.pHmacSecret)
    } else {
        None
    };
    Ok(GetOut {
        raw_id_b64: B64.encode(raw_id),
        prf_first_b64: secret,
        uv: user_verified(bytes(
            answer.pbAuthenticatorData,
            answer.cbAuthenticatorData,
        )),
    })
}

#[cfg(test)]
mod tests {
    use super::super::UNLOCK_RP_ID;
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    fn bytes_at<'a>(ptr: *const u8, len: u32) -> &'a [u8] {
        unsafe { bytes(ptr, len) }
    }

    fn auth_data(flags: u8) -> Vec<u8> {
        let mut data = vec![0u8; 37];
        data[32] = flags;
        data
    }

    const SALT: [u8; 32] = [0x5A; 32];

    /// A registration as `create` builds it on a Windows with this API version.
    fn registration(api: i32, exclude: &[Vec<u8>]) -> Box<Registration> {
        build_registration(
            api as u32,
            UNLOCK_RP_ID,
            "YubiKey",
            &[7; 16],
            &SALT,
            exclude,
            GUID::default(),
        )
    }

    #[test]
    fn assertion_options_carry_per_credential_salts() {
        let allow = vec![
            (vec![1, 1], vec![0xA1; 32]),
            (vec![2, 2, 2], vec![0xB2; 32]),
        ];
        let shared = vec![0x5A; 32];
        let request = build_assertion(
            WEBAUTHN_API_VERSION_4 as u32,
            UNLOCK_RP_ID,
            &allow,
            &shared,
            "required",
            GUID::default(),
        );
        let options = &request.options;

        assert_eq!(
            options.dwVersion, 6,
            "pHmacSecretSaltValues came in version 6"
        );
        assert_eq!(options.cCredentialHints, 0, "hints came in version 8");
        assert!(options.ppwszCredentialHints.is_null());
        assert_eq!(
            options.dwUserVerificationRequirement,
            WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED as u32
        );
        assert_eq!(
            options.dwFlags & WEBAUTHN_AUTHENTICATOR_HMAC_SECRET_VALUES_FLAG as u32,
            0,
            "the salts are PRF inputs, which Windows hashes as a browser would"
        );
        let values = unsafe { &*options.pHmacSecretSaltValues };
        let global = unsafe { &*values.pGlobalHmacSalt };
        assert_eq!(bytes_at(global.pbFirst, global.cbFirst), &shared[..]);
        assert_eq!(values.cCredWithHmacSecretSaltList, 2);
        let list = unsafe { std::slice::from_raw_parts(values.pCredWithHmacSecretSaltList, 2) };
        for (entry, (id, salt)) in list.iter().zip(&allow) {
            assert_eq!(bytes_at(entry.pbCredID, entry.cbCredID), &id[..]);
            let own = unsafe { &*entry.pHmacSecretSalt };
            assert_eq!(bytes_at(own.pbFirst, own.cbFirst), &salt[..]);
        }

        let allowed = unsafe { &*options.pAllowCredentialList };
        assert_eq!(allowed.cCredentials, 2);
        let first = unsafe { &**allowed.ppCredentials };
        assert_eq!(bytes_at(first.pbId, first.cbId), &[1, 1]);
        assert_eq!(
            first.dwTransports
                & (WEBAUTHN_CTAP_TRANSPORT_HYBRID | WEBAUTHN_CTAP_TRANSPORT_INTERNAL) as u32,
            0,
            "a security key, not a phone or this PC"
        );
        assert_eq!(
            options.dwAuthenticatorAttachment,
            WEBAUTHN_AUTHENTICATOR_ATTACHMENT_CROSS_PLATFORM as u32
        );
    }

    #[test]
    fn user_verification_follows_the_request() {
        for (asked, expected) in [
            ("required", WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED),
            (
                "preferred",
                WEBAUTHN_USER_VERIFICATION_REQUIREMENT_PREFERRED,
            ),
            (
                "discouraged",
                WEBAUTHN_USER_VERIFICATION_REQUIREMENT_DISCOURAGED,
            ),
        ] {
            let request = build_assertion(
                WEBAUTHN_API_VERSION_8 as u32,
                UNLOCK_RP_ID,
                &[(vec![1], vec![2; 32])],
                &[3; 32],
                asked,
                GUID::default(),
            );
            assert_eq!(
                request.options.dwUserVerificationRequirement, expected as u32,
                "{asked}"
            );
        }
    }

    /// The hints a request sends, as text.
    fn hints(count: u32, list: *mut PCWSTR) -> Vec<String> {
        (0..count as usize)
            .map(|i| unsafe { wide_str(*list.add(i)) }.unwrap())
            .collect()
    }

    #[test]
    fn api_8_reads_go_straight_to_the_security_key() {
        let request = build_assertion(
            WEBAUTHN_API_VERSION_8 as u32,
            UNLOCK_RP_ID,
            &[(vec![1, 1], vec![0xA1; 32])],
            &[0x5A; 32],
            "required",
            GUID::default(),
        );
        let options = &request.options;
        assert_eq!(options.dwVersion, 8, "hints came in version 8");
        assert_eq!(
            hints(options.cCredentialHints, options.ppwszCredentialHints),
            ["security-key"]
        );
        assert!(
            !options.pHmacSecretSaltValues.is_null(),
            "the salts still go in"
        );
    }

    #[test]
    fn make_credential_enables_prf() {
        let request = registration(WEBAUTHN_API_VERSION_6, &[]);
        let options = &request.options;
        assert_eq!(options.dwVersion, 6);
        assert!(options.bEnablePrf != 0);
        assert!(
            options.pPRFGlobalEval.is_null(),
            "pPRFGlobalEval came in version 8"
        );
        assert_eq!(options.cCredentialHints, 0, "hints came in version 8");
        assert!(options.ppwszCredentialHints.is_null());
        assert_eq!(options.Extensions.cExtensions, 1);
        assert_eq!(
            unsafe { hmac_secret_output(&options.Extensions) },
            Some(true),
            "bEnablePrf alone sends the key no hmac-secret (#361)"
        );
        assert_eq!(
            options.dwUserVerificationRequirement,
            WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED as u32
        );
        assert_eq!(options.bRequireResidentKey, 0);
        assert_eq!(
            options.dwAuthenticatorAttachment,
            WEBAUTHN_AUTHENTICATOR_ATTACHMENT_CROSS_PLATFORM as u32
        );
        let params = unsafe {
            std::slice::from_raw_parts(
                request.params.pCredentialParameters,
                request.params.cCredentialParameters as usize,
            )
        };
        let algs: Vec<i32> = params.iter().map(|p| p.lAlg).collect();
        assert_eq!(
            algs,
            [
                WEBAUTHN_COSE_ALGORITHM_ECDSA_P256_WITH_SHA256,
                WEBAUTHN_COSE_ALGORITHM_RSASSA_PKCS1_V1_5_WITH_SHA256
            ]
        );
        assert_eq!(bytes_at(request.user.pbId, request.user.cbId), &[7; 16]);
    }

    #[test]
    fn api_8_reads_the_secret_while_the_key_is_added() {
        // One PIN and a second touch, in one dialog, rather than a second whole prompt.
        let request = registration(WEBAUTHN_API_VERSION_8, &[]);
        let options = &request.options;
        assert_eq!(options.dwVersion, 8, "pPRFGlobalEval came in version 8");
        assert!(options.bEnablePrf != 0);
        assert_eq!(
            unsafe { hmac_secret_output(&options.Extensions) },
            Some(true)
        );
        let eval = unsafe { &*options.pPRFGlobalEval };
        assert_eq!(bytes_at(eval.pbFirst, eval.cbFirst), &SALT[..]);
        assert!(eval.pbSecond.is_null(), "one PRF output is all a slot uses");
        assert_eq!(
            hints(options.cCredentialHints, options.ppwszCredentialHints),
            ["security-key"]
        );
        assert_eq!(
            options.dwFlags & WEBAUTHN_AUTHENTICATOR_HMAC_SECRET_VALUES_FLAG as u32,
            0,
            "the salt is a PRF input, which Windows hashes as a browser would"
        );
    }

    #[test]
    fn an_older_windows_asks_for_hmac_secret_alone() {
        let request = registration(WEBAUTHN_API_VERSION_4, &[]);
        assert_eq!(request.options.dwVersion, 5, "bEnablePrf came in version 6");
        assert_eq!(request.options.bEnablePrf, 0);
        assert!(request.options.pPRFGlobalEval.is_null());
        assert_eq!(request.options.Extensions.cExtensions, 1);
        let extension = unsafe { &*request.options.Extensions.pExtensions };
        assert_eq!(
            unsafe { wide_str(extension.pwszExtensionIdentifier) }.as_deref(),
            Some("hmac-secret")
        );
        assert!(unsafe { *(extension.pvExtension as *const BOOL) } != 0);
    }

    #[test]
    fn make_credential_leaves_out_the_keys_the_vault_has() {
        let request = registration(WEBAUTHN_API_VERSION_6, &[vec![4, 2], vec![6]]);
        let list = unsafe { &*request.options.pExcludeCredentialList };
        assert_eq!(list.cCredentials, 2);
        let first = unsafe { &**list.ppCredentials };
        assert_eq!(bytes_at(first.pbId, first.cbId), &[4, 2]);
        assert_eq!(first.dwTransports, KEY_TRANSPORTS);

        let fresh = registration(WEBAUTHN_API_VERSION_6, &[]);
        assert!(fresh.options.pExcludeCredentialList.is_null());
    }

    #[test]
    fn a_key_the_vault_already_has_reads_as_already_added() {
        let excluded = explain("InvalidStateError", HRESULT(0x8009_000F_u32 as i32));
        assert_eq!(excluded.code, "AlreadyAdded");
    }

    #[test]
    fn client_data_is_json_with_a_fresh_challenge() {
        let parse = |json: Vec<u8>| serde_json::from_slice::<serde_json::Value>(&json).unwrap();
        let first = parse(client_data_json("webauthn.get", UNLOCK_RP_ID));
        let second = parse(client_data_json("webauthn.get", UNLOCK_RP_ID));
        assert_eq!(first["type"], "webauthn.get");
        assert_eq!(first["origin"], "https://unlock.bramble.sh");
        let challenge = first["challenge"].as_str().unwrap();
        assert_eq!(URL_SAFE_NO_PAD.decode(challenge).unwrap().len(), 32);
        assert_ne!(first["challenge"], second["challenge"]);
    }

    #[test]
    fn support_needs_api_version_4() {
        assert_eq!(support_for(None), "none", "no webauthn.dll at all");
        assert_eq!(support_for(Some(3)), "none", "no hmac-secret salts yet");
        assert_eq!(support_for(Some(4)), "system");
        assert_eq!(
            support_for(Some(7)),
            "system",
            "a second prompt reads the secret"
        );
        assert_eq!(
            support_for(Some(8)),
            "system-once",
            "pPRFGlobalEval came in API 8"
        );
        assert_eq!(support_for(Some(9)), "system-once");
    }

    #[test]
    fn a_cancel_or_timeout_reads_as_not_allowed() {
        let cancelled = HRESULT(0x8009_0036_u32 as i32);
        assert_eq!(
            explain("NotAllowedError", cancelled).code,
            "NotAllowedError"
        );
        assert_eq!(explain("AbortError", cancelled).code, "NotAllowedError");
        // Anything else keeps WebAuthn's name for the screen. (InvalidStateError is not "anything
        // else": it is a key the vault already has.)
        let other = explain("NotSupportedError", HRESULT(0x8009_0029_u32 as i32));
        assert_eq!(other.code, "Internal");
        assert!(
            other.message.contains("NotSupportedError"),
            "{}",
            other.message
        );
    }

    #[test]
    fn an_assertion_gives_its_prf_output_and_uv() {
        let mut data = auth_data(0x05);
        let mut id = vec![9, 9];
        let mut first = vec![0x42; 32];
        let mut secret = WEBAUTHN_HMAC_SECRET_SALT {
            cbFirst: 32,
            pbFirst: first.as_mut_ptr(),
            ..Default::default()
        };
        let assertion = WEBAUTHN_ASSERTION {
            dwVersion: 3,
            cbAuthenticatorData: data.len() as u32,
            pbAuthenticatorData: data.as_mut_ptr(),
            Credential: WEBAUTHN_CREDENTIAL {
                dwVersion: 1,
                cbId: id.len() as u32,
                pbId: id.as_mut_ptr(),
                pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
            },
            pHmacSecret: &mut secret,
            ..Default::default()
        };
        let out = unsafe { read_assertion(&assertion, &[]) }.unwrap();
        assert_eq!(out.raw_id_b64, B64.encode([9, 9]));
        assert_eq!(out.prf_first_b64, Some(B64.encode([0x42; 32])));
        assert!(out.uv);

        let mut data = auth_data(0x01);
        let unverified = WEBAUTHN_ASSERTION {
            cbAuthenticatorData: data.len() as u32,
            pbAuthenticatorData: data.as_mut_ptr(),
            ..assertion
        };
        assert!(!unsafe { read_assertion(&unverified, &[]) }.unwrap().uv);
    }

    #[test]
    fn an_assertion_from_before_prf_gives_no_secret() {
        // Version 2 has no pHmacSecret: whatever sits where it would be is not ours to read.
        let mut data = auth_data(0x05);
        let mut first = vec![0x42; 32];
        let mut secret = WEBAUTHN_HMAC_SECRET_SALT {
            cbFirst: 32,
            pbFirst: first.as_mut_ptr(),
            ..Default::default()
        };
        let assertion = WEBAUTHN_ASSERTION {
            dwVersion: 2,
            cbAuthenticatorData: data.len() as u32,
            pbAuthenticatorData: data.as_mut_ptr(),
            pHmacSecret: &mut secret,
            ..Default::default()
        };
        let allow = [(vec![4, 4], vec![0; 32])];
        let out = unsafe { read_assertion(&assertion, &allow) }.unwrap();
        assert_eq!(out.prf_first_b64, None);
        assert_eq!(
            out.raw_id_b64,
            B64.encode([4, 4]),
            "the only allowed key answered"
        );
    }

    #[test]
    fn a_registration_reports_prf_and_uv() {
        let mut data = auth_data(0x45);
        let mut id = vec![5, 6, 7];
        let attestation = WEBAUTHN_CREDENTIAL_ATTESTATION {
            dwVersion: 5,
            cbAuthenticatorData: data.len() as u32,
            pbAuthenticatorData: data.as_mut_ptr(),
            cbCredentialId: id.len() as u32,
            pbCredentialId: id.as_mut_ptr(),
            dwUsedTransport: WEBAUTHN_CTAP_TRANSPORT_USB as u32,
            bPrfEnabled: BOOL::from(true),
            ..Default::default()
        };
        let out = unsafe { read_attestation(&attestation) }.unwrap();
        assert_eq!(out.raw_id_b64, B64.encode([5, 6, 7]));
        assert_eq!(out.prf_enabled, Some(true));
        assert_eq!(
            out.prf_first_b64, None,
            "the secret comes from the read that follows"
        );
        assert!(out.uv);
    }

    /// A registration as Windows returns it at this version, carrying `secret` in pHmacSecret.
    fn attestation_with_secret(
        version: u32,
        data: &mut [u8],
        id: &mut [u8],
        secret: &mut WEBAUTHN_HMAC_SECRET_SALT,
    ) -> WEBAUTHN_CREDENTIAL_ATTESTATION {
        WEBAUTHN_CREDENTIAL_ATTESTATION {
            dwVersion: version,
            cbAuthenticatorData: data.len() as u32,
            pbAuthenticatorData: data.as_mut_ptr(),
            cbCredentialId: id.len() as u32,
            pbCredentialId: id.as_mut_ptr(),
            dwUsedTransport: WEBAUTHN_CTAP_TRANSPORT_USB as u32,
            pHmacSecret: secret,
            ..Default::default()
        }
    }

    #[test]
    fn api_8_hands_over_the_secret_with_the_registration() {
        let (mut data, mut id, mut first) = (auth_data(0x45), vec![5, 6, 7], vec![0x42; 32]);
        let mut secret = WEBAUTHN_HMAC_SECRET_SALT {
            cbFirst: 32,
            pbFirst: first.as_mut_ptr(),
            ..Default::default()
        };
        let made = attestation_with_secret(7, &mut data, &mut id, &mut secret);
        let out = unsafe { read_attestation(&made) }.unwrap();
        assert_eq!(out.prf_first_b64, Some(B64.encode([0x42; 32])));
        assert_eq!(
            out.prf_enabled,
            Some(true),
            "a secret is enough, whatever bPrfEnabled says"
        );
        assert!(out.uv);
    }

    #[test]
    fn a_registration_from_before_api_8_gives_no_secret() {
        // Version 6 has no pHmacSecret: whatever sits where it would be is not ours to read.
        let (mut data, mut id, mut first) = (auth_data(0x45), vec![5], vec![0x42; 32]);
        let mut secret = WEBAUTHN_HMAC_SECRET_SALT {
            cbFirst: 32,
            pbFirst: first.as_mut_ptr(),
            ..Default::default()
        };
        let made = attestation_with_secret(6, &mut data, &mut id, &mut secret);
        assert_eq!(
            unsafe { read_attestation(&made) }.unwrap().prf_first_b64,
            None
        );
    }

    #[test]
    fn an_older_registration_reports_prf_through_hmac_secret() {
        let mut data = auth_data(0x45);
        let mut id = vec![5];
        let mut on = BOOL::from(true);
        let mut extension = WEBAUTHN_EXTENSION {
            pwszExtensionIdentifier: WEBAUTHN_EXTENSIONS_IDENTIFIER_HMAC_SECRET,
            cbExtension: std::mem::size_of::<BOOL>() as u32,
            pvExtension: (&mut on as *mut BOOL).cast(),
        };
        let attestation = WEBAUTHN_CREDENTIAL_ATTESTATION {
            dwVersion: 4,
            cbAuthenticatorData: data.len() as u32,
            pbAuthenticatorData: data.as_mut_ptr(),
            cbCredentialId: 1,
            pbCredentialId: id.as_mut_ptr(),
            Extensions: WEBAUTHN_EXTENSIONS {
                cExtensions: 1,
                pExtensions: &mut extension,
            },
            dwUsedTransport: WEBAUTHN_CTAP_TRANSPORT_USB as u32,
            ..Default::default()
        };
        assert_eq!(
            unsafe { read_attestation(&attestation) }
                .unwrap()
                .prf_enabled,
            Some(true)
        );
    }

    #[test]
    fn either_answer_counts_as_prf() {
        // Windows' bPrfEnabled and the key's own hmac-secret answer: one yes is enough, and only
        // a no from both skips the read that follows.
        for (windows_says, key_says, enabled) in [
            (true, None, true),
            (false, Some(true), true),
            (false, Some(false), false),
            (false, None, false),
        ] {
            let mut data = auth_data(0x45);
            let mut id = vec![5];
            let mut answer = BOOL::from(key_says.unwrap_or(false));
            let mut extension = WEBAUTHN_EXTENSION {
                pwszExtensionIdentifier: WEBAUTHN_EXTENSIONS_IDENTIFIER_HMAC_SECRET,
                cbExtension: std::mem::size_of::<BOOL>() as u32,
                pvExtension: (&mut answer as *mut BOOL).cast(),
            };
            let attestation = WEBAUTHN_CREDENTIAL_ATTESTATION {
                dwVersion: 5,
                cbAuthenticatorData: data.len() as u32,
                pbAuthenticatorData: data.as_mut_ptr(),
                cbCredentialId: 1,
                pbCredentialId: id.as_mut_ptr(),
                Extensions: if key_says.is_some() {
                    WEBAUTHN_EXTENSIONS {
                        cExtensions: 1,
                        pExtensions: &mut extension,
                    }
                } else {
                    WEBAUTHN_EXTENSIONS::default()
                },
                dwUsedTransport: WEBAUTHN_CTAP_TRANSPORT_USB as u32,
                bPrfEnabled: BOOL::from(windows_says),
                ..Default::default()
            };
            assert_eq!(
                unsafe { read_attestation(&attestation) }
                    .unwrap()
                    .prf_enabled,
                Some(enabled),
                "Windows {windows_says}, key {key_says:?}"
            );
        }
    }

    #[test]
    fn a_passkey_saved_on_a_phone_or_this_pc_is_refused() {
        for transport in [
            WEBAUTHN_CTAP_TRANSPORT_HYBRID,
            WEBAUTHN_CTAP_TRANSPORT_INTERNAL,
        ] {
            let mut data = auth_data(0x45);
            let mut id = vec![5];
            let attestation = WEBAUTHN_CREDENTIAL_ATTESTATION {
                dwVersion: 5,
                cbAuthenticatorData: data.len() as u32,
                pbAuthenticatorData: data.as_mut_ptr(),
                cbCredentialId: 1,
                pbCredentialId: id.as_mut_ptr(),
                dwUsedTransport: transport as u32,
                bPrfEnabled: BOOL::from(true),
                ..Default::default()
            };
            let refused = unsafe { read_attestation(&attestation) }.unwrap_err();
            assert_eq!(refused.code, "NotSecurityKey", "transport {transport}");
        }
    }

    /// Every WebAuthn name this file uses; the generator adds what they depend on.
    const BINDINGS: &[&str] = &[
        "WEBAUTHN_API_VERSION_4",
        "WEBAUTHN_API_VERSION_6",
        "WEBAUTHN_API_VERSION_8",
        "WEBAUTHN_ASSERTION",
        "WEBAUTHN_ASSERTION_VERSION_3",
        "WEBAUTHN_ATTESTATION_CONVEYANCE_PREFERENCE_NONE",
        "WEBAUTHN_AUTHENTICATOR_ATTACHMENT_CROSS_PLATFORM",
        "WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS",
        "WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_6",
        "WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_8",
        "WEBAUTHN_AUTHENTICATOR_HMAC_SECRET_VALUES_FLAG",
        "WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS",
        "WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_5",
        "WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_6",
        "WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_8",
        "WEBAUTHN_CLIENT_DATA",
        "WEBAUTHN_CLIENT_DATA_CURRENT_VERSION",
        "WEBAUTHN_COSE_ALGORITHM_ECDSA_P256_WITH_SHA256",
        "WEBAUTHN_COSE_ALGORITHM_RSASSA_PKCS1_V1_5_WITH_SHA256",
        "WEBAUTHN_COSE_CREDENTIAL_PARAMETER",
        "WEBAUTHN_COSE_CREDENTIAL_PARAMETERS",
        "WEBAUTHN_COSE_CREDENTIAL_PARAMETER_CURRENT_VERSION",
        "WEBAUTHN_CREDENTIAL",
        "WEBAUTHN_CREDENTIAL_ATTESTATION",
        "WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_2",
        "WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_3",
        "WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_5",
        "WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_7",
        "WEBAUTHN_CREDENTIAL_EX",
        "WEBAUTHN_CREDENTIAL_EX_CURRENT_VERSION",
        "WEBAUTHN_CREDENTIAL_HINT_SECURITY_KEY",
        "WEBAUTHN_CREDENTIAL_LIST",
        "WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY",
        "WEBAUTHN_CRED_WITH_HMAC_SECRET_SALT",
        "WEBAUTHN_CTAP_TRANSPORT_BLE",
        "WEBAUTHN_CTAP_TRANSPORT_HYBRID",
        "WEBAUTHN_CTAP_TRANSPORT_INTERNAL",
        "WEBAUTHN_CTAP_TRANSPORT_NFC",
        "WEBAUTHN_CTAP_TRANSPORT_USB",
        "WEBAUTHN_EXTENSION",
        "WEBAUTHN_EXTENSIONS",
        "WEBAUTHN_EXTENSIONS_IDENTIFIER_HMAC_SECRET",
        "WEBAUTHN_HASH_ALGORITHM_SHA_256",
        "WEBAUTHN_HMAC_SECRET_SALT",
        "WEBAUTHN_HMAC_SECRET_SALT_VALUES",
        "WEBAUTHN_RP_ENTITY_INFORMATION",
        "WEBAUTHN_RP_ENTITY_INFORMATION_CURRENT_VERSION",
        "WEBAUTHN_USER_ENTITY_INFORMATION",
        "WEBAUTHN_USER_ENTITY_INFORMATION_CURRENT_VERSION",
        "WEBAUTHN_USER_VERIFICATION_REQUIREMENT_DISCOURAGED",
        "WEBAUTHN_USER_VERIFICATION_REQUIREMENT_PREFERRED",
        "WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED",
    ];

    /// Regenerates webauthn_bindings.rs from the metadata windows-bindgen ships and fails if the
    /// committed copy differed, so a stale or hand-edited file cannot pass. To use another name, add
    /// it above, run this test once to regenerate, then review and commit the file.
    #[test]
    fn webauthn_bindings_are_current() {
        let (before, after) = windows_bindgen::builder()
            .sys()
            .filters(BINDINGS)
            .output(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/src/security_key/webauthn_bindings.rs"
            ))
            .write_diff();
        assert!(
            before == after,
            "webauthn_bindings.rs was out of date and has been regenerated: review and commit it"
        );
    }
}
