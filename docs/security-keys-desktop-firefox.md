# Security keys in Firefox and the desktop app

Design for unlocking with a FIDO2 security key (a YubiKey, say) in the Firefox extension and in
the desktop app on macOS, Windows and Linux. Today only Chromium browsers can. How the key unlocks
a vault (the PRF secret, the slot, the two taps) is in [security-keys.md](security-keys.md); this
doc covers what changes to reach the other two places, and why.

Status (2026-12-06): built for Firefox and for the desktop app on macOS, Linux and Windows.
Checked on a device with a YubiKey 5C NFC: Firefox 161 and the desktop app on macOS 26.6.2 (adding
a key with one PIN and two touches, unlock with the PIN typed in place, a plugged-in key switching
the field). Linux: the arm64 .deb and .rpm install and start on Debian 13, Ubuntu 24.04, Fedora 43
and openSUSE Tumbleweed, with libudev resolved; not yet run with a key. Windows: built and
cross-compiled, not yet run. Not yet checked: Windows on a device, the Chrome device check that
gates the no-PIN repair (section 4), Firefox with a key that has no PIN (its error now says a key
needs one), and a rerun on macOS of cancel, timeout, unplug and a wrong PIN after the review fixes.

## Why

Security-key unlock is the only way to unlock without typing the master password that works with
hardware you carry, rather than hardware built into one computer. It is Chromium-only today for two
different reasons, one of them wrong:

- **Firefox** was gated off because "Firefox has no PRF for external keys" (`flags.ts`,
  [firefox-port.md](firefox-port.md), [security-keys.md](security-keys.md)). That line came from
  research on 2026-07-03 and was never measured. Mozilla shipped PRF for security keys on Linux and
  Windows in Firefox 135, and on macOS 26.4+ in Firefox 152. The spike below confirms it on a device.
- **The desktop app** has no WebAuthn in its webview, so nothing can read a key's secret. The slot
  commands are already wired (`crypto_wrap_vek_webauthn`, `crypto_unwrap_vek_webauthn`); only the
  part that talks to the key is missing.

Linux is the sharpest case: it has no Touch ID or Windows Hello, so a Firefox or desktop user there
has no tap-to-unlock at all.

## Goals, non-goals, anti-goals

Goals:

- Add, use and remove a security key in Firefox 150+ and in the desktop app on macOS, Windows and
  Linux, with the same slot format and the same one-prompt unlock across several keys. Firefox
  also gets the "Unlock with a key only" mode the Chromium extension has.
- Clear messages where the OS or browser is too old, instead of a button that always fails.
- A key keeps unlocking whatever its owner later does to its PIN (see "Keys use their PIN").

Non-goals:

- **Keys roaming between devices.** Slots never traveled between devices
  ([p2p-sync.md](p2p-sync.md), "Slots: NOT merged"), so each browser and each desktop app added its
  own key. With the `securityKeySync` flag on (it is, since 2026-12-29) a key travels:
  [security-key-sync.md](security-key-sync.md).
- **Touch ID or Windows Hello as a slot on desktop.** The desktop app keeps its own OS-gated unlock
  ([desktop-biometric-unlock.md](desktop-biometric-unlock.md)). Its list offers security keys
  only.
- **NFC and Bluetooth keys on desktop.** USB only for now.
- **One-tap registration.** It needs `hmac-secret-mc` (YubiKey firmware 5.8+). The code already
  takes a secret at create when one comes back.
- Mobile. Its webviews have no PRF; the apps get keys natively, see
  [security-keys-mobile.md](security-keys-mobile.md).
- **"Unlock with a key only" on desktop.** On a Mac, the AutoFill extension unlocks a vault on its
  own with the password slot or Touch ID (`mirrorForProvider`, `CredentialProviderViewController`),
  and passkeys need that unlock even while the app is open
  ([macos-credential-provider.md](macos-credential-provider.md)). A desktop vault with no master
  password and no Touch ID could then not use its passkeys on that Mac. On desktop a key is an
  extra way in beside the master password. Key-only can come later with a route where the
  extension asks the app to unlock.

Anti-goals:

- Changing Chrome's implicit extension-id rpID. Every existing Chrome key is registered under it.
  (2026-12: new Chrome keys use the shared rpID instead, and the older ones keep unlocking under
  the implicit one; see [security-key-sync.md](security-key-sync.md).)
- A key that works today and silently stops working later.
- The secret going anywhere but the local crypto that unwraps the vault key.

## Spike results (2026-12-05)

Measured on macOS 26.6.2 with a YubiKey 5C NFC (firmware 5.7.4, FIDO PIN set, "always require
UV" off). The throwaway probes lived in `/tmp` and are gone.

| Test | Result |
| --- | --- |
| Firefox 161, extension page, explicit `rp.id: "bramble.sh"`, the exact options of `createPrfCredential` for `securityKey` | Created (`cross-platform`, `usb`), PIN asked, `prf.enabled: true` with no secret at create, so a second tap. Two later reads returned the same 32 bytes. |
| Desktop: a Rust program on `authenticator` 0.5 (`crypto_rust`), reading the credential Firefox made | Same 32 bytes as Firefox. |
| The same read sending raw `hmac-secret` with `SHA-256("WebAuthn PRF" \|\| 0x00 \|\| input)` computed by hand | Same 32 bytes, so the PRF-to-hmac-secret mapping is pinned. |
| Desktop: register natively, then read | Works; two taps, PIN asked, UV flag set. |
| Desktop path (authenticator-rs), a read with user verification discouraged (no PIN), on both credentials | Inconclusive: both tries timed out waiting for a touch. Nothing in this design depends on it any more (section 4). |

Not measured: Windows and Linux, in either Firefox or desktop. The Windows test VM lives on an
external drive that was not attached. The evidence for them is Mozilla's bugs (1935277 Linux,
1935278 Windows, both Firefox 135; 2036607 macOS 26.4+, Firefox 152), Microsoft's `webauthn.h`
(PRF from API version 4), and authenticator-rs being what Firefox itself runs on Linux.

Two harness facts for whoever repeats this: a Firefox started from a background process has no OS
focus, and WebAuthn then fails at once with `NotAllowedError: CredentialsContainer request is not
allowed` (raise the window first). And the FIDO HID device was reachable from an unsigned binary
started from a terminal, with no macOS permission prompt.

The same refusal meets a request made right after another one: on macOS, Firefox's window gets its
focus back about 0.3 s after the system's prompt has answered (measured 2026-12-29). `ceremony()` in
`webauthn-ceremony.ts` waits for it, or adding a key fails after its first tap.

## Approaches

### Firefox

One sensible way: turn `securityKeys` on and register security keys under the shared `bramble.sh`
rpID, the one Firefox platform keys already use. Firefox refuses its own `moz-extension://` origin
as an rpID, so there is nothing else to use. Everything else is in place: the detached-window
handoff (`useWebauthnHandoff`), the Firefox 150 gate (`webauthnUnlockPossible`), unlock trying the
shared rpID.

### Desktop

| | Approach | Trade-offs |
| --- | --- | --- |
| A | **authenticator-rs** (Mozilla's `authenticator` crate, `crypto_rust`) on macOS and Linux; **Windows' WebAuthn API** (`webauthn.dll`) on Windows | Firefox's own production stack on Linux. Full PRF, PIN and status API, measured in the spike. Pure-Rust crypto on the same RustCrypto crates core-rust already uses. Costs: MPL-2.0 (compatible with GPL-3.0), `serde_cbor` 0.11 (RustSec "unmaintained" advisory, no vulnerability), older `bitflags`/`base64`/`rand` duplicates, `libudev` on Linux. |
| B | Our own minimal CTAP2 client on `ciborium`, `p256`, `aes`/`cbc`, `hmac`/`hkdf` (all in the tree) plus a HID transport | No new advisories, small surface. But we would own HID enumeration on two OSes, CTAPHID framing, keepalives, both PIN protocols and the hmac-secret encryption: security-sensitive protocol code with no second user. |
| C | `ctap-hid-fido2` | Smaller community; pulls `hidapi` (C, vendored), `ring` or `aws-lc-rs`, and `x509-parser`. No advantage over A. |
| D | macOS AuthenticationServices for security keys | Gives Apple's own PIN and touch sheet, like Windows. But PRF for security keys needs macOS 26.4+, and a non-browser app likely needs `webcredentials:bramble.sh` associated domains. It would leave most Macs out. |

Windows is not a choice: since Windows 10 1903, apps other than administrators cannot open a FIDO
HID device, so every Windows app (Chrome and Firefox included) goes through `webauthn.dll`. The
`windows` crate stops at API version 7 and stays there: 0.100 and later are rebuilt from the old
metadata on purpose (windows-rs #5505), and newer APIs are reached through `windows-bindgen`. So the
structures come from `src/security_key/webauthn_bindings.rs`, generated by `windows-bindgen`
0.104.0 from metadata that reaches API 9. The test `webauthn_bindings_are_current` regenerates the
file and fails if the committed copy differs.

**Picked: A.** It is the measured path, its protocol code already protects Firefox users, and its
costs are dependency hygiene rather than risk. B stays the fallback if `serde_cbor` becomes a real
advisory or the crate stalls; the seam below keeps that swap local to one Rust module.

## Design

### 1. Capabilities

Today `webauthnUnlock` gates the Tap to unlock section and `securityKeys` decides whether Add offers
**Security key**. The desktop needs the section with security keys but without **This device**, so
the two kinds become two flags and the section's gate is derived:

| Flag | chromium | firefox | desktop | android | ios |
| --- | --- | --- | --- | --- | --- |
| `platformKeys` (Touch ID / Windows Hello as a slot) | yes | yes | no | no | no |
| `securityKeys` | yes | **yes** | **yes** | no | no |
| `keyOnlyUnlock` (Require master password can be turned off) | yes | yes | **no** | no | no |

`webauthnUnlock` stays as a name for "either one", computed rather than declared, so
`useWebauthnUnlock`, the unlock screen and `PasskeyVerifyRoute` keep their single question. The
runtime check (`webauthnUnlockPossible`) still decides on the day: Firefox before 150, Windows with
`webauthn.dll` older than API version 4, or a desktop build without the native module report false
and the UI hides.

### 2. rpIDs

The shared rpID is `unlock.bramble.sh` since 2026-12-29; keys added under `bramble.sh` before still
unlock ([security-keys.md](security-keys.md), "One rpID for every key").

| Where | Security keys | Platform keys |
| --- | --- | --- |
| Chromium | implicit extension id (unchanged, forever) | `bramble.sh` |
| Firefox | `bramble.sh` (new) | `bramble.sh` |
| Desktop | `bramble.sh` (new) | none |

`rpIdFor("securityKey")` returns the implicit rpID where it is usable and the shared one otherwise,
so Firefox needs no special case. The desktop installs `bramble.sh` the way the extension shell does
(`setWebauthnRpId`). Firefox and desktop unlock then have exactly one candidate rpID, one prompt.

A slot restored from a Chrome backup into Firefox or the desktop app will not match (it lives under
Chrome's extension id). The existing `UNLOCK_FAILED` message already covers that.

### 3. One ceremony seam, two backends

`createPrfCredential` and `getPrfSecret` call `navigator.credentials` directly. They gain a
pluggable backend, installed by the platform the same way the interception pauser and the rpID are:

```ts
interface WebauthnBackend {
	create(o: { rpId?: string; userName: string; salt: Uint8Array; kind: WebauthnKeyKind }): Promise<{
		rawId: Uint8Array; prfEnabled?: boolean; prfFirst?: Uint8Array; uv: boolean; synced: boolean;
	}>;
	get(o: { rpId?: string; allow: PrfAllow[]; salt: Uint8Array; userVerification: UserVerificationRequirement }): Promise<{
		rawId: Uint8Array; prfFirst?: Uint8Array; uv: boolean;
	}>;
}
```

The default backend wraps `navigator.credentials` exactly as today. The desktop installs one that
calls Tauri commands. Everything above the seam stays shared: the eval-at-create fallback to a
second tap, `getPrfSecretAcrossRpIds`, the error wording, slot matching by `rawId`. Backends report
cancel and timeout as a `DOMException` named `NotAllowedError`, so the existing error mapping
applies unchanged.

The secret comes back to JavaScript and goes straight to `crypto_unwrap_vek_webauthn`, as it does
in the extension, where WebAuthn hands it to JavaScript by design. Keeping it inside Rust would need
a separate unlock path for one target. The Rust side zeroizes its copies.

### 4. Keys use their PIN (all targets)

A key computes two different secrets for the same credential: one when its PIN (user
verification) was used, one when it was not (CTAP 2.1 hmac-secret: `CredRandomWithUV` vs
`CredRandomWithoutUV`). Bramble asks with `userVerification: "preferred"`, which uses the PIN only
if the key has one. So a key added while it had no PIN returns the other secret once its owner
sets a PIN, and that slot stops unlocking. With **Require master password to unlock** off, the
emergency code is then the only way in.

**New keys require their PIN, on every target, Chromium included.** Registration asks with
`userVerification: "required"`, and the read that produces the secret must come back with the UV
flag set or registration fails. Every new slot then holds the with-PIN secret, which no later PIN
change alters: changing a PIN keeps the key's credentials, and only a reset removes them, the
credential included. This is the path the spike measured, in Firefox and natively. A key with no
PIN gets one while it is added:

- Chrome and Windows walk the user through creating one themselves.
- The desktop prompt on macOS and Linux has a "Create a PIN for this key" step (authenticator-rs
  can set one; see its `set_pin` example).
- Firefox with a key that has no PIN is checked on a device. If it cannot create one, the error
  says to set a PIN first, for example in Bramble Desktop.

For Chromium users this changes one thing: adding a key that has no PIN now asks them to create
one. It also makes a key-only vault mean "the key and its PIN", not "whoever holds the key".

Registration stores `uv: true` in the key's label (`StoredKeyLabel.uv`). Unlock then asks
`"required"` when every candidate slot says `uv: true`, `"discouraged"` when every one says
`uv: false`, and `"preferred"` otherwise. Verify-only taps (`verifyWithWebauthnKey`: re-auth on a
password-less vault, the passkey provider's confirm-it's-you) need no secret and stay on
`"preferred"`, so a touch alone never counts as verification there. The labels live per browser
or per app, as the slots do, so they always describe the slots beside them.

**Keys added before this exist only in Chromium** (Firefox and desktop have none), so the rest
is Chromium's:

- **Backfill:** a successful unlock writes the UV flag it saw onto a label that has none, so an
  older key is pinned on its next unlock, before its owner can change anything.
- **Repair, only if a device check passes:** if the unwrap fails its verifier check on a read that
  used the PIN and the slot's label has no `uv`, ask once more with `"discouraged"` (one more
  touch) before reporting failure, and pin `uv: false` when that works. This depends on a PIN-set
  key answering a no-PIN read in Chrome, which the spike could not confirm. If the check fails,
  the repair is dropped and backfill ships alone.
- A slot pinned `uv: false` says so in its row: "PIN not used. Add this key again to use its PIN."
- A key that had "always require UV" switched on after it was added without a PIN can no longer
  give the no-PIN secret at all. The master password or emergency code still gets in, and adding
  the key again fixes it. It is a manual setting and rare; the unlock error names it.

### 5. Desktop native module

`src-tauri/src/security_key/` (shared commands in `mod.rs`, macOS and Linux in `hid.rs`, Windows in
`windows.rs`). The PIN travels with the request, typed into Bramble's own field, so nothing waits
on a prompt mid-ceremony:

- `security_key_support` → `"inline"` (macOS, Linux: Bramble asks for the PIN), `"system"`
  (Windows with `webauthn.dll` API 4 to 7: Windows asks, and adding a key takes two of its
  dialogs), `"system-once"` (API 8+: one dialog, which reads the secret too), or `"none"`, which
  hides the feature. The add form says which to expect.
- `security_key_present` → whether a FIDO key is plugged in (IOKit on macOS, the hidraw report
  descriptors on Linux), polled by the unlock screen.
- `security_key_create { rpId, userName, userIdB64, saltB64, pin?, newPin?, excludeB64? }`
  registers with the PIN and then, if the key gave no secret at create (most lack
  `hmac-secret-mc`), reads it straight away with the same PIN and user presence off. A key that
  refuses that read gets one more touch, never a second PIN: a YubiKey 5.7 does (`UpRequired`), so
  adding one takes one PIN and two touches, and the screen asks for the second as such
  (`touch-again`). `newPin` first gives a key that has none its PIN. `excludeB64` carries the
  vault's own credential ids, so a key that already unlocks it refuses (`AlreadyAdded`) instead of
  being added twice; the browsers get the same list as `excludeCredentials`.
- `security_key_get { rpId, allow: [{ credentialIdB64, saltB64 }], saltB64, userVerification, pin? }`.
  Create takes only the unlock keys' own `rpId`, get that one and the one before it, and both refuse
  any other.
- `security_key_cancel`, for a lock or a window that closes mid-ceremony.
- Event `security-key-status`: `insert` (no key answered yet), `touch`, `touch-again` (the second
  touch while adding), `choose` (several keys: touch the one to use), `done`.
- PIN trouble comes back as the command's error, for the screen to show inline: `PinWrong` (with
  `attemptsLeft`), `PinAuthBlocked` (unplug and plug back in), `PinBlocked` (reset the key),
  `PinNotSet` (ask for a new PIN and retry with `newPin`), `PinRequired`, and on Linux `NoAccess`.
- `pin` may be left out. A key with a fingerprint reader takes the finger in place of its PIN. On a
  CTAP 2.1 key authenticator-rs asks for the finger even when a PIN came along, and tries the PIN
  only once the key has refused too many fingers. A key that does need its PIN answers
  `PinRequired`. The library sends no update while it waits for a finger, so a plugged-in key that
  says nothing for a second shows as `touch`.

macOS and Linux run authenticator-rs on a background thread with USB HID transports only. PRF
inputs go in as PRF values (`AuthenticationExtensionsPRFInputs`), and `evalByCredential` carries
each slot's own salt, so several keys still cost one prompt. Windows calls
`WebAuthNAuthenticatorMakeCredential` and `WebAuthNAuthenticatorGetAssertion` with the main
window's HWND, the `hmac-secret` extension, and `pHmacSecretSaltValues` (per-credential salts in
`pCredWithHmacSecretSaltList`); Windows draws its own PIN and touch prompts. It loads `webauthn.dll`
at run time, so a Windows without it still starts the app, and picks each structure's version
from the API version (make-credential options 8 from API 8, 6 from API 6, else 5; get-assertion
options 8 from API 8, else 6). The `hmac-secret` extension goes in on every version: `bEnablePrf`
alone sends the key no hmac-secret, so the key makes a credential with no secret and adding fails
after one prompt (#361). Firefox and python-fido2 set both. Registration reads PRF as on when
either `bPrfEnabled` or the key's `hmac-secret` answer says so.

From API 8 the salt also goes in at create (`pPRFGlobalEval`), as Firefox does, and the secret
comes back in the registration's `pHmacSecret`, from the one dialog. Unlock reads with the PIN as
well, so the two must be the same secret: adding a key and then unlocking with it is the check.
API 8 also takes WebAuthn's hints, and both the add and the read send `security-key`, so Windows
opens on the key rather than asking which kind of passkey to use. Before API 8 Windows cannot read
the secret while it adds a key, so core reads it in a second whole prompt, PIN and all, as in a
browser. A passkey Windows saves to a phone or to Windows Hello is refused: the desktop takes
security keys only. The module refuses to start
a second ceremony while one runs.

The PIN is never logged or stored. Bramble's own copies are wiped once the request ends;
authenticator-rs keeps its own copy until it drops it, which Bramble cannot reach, and its Debug
logging (which prints PIN-token bytes) is capped at Info. A cancel ends the request quietly,
whatever the library reports on the way out, and closing or hiding the window cancels it too.

### 6. Desktop UI

No popup: everything happens in the screen the user is already on (user, 2026-12-05).

- **Settings → Security → Security keys.** The desktop's own Touch ID / Windows Hello row sits
  right below it, so it offers security keys only. **Add** takes a name and the key's PIN in place, then a
  touch, and a second one on a key that wants it ("Touch your security key again"). A key with no
  PIN yet turns the form into "Choose a PIN for this key" (new PIN and confirm). A key already in
  the vault is refused with "This key is already added."
- **The unlock screen.** **Unlock with security key** turns the master password field into a
  **Security key PIN** field, and **Use master password** turns it back. When a key is plugged in
  the screen opens in PIN mode, and it switches there by itself when a key is plugged in while the
  password field is still empty. After the PIN, "Touch your security key" shows under the field;
  a wrong PIN shows there too, with the tries left, and the field clears for another go. The PIN
  can be left empty for a key with a fingerprint reader, here and in the add form
  (`SecurityKeyPinAdapter.pinOptional`); any other key then asks for its PIN. On Windows the button
  opens Windows' own dialog instead.
- **Require master password to unlock** stays on and cannot be turned off on desktop (a
  `keyOnlyUnlock` capability, true for chromium and firefox only), for the AutoFill reason under
  Non-goals. Invariant B in [auth-and-unlock.md](auth-and-unlock.md) is unchanged.

### 7. Firefox specifics

- `securityKeys.firefox: true`; the rpID comes from section 2.
- Firefox on macOS older than 26.4 completes the create and reports `prf.enabled: false`. The
  existing early bail catches it; its message becomes specific there: "Firefox on a Mac needs
  macOS 26.4 or later to unlock with a security key." The generic one ("Try a YubiKey 5+ or Windows
  Hello") stays for real keys without PRF.
- The registration and unlock ceremonies already move to the detached window on Firefox.

### 8. Linux

authenticator-rs enumerates keys through `libudev` and opens `/dev/hidraw*`. systemd 244+ tags
FIDO keys as security devices (`60-fido-id.rules`), and `70-uaccess.rules` hands those to the
logged-in user, which covers current distributions. The packages declare the library (`libudev1`
for the .deb, `systemd-libs` for the .rpm, `udev` in the Nix derivation). The AppImage excludelist
does not name libudev, so the AppImage will carry its own copy; its ABI is stable, but check it
still finds keys on a distribution newer than the build host. When a key is present but cannot be
opened, the prompt says so and links to a help article on the udev rules.

### 9. Help and translations

[unlock-methods](../website/src/content/docs/unlock-methods.mdx): the table's Security key row
becomes "Chromium browsers, Firefox" and "Mac, Windows, Linux" for the desktop app, behind release
gates per target, and the Security key section loses "Firefox can't unlock with a security key".
New UI strings go through Lingui extract, translate and compile.

## Testing

- Core unit tests: the seam (default backend unchanged), `rpIdFor`, the derived flag, registration
  refusing a read without UV, choosing `userVerification` from labels, verify-only taps staying on
  `"preferred"`, backfill, and the one-shot repair retry.
- Rust unit tests: building the PRF inputs and the Windows salt list, and the PRF-to-hmac-secret
  mapping as a known-answer test.
- Chromium e2e (`tap-to-unlock.spec.ts`, CDP virtual authenticator): `hasUserVerification` and
  `isUserVerified` toggles cover recording, backfill and repair end to end.
- Firefox: a script on `e2e/firefox/driver.mjs`, headed, with a real key (Playwright's Firefox has
  no virtual authenticator).
- Device matrix before release: Firefox and desktop on macOS (spiked), Windows (the ARM VM with the
  key passed through, `usb.autoConnect`), and Linux (real hardware). Each: add a key, unlock, add a
  second key and unlock with either, remove one, key-only mode (browsers), wrong PIN, cancel,
  unplugged key, and adding a key that has no PIN.
- Chrome device check that gates the repair: add a key with no PIN on the current release, set a
  PIN on it, then unlock with the new build.

## Left to the builder

- Exact copy for the inline states, short like the rest of the app's.
- How long a ceremony waits for a key before giving up (browsers use about two minutes).
