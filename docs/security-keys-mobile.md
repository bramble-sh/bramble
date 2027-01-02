# Security keys on iOS and Android

Design for unlocking the mobile app with a FIDO2 security key (a YubiKey, say), held to the phone
over NFC or plugged into its USB-C port. How a key unlocks a vault (the PRF secret, the slot, the
two steps to add one) is in [security-keys.md](security-keys.md); how Firefox and the desktop app
got there is in [security-keys-desktop-firefox.md](security-keys-desktop-firefox.md). This doc
reuses that design and covers only what differs on a phone.

Status (2026-12-07): designed, not built. Both platforms were spiked on devices first (below).

## Why

Security keys were left off mobile because "Apple won't pass `prf` to security keys, and Android
blocks NFC". Both were wrong by now:

- **iOS 26.4** added PRF to AuthenticationServices' security-key requests
  (`ASAuthorizationSecurityKeyPublicKeyCredentialRegistrationRequest.prf` and the assertion's).
- **Android** needs no system API at all. An app can talk to a key itself, over NFC (the FIDO
  applet over `IsoDep`) and over USB host, with no Google Play Services.

A phone is where carrying one key for every device pays off most, and where a key held to the
back is quicker than typing a long master password on glass.

## Goals, non-goals, anti-goals

Goals:

- Add, use and remove a security key in the iOS app (26.4+) and the Android app, over NFC and
  USB-C, with the same slot format, labels and PIN rules as everywhere else.
- No Google Play Services on Android ([mobile-port.md](mobile-port.md)), in the app or any library.
- A wrong PIN never costs more than the one try the user made.

Non-goals:

- **Keys roaming between devices.** Slots never travel ([p2p-sync.md](p2p-sync.md), "Slots: NOT
  merged"), so each phone adds its own slot. One physical key serves them all.
- **"Unlock with a key only" on mobile.** The AutoFill extension (iOS) and the autofill unlock
  activity (Android) unlock on their own with the master password or the biometric cache; a vault
  with neither could not fill. Same reason as on desktop. A key is an extra way in.
- **Security keys inside the autofill extensions.** v1 unlocks the app only.
- **One-tap adding.** It needs `hmac-secret-mc` (YubiKey firmware 5.8+); the code takes a secret at
  create when one comes back, as elsewhere.
- **Bluetooth keys.**

Anti-goals:

- A PIN retried without the user retyping it.
- The secret going anywhere but the local crypto that unwraps the vault key.
- Anything from `com.google.android.gms`, directly or through a library.

## Spike results (2026-12-07)

YubiKey 5C NFC, firmware 5.7.4, FIDO PIN set, "always require UV" off. Same rpID (`bramble.sh`)
and the same request shape as the desktop: ES256, resident key discouraged, UV required, PRF
evaluated on one salt. The spike code is not in the repo.

| | iPhone 16 Plus, iOS 27.2.1 | Pixel 8, Android 17 |
| --- | --- | --- |
| How | Debug screen in the app, `ASAuthorizationSecurityKeyPublicKeyCredentialProvider` | Standalone test app, yubikit-android 3.2.1 (`WebAuthnClient`, PRF extension) |
| PIN | iOS's own sheet | The app's own field |
| Add over NFC | Worked. `prf` supported, no secret at create | Worked, 1.5 s, one tap. `prf.enabled`, no secret at create |
| Read over NFC | 32 bytes, `uv` set, the same secret twice | 32 bytes, `uv` set, about 1.1 s, one tap, the same secret three times |
| Read over USB-C | The same secret as over NFC | The same secret as over NFC, 1.7 s, after Android's USB permission prompt |
| Add the same key again | Refused, `ASAuthorizationError` 1006 (`matchedExcludedCredential`) | Refused, CTAP `CREDENTIAL_EXCLUDED` (0x19) |

Each read runs a fresh key agreement, so the same 32 bytes across reads (and across NFC and USB)
means each platform hands back the real secret, not the still-encrypted output WebKit bug 311099
describes. Android's dependencies were checked: yubikit, moshi, okio, slf4j and the Kotlin
standard library, nothing from Google.

Problems the spike hit, each handled below:

- **iOS "PIN incorrect" loop.** After a read was cancelled (error 1001), adding again made iOS say
  the PIN was wrong on every try. The key's counter was untouched (8 of 8), so the key never saw a
  wrong PIN; relaunching the app cleared it.
- **NFC drops.** Android's NFC lost the key (`TagLostException`) unless it was held still for two
  or three seconds; a phone case made it worse.
- **Two real wrong-PIN answers on Android**, which did cost two tries (restored by entering the PIN
  correctly on the Mac). The first spike build read the PIN field at the moment the key touched
  the phone, so the likeliest cause is a PIN read while still being typed. Unproven; 3.3.0's fix
  for requests re-sent while polling over NFC (below) is the other candidate.
- **yubikit-android 3.2.0+ needs compileSdk 37**; the app builds against 36 with AGP 8.13. The
  spike built against platform 37.0 on that same AGP without trouble.

## Approaches

### iOS

AuthenticationServices is the only route to a key's FIDO function on iOS: apps get NFC through
Core NFC but no FIDO over USB, and Apple's API covers NFC, USB-C and Lightning in one sheet. It
needs iOS 26.4 for PRF and an associated domain for each rpID the app asks under:
`webcredentials:unlock.bramble.sh` for new keys and `webcredentials:bramble.sh` for those from
before ([security-keys.md](security-keys.md), "One rpID for every key").
`/.well-known/apple-app-site-association` is live on bramble.sh (fc46c748) and the App ID has the
Associated Domains capability. **The same file has to be live on `unlock.bramble.sh` before an iOS
build with that rpID ships**, or adding a security key fails there; its server block is in the
private infra repo. Apple's servers fetch the file and keep a copy, so put it up a day ahead. iOS draws its own sheet and asks for the PIN itself, like Windows.

### Android

| | Approach | Trade-offs |
| --- | --- | --- |
| A | **yubikit-android** (`android` + `fido`, Apache-2.0) | Yubico's maintained CTAP2 client, NFC and USB transports, both PIN protocols, PRF. Spiked (3.2.1). Defaults to Yubico's USB vendor id, which one setting opens to any vendor; Yubico does not promise other brands work. 3.2.0+ needs compileSdk 37. |
| B | Our own CTAP2 client in Kotlin over `IsoDep` and `UsbDeviceConnection` | No dependency, but we would own APDU chaining, CTAPHID framing, both PIN protocols and the hmac-secret encryption: the same security-sensitive code the desktop design declined to own. |
| C | Our Rust core (authenticator-rs) with a Kotlin transport shim | One CTAP client for desktop and Android, but authenticator-rs has no pluggable transport for Android's NFC and USB APIs; adding one is a fork. |
| D | Credential Manager / FIDO2 API | Lives in Google Play Services. Ruled out. |

**Picked: A, at 3.3.0**, with the Android app's `compileSdkVersion` moving to 37 (`targetSdk`
and `minSdk` stay where they are, so no phone loses the app and no runtime behaviour changes).
3.1.0 builds against 36 and has no published vulnerability (checked 2026-12-07: Yubico's
advisories, GitHub's database and OSV, for it and moshi, okio, slf4j, jspecify and the Kotlin
standard library), but the releases after it fixed security-relevant faults without advisories,
all on the path where Bramble reads whatever device is held to the phone:

- 3.2.1 bounds TLV and CBOR lengths before allocating, so a hostile tag or USB device cannot make
  the app allocate its way into a crash.
- 3.3.0 turns malformed or endless responses into an exception instead of an unchecked error or a
  read that never ends.
- 3.3.0 stops `NFCCTAP_GETRESPONSE` polls from re-sending the request.

The dependency check is repeated on each bump. The plugin talks to yubikit through one Kotlin
class, so B stays a local swap.

## Design

### 1. Capabilities and rpID

`securityKeys` turns on for `android` and `ios` in `flags.ts`; `platformKeys` and `keyOnlyUnlock`
stay off on both. Security keys use the shared rpID on both, installed with `setWebauthnRpId`, as on
desktop. The runtime check hides the feature where nothing can reach a key: iOS before 26.4, an
Android phone with neither NFC nor USB host.

### 2. One plugin, two halves

A local Capacitor plugin, `SecurityKey`, installed the way the desktop installs its Tauri commands
(`installSecurityKeys` in a new `clients/mobile/src/adapters/security-key.ts`). It implements
core's `WebauthnBackend` and, on Android, the `SecurityKeyPinAdapter`. Same calls and error codes
as the desktop module (section 5 there), so the screens and core stay shared:

- `support()` → `"system"` on iOS 26.4+ (iOS asks for the PIN), `"inline"` on Android (Bramble
  asks), else `"none"`.
- `present()` → a USB key is attached (Android). NFC keys are never "present" ahead of time.
- `create({ rpId, userName, userIdB64, saltB64, pin?, newPin?, excludeB64? })`,
  `get({ rpId, allow, saltB64, userVerification, pin? })`, `cancel()`.
- Status events: `insert` becomes `hold` on a phone ("Hold your key to the back of the phone, or
  plug it in"), plus `touch`, `touch-again`, `done`. A new `hold-still` follows an NFC drop.
- Errors: `NotAllowedError` for a cancel or timeout, `PinWrong` with `attemptsLeft`,
  `PinAuthBlocked`, `PinBlocked`, `PinNotSet`, `PinPolicy`, `AlreadyAdded`.

A lock mid-request cancels it, as on desktop. The sheet itself must not cause one: iOS's sheet and
Android's USB permission prompt take the app out of the foreground, which "Immediately" took for
leaving, so a request made while unlocked arms the same one-trip grace as a file picker (#387).

### 3. iOS

Swift, `#available(iOS 26.4, *)`, one `ASAuthorizationController` per request.

- **Add:** a registration request (UV required, resident key discouraged, ES256, attestation none,
  `prf = .inputValues(salt)`, `excludedCredentials` from the vault), then, when no secret came back
  at create, an assertion request for it. Two iOS sheets; over NFC each is tap, PIN, tap again,
  because the key loses power between taps. The add form says so beforehand, as on Windows: "Your
  iPhone asks for your key's PIN and a tap, twice."
- **Unlock:** one assertion request, `allowedCredentials` from the slots,
  `perCredentialInputValues` carrying each slot's salt so several keys still cost one sheet,
  `userVerificationPreference` from the labels (same rules as everywhere).
- **UV** comes from the assertion's authenticator data flags; core refuses a registration whose
  read lacks it, as on every target.
- **Errors:** 1001 (cancelled) → `NotAllowedError`; 1006 → `AlreadyAdded`; 1004 (not associated
  with the domain) → a plain message that the app can't use security keys right now, logged with
  its code, since it means the AASA or entitlement broke; anything else → its domain and code.
- **The "PIN incorrect" loop** is iOS's and can't be fixed from the app. The controller is created
  fresh for every request and released when it ends, which is the nearest thing to the relaunch
  that cleared it; the help article says to close and reopen Bramble if iOS keeps refusing a PIN
  that is right. Check on a device whether a fresh controller is enough.
- `com.apple.developer.associated-domains` (one `webcredentials:` entry per rpID) joins `App.entitlements`;
  the App Store profile has to be regenerated to carry it.

### 4. Android

Kotlin, the plugin's only yubikit-facing class wrapping `WebAuthnClient`. The PIN arrives in the
request from Bramble's own field, so it is fixed when the user presses the button, never read at
the moment the key arrives.

- **Discovery** runs only while a request is in flight: NFC reader mode on the bridge activity
  (skipping Android's NDEF read, which slowed every tap), and USB through `UsbManager` with any
  vendor's HID device. Android asks once per plug-in whether Bramble may use the key. Reader mode
  stays on until the key leaves the phone: ended while the key is still there, Android hands its
  NDEF record (a yubico.com link) to the system, which offers to open it.
- **Add:** make the credential with the PIN and the exclude list, then read its secret. An NFC tap
  is one touch, and the add spends it (the YubiKey answered the read in the same tap with
  `PIN_AUTH_BLOCKED`), so over NFC the read takes a second tap (`hold-again`: "Lift your key, then
  hold it to the phone again", in the warning colour). Over USB the read needs a second touch
  (`touch-again`). The plugin keeps the new credential id, so the second tap does the read only.
- **Unlock:** one assertion with each slot's salt (PRF `evalByCredential`), one tap or touch.
- **NFC drops:** any `IOException` in the chain (Android's `TagLostException`, or its bare
  "Transceive failed") shows `hold-still` and waits for the next tap with the same request. One
  NFC command waits at most 5 s for the key's answer, so a half-slipped tap counts as a drop. Before sending the PIN again it reads the key's PIN retry counter (no PIN needed); if
  the count fell since the request began, the PIN was wrong, and the request stops with `PinWrong`
  instead of trying again.
- **PIN errors** map from yubikit: `AuthInvalidClientError` (PIN) → `PinWrong` with its
  `retries`; CTAP `PIN_AUTH_BLOCKED` → `PinAuthBlocked` ("take the key away and try again"),
  `PIN_BLOCKED` → `PinBlocked`, `PIN_NOT_SET` → `PinNotSet` (the form asks for a new PIN and
  retries with `newPin`, through `Ctap2Client.setPin`), `PIN_POLICY_VIOLATION` → `PinPolicy`,
  `CREDENTIAL_EXCLUDED` → `AlreadyAdded`.
- The PIN lives in a `CharArray` that is zeroed when the request ends, and is never logged.
- Work runs on a background thread; results go back on the plugin call.

### 5. UI

Shared with desktop wherever it already exists.

- **Settings → Security → Security keys**, named as on desktop, security keys only, beside the
  existing Face ID / fingerprint row. Add takes a name, plus the key's PIN on Android. A key with
  no PIN turns the Android form into "Choose a PIN for this key"; on iOS the sheet handles it.
- **The unlock screen** gets **Unlock with security key**. Android turns the master password field
  into **Security key PIN**, as on desktop, then shows "Hold your key to the back of the phone, or
  plug it in"; a USB key plugged in switches the field by itself. iOS opens its sheet. With
  biometric unlock on, the biometric prompt still comes first.
- `KeyStatusLine` gains the `hold`, `hold-still` and `hold-again` lines. `PinAuthBlocked` reads
  "Take your key away or unplug it, then try again." on every target.

### 6. Help and translations

[unlock-methods](../website/src/content/docs/unlock-methods.mdx): the Security key row gains iPhone
(iOS 26.4+) and Android, gated per target, with how to hold a key over NFC, the iOS PIN-loop advice,
and Android's USB prompt. New strings go through Lingui extract, translate and compile.

## Testing

- TypeScript: the mobile adapter against a mocked plugin, as `biometric.test.ts` does (the error
  mapping, the rpID, `support: "none"` installing nothing).
- Kotlin unit tests, pure JVM: the request maps, the CTAP-error-to-code mapping, what counts as a
  drop, and the retry rule (only when the PIN counter held).
- Device matrix before release, on an iPhone (iOS 26.4+) and an Android phone, NFC and USB-C each:
  add, unlock, a second key and unlock with either, remove, the same key twice, one wrong PIN,
  cancel, lock mid-request, an NFC drop mid-add, and a key with no PIN. On Android also a second
  brand of key over USB and NFC before the help article names other brands.

## Settled while building

- AGP 8.13 against platform 37 stays warning-only. The app module compiles against
  `'android-37.0'` (the platform's directory name; `compileSdk = 37` doesn't find it); libraries
  stay on 36.
- A request waits two minutes for a key, as on desktop and in browsers.
- Device runs (2026-12-08, YubiKey 5C NFC 5.7.4): iPhone 16 Plus on iOS 27.2.1 and Pixel 8 on
  Android 17, each over NFC and USB-C: add, unlock, the same key twice, cancel, and on Android an
  NFC drop. Still owed: a second key, remove, lock mid-request, a key with no PIN, a second brand.
