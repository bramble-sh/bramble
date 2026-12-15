pub type BOOL = i32;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct CTAPCBOR_HYBRID_STORAGE_LINKED_DATA {
    pub dwVersion: DWORD,
    pub cbContactId: DWORD,
    pub pbContactId: PBYTE,
    pub cbLinkId: DWORD,
    pub pbLinkId: PBYTE,
    pub cbLinkSecret: DWORD,
    pub pbLinkSecret: PBYTE,
    pub cbPublicKey: DWORD,
    pub pbPublicKey: PBYTE,
    pub pwszAuthenticatorName: PCWSTR,
    pub wEncodedTunnelServerDomain: WORD,
}
impl Default for CTAPCBOR_HYBRID_STORAGE_LINKED_DATA {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub type DWORD = u32;
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct GUID {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}
pub type LONG = i32;
pub type PBYTE = *mut u8;
pub type PCTAPCBOR_HYBRID_STORAGE_LINKED_DATA = *mut CTAPCBOR_HYBRID_STORAGE_LINKED_DATA;
pub type PCWSTR = *const u16;
pub type PVOID = *mut core::ffi::c_void;
pub type PWEBAUTHN_COSE_CREDENTIAL_PARAMETER = *mut WEBAUTHN_COSE_CREDENTIAL_PARAMETER;
pub type PWEBAUTHN_CREDENTIAL = *mut WEBAUTHN_CREDENTIAL;
pub type PWEBAUTHN_CREDENTIAL_EX = *mut WEBAUTHN_CREDENTIAL_EX;
pub type PWEBAUTHN_CREDENTIAL_LIST = *mut WEBAUTHN_CREDENTIAL_LIST;
pub type PWEBAUTHN_CRED_WITH_HMAC_SECRET_SALT = *mut WEBAUTHN_CRED_WITH_HMAC_SECRET_SALT;
pub type PWEBAUTHN_EXTENSION = *mut WEBAUTHN_EXTENSION;
pub type PWEBAUTHN_HMAC_SECRET_SALT = *mut WEBAUTHN_HMAC_SECRET_SALT;
pub type PWEBAUTHN_HMAC_SECRET_SALT_VALUES = *mut WEBAUTHN_HMAC_SECRET_SALT_VALUES;
pub const WEBAUTHN_API_VERSION_4: i32 = 4;
pub const WEBAUTHN_API_VERSION_6: i32 = 6;
pub const WEBAUTHN_API_VERSION_8: i32 = 8;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_ASSERTION {
    pub dwVersion: DWORD,
    pub cbAuthenticatorData: DWORD,
    pub pbAuthenticatorData: PBYTE,
    pub cbSignature: DWORD,
    pub pbSignature: PBYTE,
    pub Credential: WEBAUTHN_CREDENTIAL,
    pub cbUserId: DWORD,
    pub pbUserId: PBYTE,
    pub Extensions: WEBAUTHN_EXTENSIONS,
    pub cbCredLargeBlob: DWORD,
    pub pbCredLargeBlob: PBYTE,
    pub dwCredLargeBlobStatus: DWORD,
    pub pHmacSecret: PWEBAUTHN_HMAC_SECRET_SALT,
    pub dwUsedTransport: DWORD,
    pub cbUnsignedExtensionOutputs: DWORD,
    pub pbUnsignedExtensionOutputs: PBYTE,
    pub cbClientDataJSON: DWORD,
    pub pbClientDataJSON: PBYTE,
    pub cbAuthenticationResponseJSON: DWORD,
    pub pbAuthenticationResponseJSON: PBYTE,
}
impl Default for WEBAUTHN_ASSERTION {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_ASSERTION_VERSION_3: i32 = 3;
pub const WEBAUTHN_ATTESTATION_CONVEYANCE_PREFERENCE_NONE: i32 = 1;
pub const WEBAUTHN_AUTHENTICATOR_ATTACHMENT_CROSS_PLATFORM: i32 = 2;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS {
    pub dwVersion: DWORD,
    pub dwTimeoutMilliseconds: DWORD,
    pub CredentialList: WEBAUTHN_CREDENTIALS,
    pub Extensions: WEBAUTHN_EXTENSIONS,
    pub dwAuthenticatorAttachment: DWORD,
    pub dwUserVerificationRequirement: DWORD,
    pub dwFlags: DWORD,
    pub pwszU2fAppId: PCWSTR,
    pub pbU2fAppId: *mut BOOL,
    pub pCancellationId: *mut GUID,
    pub pAllowCredentialList: PWEBAUTHN_CREDENTIAL_LIST,
    pub dwCredLargeBlobOperation: DWORD,
    pub cbCredLargeBlob: DWORD,
    pub pbCredLargeBlob: PBYTE,
    pub pHmacSecretSaltValues: PWEBAUTHN_HMAC_SECRET_SALT_VALUES,
    pub bBrowserInPrivateMode: BOOL,
    pub pLinkedDevice: PCTAPCBOR_HYBRID_STORAGE_LINKED_DATA,
    pub bAutoFill: BOOL,
    pub cbJsonExt: DWORD,
    pub pbJsonExt: PBYTE,
    pub cCredentialHints: DWORD,
    pub ppwszCredentialHints: *mut PCWSTR,
    pub pwszRemoteWebOrigin: PCWSTR,
    pub cbPublicKeyCredentialRequestOptionsJSON: DWORD,
    pub pbPublicKeyCredentialRequestOptionsJSON: PBYTE,
    pub cbAuthenticatorId: DWORD,
    pub pbAuthenticatorId: PBYTE,
}
impl Default for WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_6: i32 = 6;
pub const WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_8: i32 = 8;
pub const WEBAUTHN_AUTHENTICATOR_HMAC_SECRET_VALUES_FLAG: i32 = 1048576;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS {
    pub dwVersion: DWORD,
    pub dwTimeoutMilliseconds: DWORD,
    pub CredentialList: WEBAUTHN_CREDENTIALS,
    pub Extensions: WEBAUTHN_EXTENSIONS,
    pub dwAuthenticatorAttachment: DWORD,
    pub bRequireResidentKey: BOOL,
    pub dwUserVerificationRequirement: DWORD,
    pub dwAttestationConveyancePreference: DWORD,
    pub dwFlags: DWORD,
    pub pCancellationId: *mut GUID,
    pub pExcludeCredentialList: PWEBAUTHN_CREDENTIAL_LIST,
    pub dwEnterpriseAttestation: DWORD,
    pub dwLargeBlobSupport: DWORD,
    pub bPreferResidentKey: BOOL,
    pub bBrowserInPrivateMode: BOOL,
    pub bEnablePrf: BOOL,
    pub pLinkedDevice: PCTAPCBOR_HYBRID_STORAGE_LINKED_DATA,
    pub cbJsonExt: DWORD,
    pub pbJsonExt: PBYTE,
    pub pPRFGlobalEval: PWEBAUTHN_HMAC_SECRET_SALT,
    pub cCredentialHints: DWORD,
    pub ppwszCredentialHints: *mut PCWSTR,
    pub bThirdPartyPayment: BOOL,
    pub pwszRemoteWebOrigin: PCWSTR,
    pub cbPublicKeyCredentialCreationOptionsJSON: DWORD,
    pub pbPublicKeyCredentialCreationOptionsJSON: PBYTE,
    pub cbAuthenticatorId: DWORD,
    pub pbAuthenticatorId: PBYTE,
}
impl Default for WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_5: i32 = 5;
pub const WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_6: i32 = 6;
pub const WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_8: i32 = 8;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_CLIENT_DATA {
    pub dwVersion: DWORD,
    pub cbClientDataJSON: DWORD,
    pub pbClientDataJSON: PBYTE,
    pub pwszHashAlgId: PCWSTR,
}
impl Default for WEBAUTHN_CLIENT_DATA {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_CLIENT_DATA_CURRENT_VERSION: i32 = 1;
pub const WEBAUTHN_COSE_ALGORITHM_ECDSA_P256_WITH_SHA256: i32 = -7;
pub const WEBAUTHN_COSE_ALGORITHM_RSASSA_PKCS1_V1_5_WITH_SHA256: i32 = -257;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_COSE_CREDENTIAL_PARAMETER {
    pub dwVersion: DWORD,
    pub pwszCredentialType: PCWSTR,
    pub lAlg: LONG,
}
impl Default for WEBAUTHN_COSE_CREDENTIAL_PARAMETER {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_COSE_CREDENTIAL_PARAMETERS {
    pub cCredentialParameters: DWORD,
    pub pCredentialParameters: PWEBAUTHN_COSE_CREDENTIAL_PARAMETER,
}
impl Default for WEBAUTHN_COSE_CREDENTIAL_PARAMETERS {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_COSE_CREDENTIAL_PARAMETER_CURRENT_VERSION: i32 = 1;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_CREDENTIAL {
    pub dwVersion: DWORD,
    pub cbId: DWORD,
    pub pbId: PBYTE,
    pub pwszCredentialType: PCWSTR,
}
impl Default for WEBAUTHN_CREDENTIAL {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_CREDENTIALS {
    pub cCredentials: DWORD,
    pub pCredentials: PWEBAUTHN_CREDENTIAL,
}
impl Default for WEBAUTHN_CREDENTIALS {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_CREDENTIAL_ATTESTATION {
    pub dwVersion: DWORD,
    pub pwszFormatType: PCWSTR,
    pub cbAuthenticatorData: DWORD,
    pub pbAuthenticatorData: PBYTE,
    pub cbAttestation: DWORD,
    pub pbAttestation: PBYTE,
    pub dwAttestationDecodeType: DWORD,
    pub pvAttestationDecode: PVOID,
    pub cbAttestationObject: DWORD,
    pub pbAttestationObject: PBYTE,
    pub cbCredentialId: DWORD,
    pub pbCredentialId: PBYTE,
    pub Extensions: WEBAUTHN_EXTENSIONS,
    pub dwUsedTransport: DWORD,
    pub bEpAtt: BOOL,
    pub bLargeBlobSupported: BOOL,
    pub bResidentKey: BOOL,
    pub bPrfEnabled: BOOL,
    pub cbUnsignedExtensionOutputs: DWORD,
    pub pbUnsignedExtensionOutputs: PBYTE,
    pub pHmacSecret: PWEBAUTHN_HMAC_SECRET_SALT,
    pub bThirdPartyPayment: BOOL,
    pub dwTransports: DWORD,
    pub cbClientDataJSON: DWORD,
    pub pbClientDataJSON: PBYTE,
    pub cbRegistrationResponseJSON: DWORD,
    pub pbRegistrationResponseJSON: PBYTE,
}
impl Default for WEBAUTHN_CREDENTIAL_ATTESTATION {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_2: i32 = 2;
pub const WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_3: i32 = 3;
pub const WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_5: i32 = 5;
pub const WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_7: i32 = 7;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_CREDENTIAL_EX {
    pub dwVersion: DWORD,
    pub cbId: DWORD,
    pub pbId: PBYTE,
    pub pwszCredentialType: PCWSTR,
    pub dwTransports: DWORD,
}
impl Default for WEBAUTHN_CREDENTIAL_EX {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_CREDENTIAL_EX_CURRENT_VERSION: i32 = 1;
pub const WEBAUTHN_CREDENTIAL_HINT_SECURITY_KEY: PCWSTR =
    [115, 101, 99, 117, 114, 105, 116, 121, 45, 107, 101, 121, 0].as_ptr();
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_CREDENTIAL_LIST {
    pub cCredentials: DWORD,
    pub ppCredentials: *mut PWEBAUTHN_CREDENTIAL_EX,
}
impl Default for WEBAUTHN_CREDENTIAL_LIST {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY: PCWSTR =
    [112, 117, 98, 108, 105, 99, 45, 107, 101, 121, 0].as_ptr();
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_CRED_WITH_HMAC_SECRET_SALT {
    pub cbCredID: DWORD,
    pub pbCredID: PBYTE,
    pub pHmacSecretSalt: PWEBAUTHN_HMAC_SECRET_SALT,
}
impl Default for WEBAUTHN_CRED_WITH_HMAC_SECRET_SALT {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_CTAP_TRANSPORT_BLE: i32 = 4;
pub const WEBAUTHN_CTAP_TRANSPORT_HYBRID: i32 = 32;
pub const WEBAUTHN_CTAP_TRANSPORT_INTERNAL: i32 = 16;
pub const WEBAUTHN_CTAP_TRANSPORT_NFC: i32 = 2;
pub const WEBAUTHN_CTAP_TRANSPORT_USB: i32 = 1;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_EXTENSION {
    pub pwszExtensionIdentifier: PCWSTR,
    pub cbExtension: DWORD,
    pub pvExtension: PVOID,
}
impl Default for WEBAUTHN_EXTENSION {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_EXTENSIONS {
    pub cExtensions: DWORD,
    pub pExtensions: PWEBAUTHN_EXTENSION,
}
impl Default for WEBAUTHN_EXTENSIONS {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_EXTENSIONS_IDENTIFIER_HMAC_SECRET: PCWSTR =
    [104, 109, 97, 99, 45, 115, 101, 99, 114, 101, 116, 0].as_ptr();
pub const WEBAUTHN_HASH_ALGORITHM_SHA_256: PCWSTR = [83, 72, 65, 45, 50, 53, 54, 0].as_ptr();
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_HMAC_SECRET_SALT {
    pub cbFirst: DWORD,
    pub pbFirst: PBYTE,
    pub cbSecond: DWORD,
    pub pbSecond: PBYTE,
}
impl Default for WEBAUTHN_HMAC_SECRET_SALT {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_HMAC_SECRET_SALT_VALUES {
    pub pGlobalHmacSalt: PWEBAUTHN_HMAC_SECRET_SALT,
    pub cCredWithHmacSecretSaltList: DWORD,
    pub pCredWithHmacSecretSaltList: PWEBAUTHN_CRED_WITH_HMAC_SECRET_SALT,
}
impl Default for WEBAUTHN_HMAC_SECRET_SALT_VALUES {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_RP_ENTITY_INFORMATION {
    pub dwVersion: DWORD,
    pub pwszId: PCWSTR,
    pub pwszName: PCWSTR,
    pub pwszIcon: PCWSTR,
}
impl Default for WEBAUTHN_RP_ENTITY_INFORMATION {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_RP_ENTITY_INFORMATION_CURRENT_VERSION: i32 = 1;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct WEBAUTHN_USER_ENTITY_INFORMATION {
    pub dwVersion: DWORD,
    pub cbId: DWORD,
    pub pbId: PBYTE,
    pub pwszName: PCWSTR,
    pub pwszIcon: PCWSTR,
    pub pwszDisplayName: PCWSTR,
}
impl Default for WEBAUTHN_USER_ENTITY_INFORMATION {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}
pub const WEBAUTHN_USER_ENTITY_INFORMATION_CURRENT_VERSION: i32 = 1;
pub const WEBAUTHN_USER_VERIFICATION_REQUIREMENT_DISCOURAGED: i32 = 3;
pub const WEBAUTHN_USER_VERIFICATION_REQUIREMENT_PREFERRED: i32 = 2;
pub const WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED: i32 = 1;
pub type WORD = u16;
