# Security keys (WebAuthn)

How a FIDO2 security key unlocks the vault. The crypto (HKDF KEK derivation, the
uniform slot layout) is in [cryptography.md](cryptography.md); this doc covers the
WebAuthn ceremonies and their quirks. The create()/get() PRF dance lives in
`vault/webauthn-ceremony.ts` (`createPrfCredential`, `getPrfSecret`,
`isWebauthnAvailable`), shared by `registerWebauthnKey`, `unlockWithWebauthnKey`,
and device enrollment; the slot bookkeeping stays in `useVault.tsx` +
`slot-policy.ts`.

## The unlock material is the PRF / hmac-secret

The KEK does not come from the credential itself. It comes from the
**hmac-secret** the authenticator returns: a stable 32-byte HMAC the key derives
from a per-slot salt it stores alongside the credential. The client never sees
the authenticator's underlying key, only this derived secret, which is then run
through HKDF to produce the KEK.

The secret is requested through the WebAuthn **`prf`** extension, not the raw
`hmacGetSecret` / `hmacCreateSecret` inputs. Chromium silently drops the raw
hmac extension on `get()` (it returns an empty extension result) and only honors
`prf` for assertions. Because `prf` is not in `lib.dom.d.ts`'s extension types,
the options object is cast so TypeScript accepts the field.

Per-slot salt sizing: the hmac-secret salt is 32 bytes (CTAP2 requirement),
which is why webauthn slots store a 32-byte salt versus the 16-byte Argon2 salt
on password slots.

## Registration is two ceremonies (two taps)

Most security keys lack `hmac-secret-mc` (the "evaluate during create"
capability), so registration is two WebAuthn ceremonies:

1. `navigator.credentials.create()` mints the credential. The PRF salt for this
   slot is picked up front and passed in `extensions.prf.eval.first`, so a
   capable key (CTAP 2.1 + Chromium) can return the secret in the create()
   response and spare the user a second tap.
2. If the create() response did not carry the PRF result (older keys ignore
   eval-at-create), a one-off `get()` with the **same salt** reads it. PRF is
   deterministic, so the value matches and the slot persisted from it unlocks
   identically.

The credential is registered non-discoverable (`residentKey: "discouraged"`):
the unlock handle lives in the vault file, not the key's limited
resident-credential storage. Registration requires the vault to be unlocked,
because it wraps the live in-memory VEK under the new KEK.

A cancel or timeout on either ceremony surfaces as `NotAllowedError`, which is
translated into a clear "this takes two taps, please complete both prompts"
message instead of the raw WebAuthn error.

The non-secret label for the key is stored separately, keyed by slot id.

## Platform authenticators (Touch ID / Windows Hello)

The same PRF machinery works with a **platform** authenticator, which is what
github issue #67 asks for. Measured 2026-08-31 with a throwaway probe page loaded
into both dist builds; every cell is a real ceremony, not an inference:

| Host | rpID | Authenticator | Result |
| --- | --- | --- | --- |
| macOS, Chromium | implicit (extension id) | Apple Passwords | PRF ok, one tap, **synced** |
| macOS, Firefox 154 | explicit `bramble.sh` | Apple Passwords | PRF ok, one tap, **synced** |
| Windows 11 25H2, Chromium | implicit (extension id) | Windows Hello | PRF ok, one tap, **device-bound** |
| Windows 11 25H2, Firefox | explicit `bramble.sh` | Windows Hello | PRF ok, one tap, **device-bound** |

Unlike a security key, PRF is evaluated at create, so **registration is one tap**,
not the two above. The secret is deterministic across create and get, as required.

Four things the measurement settled:

- **The extension origin is a valid rpID for a platform authenticator on Chromium.**
  That was the open architectural question. Firefox still rejects its implicit
  `moz-extension://` rpID and needs an explicit `rp.id`, see
  [firefox-port.md](firefox-port.md).
- **Only the OS provider returns PRF.** The browsers' own passkey stores do not:
  Chromium's internal authenticator (aaguid `b5397666-4885-aa6b-cebf-e52262a439a2`)
  creates a user-verified credential and then reports `prf.enabled: false` with no
  secret from either ceremony. The user picks the provider in the OS dialog, so
  registration MUST detect a missing PRF secret and say "choose iCloud Keychain /
  Windows Hello". The two-taps message above is wrong for this path.
- **Options differ from a security key.** Platform needs
  `authenticatorAttachment: "platform"`, `residentKey: "required"` (Apple Passwords
  will not answer otherwise) and `userVerification: "required"` (without it the
  secret can come back ungated, defeating the point). `residentKey: "required"` was
  deliberately rejected for security keys and stays rejected there, so these are two
  separate entry points, not a flag on one.
- **Portability differs by OS and is measurable.** The BE/BS bits in `authData` say
  whether the credential syncs: macOS gives `backedUp: true` (every Mac on the Apple
  account), Windows gives `false` (that machine only). Read the bits at registration
  rather than inferring from the OS.

Requirements: Windows needs 11 25H2 with KB5077181 (build 26200.7840+, which adds
`hmac-secret` to Hello) plus Chrome/Edge 147+ or Firefox 148+; older Windows has no
PRF in Hello at all, so registration has to fail gracefully. Linux has no platform
authenticator in any browser and is out; a security key remains its answer.

**Trap:** the passkey provider (`chrome.webAuthenticationProxy`) intercepts all
browser WebAuthn while attached and fails an extension-originated request with
`NotAllowedError: no resolvable tab origin`
(`background/webauthn-proxy-init.ts`, because such a request has no active tab).
Anything doing WebAuthn must go through `createPrfCredential` / `getPrfSecret`,
which carry the `PASSKEY_PROXY_PAUSE` / `RESUME` envelope from
`clients/extension/src/shell.ts`. Calling `navigator.credentials` directly looks
exactly like an authenticator that does not support PRF.

### One rpID for every key

The rpID is `unlock.bramble.sh` (`UNLOCK_RP_ID`, `packages/core/src/vault/reserved-rp.ts`), a name
with no pages. An rpID is shared by every page on that name and under it, so the unlock keys have one
of their own, apart from the website's (the apex, which they used until 2026-12). So:

- **Never serve a page on `unlock.bramble.sh`, or on any name under it.** Its one file is
  `/.well-known/apple-app-site-association`, which iOS needs before the app may use the rpID
  ([security-keys-mobile.md](security-keys-mobile.md)). `/.well-known/webauthn` must stay a 404: it
  would let other sites use the rpID.
- It is ours because password managers show the rpID as the site a passkey belongs to. WebAuthn
  checks no ownership (no DNS or `.well-known` lookup for a plain `rp.id`), so browsers and the
  desktop app work whether or not the name resolves.

**Keys from before keep unlocking.** They are under `OLD_UNLOCK_RP_ID` (`bramble.sh`): a credential
can't be moved to another rpID, so each has to be added again, and Settings marks them "Older key"
with **Add again** (`markOldKeys`), which removes the old slot once the new key is in. The old
passkey stays in Apple Passwords or Windows Hello until it is deleted there. No new key is made under
the old rpID, and no page is answered for either (`isReservedRpId`, here and in the desktop, iOS and
Android apps). Dropping the old one is a later decision: a key nobody added again would stop working.

Until then a vault can ask twice, so the desktop and phone apps call `stopAskingForKeys` when they end
a request themselves: the key answers a cancel as it does "nothing matched", and unlock would go on to
the second rpID.

Platform keys register under a **shared explicit rpID** on BOTH browsers, so a key registered in
Chrome unlocks in Firefox: Apple Passwords syncs the credential and Windows
Hello is an OS store both browsers reach, so a matching rpID was the only thing missing.
Measured accepted on Chromium from a `chrome-extension://` origin, with PRF, 2026-08-31. This
is supported behaviour on both engines, not a trick: Chrome M122+ and Firefox 150+ both let an
extension claim an rpID that a domain in its `host_permissions` could claim.

**Security keys move too, with the `securityKeySync` flag (on since 2026-12-29)**, so
a key added once can unlock every device of a sync group
([security-key-sync.md](security-key-sync.md)). Chromium's security keys added before then stay
under its implicit extension-id rpID and keep unlocking there; their row offers to add the key again
under the shared one. Each key's label now records its rpID (`slotRpId()`), so unlock asks under
the right one; a label from before says only the kind, which is enough to tell.
(This used to say Firefox has no PRF for external keys. That was never measured and is wrong:
Firefox 135+ has it on Linux and Windows, and Firefox 152+ on macOS 26.4+. Measured on a YubiKey
2026-12-05; see [security-keys-desktop-firefox.md](security-keys-desktop-firefox.md).)

The cost is that a vault can hold slots under two rpIDs, three in Chromium, until its older keys are
added again, and the vault file does not record which is which. Unlock therefore asks under the
rpIDs the slots' labels name (`unlockRpIdOrder`), so a vault that has only new keys or only older
ones costs one prompt and only a mixed one pays for more. A slot with no label (a restored vault) is
tried under each, and where it answered is kept (`pref.securityKeyRpIds`), so that is paid once. `minimum_chrome_version` stays at 116 so existing security-key users on older
Chrome keep working; a platform registration there fails with a version message instead.

**Firefox is never offered the implicit rpID.** It rejects its own `moz-extension://` origin as
an RP with `SecurityError: The operation is insecure` - a hard refusal, not a miss - so trying it
is not a cheap wrong guess. It has no security keys registered under an implicit rpID to lose
either, so the shared rpID and the one before it are its only candidates. The shell
declares this via `setWebauthnRpId(rpId, { implicitUsable })`.

Registration was never affected, which is why it worked while unlock did not: `createPrfCredential`
always asks with `rpIdFor(kind)`, an explicit value, and never consults the candidate order.

The order depends on the labels pref, which is read from storage at unlock rather than from
mounted state. The state loads asynchronously, so a window that unlocks the instant it opens -
exactly what the Firefox pop-out handoff does - would otherwise see an empty map, conclude there
is no platform key, and try the wrong rpID first.

### When no rpID matches, unlock says so

After each rpID has been tried, a slot may still not match: a security key registered in
Chrome cannot be used from Firefox at all. Nothing in the vault file records which slot belongs
to which rpID, and local labels do not help - they live in per-browser extension storage, so a
foreign slot is simply absent rather than marked. A filter would never fire.

WebAuthn also refuses to distinguish "user dismissed the prompt" from "nothing matched" -
both are a bare `NotAllowedError`, deliberately, so a site cannot probe which credentials
you hold. So unlock cannot detect this case, only describe it: `getPrfSecret`'s `forUnlock`
option turns that error into a message naming both possibilities. Registration's fallback
`get()` deliberately does not use it, because there the credential was just created and a
refusal means something else.

### Firefox cannot run a ceremony in the toolbar popup

Firefox destroys its panel popup on focus loss, and the OS passkey dialog takes focus, so the
document is torn down before the dialog even renders. The symptom is total silence: no prompt,
no error, nothing in the console, because the console dies with the document. Register and
unlock are both affected, so the normal path (open the popup, unlock) is the broken one.

There is no in-popup fix. Firefox has no API to keep a panel open, the background event page has
no focus, and a content script would run under the page's origin and so present the wrong rpID.
The ceremony has to happen in a window.

So on Firefox the button hands the ceremony to the **detached window** rather than running it:
`useWebauthnHandoff` (gated on `webauthnNeedsWindow` in `flags.ts`) sends the intent through the
existing pop-out handoff, and the detached window resumes it on mount. Background-initiated unlocks
(`openUnlockView` in `background/popout.ts`, used by the `fill-login` shortcut, "Unlock & save", and
the passkey provider) skip the toolbar popup on Firefox and Linux Chromium and open the tracked
unlock-only detached window directly, so **Unlock on open** can prompt immediately and the window
closes itself and refocuses the browser once the vault unlocks. Chromium's popup survives the dialog
on macOS - measured on a device - and deliberately keeps running in place there, since sending those
users to a second window would be a regression.

On Linux it does not. Chrome on NixOS (Wayland) closed the popup after a YubiKey's PIN and touch
prompts, so the key never registered and nothing said why, while the detached window completed the
same registration (#281). A probe of the real toolbar popup under X11 and nested Wayland kept it
open with a ceremony pending, so the failure needs a real key and a real desktop to show. Linux
has no platform authenticator for
Chromium, so only security keys are affected, and Chromium on Linux now hands off too. The target
can't tell Linux from macOS, so `useWebauthnHandoff` reads the user agent for it.

The resume waits for the screen to be ready rather than firing on mount. `finishWebauthnUnlock`
records the active vault before unwrapping, and the vault registry loads asynchronously, so a
resume on a bare mount sets the active vault to `null` and the unwrap is refused with
`vault locked` (`background/session.ts`). The symptom is a working Touch ID prompt followed by a
failed unlock that succeeds on a second press, because by then the registry has loaded.

The resume also uses up the unlock screen's one automatic prompt. With "Unlock on open" on, the
detached window would otherwise start a second request of its own: Firefox aborts the first
(`The operation was aborted.`), macOS refuses the second, and no prompt shows until the button is
pressed again (#443).

The handoff also carries which vault was selected. A locked selection lives only in React state
(`useVaultRegistry`); `shell.setActiveVault` records it only once a vault UNLOCKS. So a new window
starts with no active vault, and with more than one vault `router.tsx` sends it to the picker
instead of the unlock screen it was opened for. `PopOutHandoff.vaultId` seeds the registry so the
window boots where the user was. Single-vault installs never saw this, because the registry
auto-selects a lone vault.

### Search cannot run a ceremony in a pop-out window

Search, a WebKit browser that runs Chrome extensions, shows a pop-out window as one of its own tabs,
and in its tabs it handles WebAuthn itself: a script replaces `navigator.credentials` and hands each
request to AuthenticationServices, refusing any page that isn't a website with
`NotAllowedError: Passkeys need a secure page.` The toolbar popup is WebKit's own view and keeps
WebKit's WebAuthn, so the same tap works there (#364, Search 1.0.28; its source still does this in
1.0.29).

So on WebKit, an unlock asked for by the page (the in-field mark, the locked row) opens the toolbar
popup instead of a pop-out (`unlocksInToolbarPopup` in `background/popout.ts`), and falls back to
the pop-out where `action.openPopup` is missing. Search tells the add-on it runs in Chrome (vendor,
`userAgentData` and user agent), so `runsOnWebKit` reads the engine off the user agent, which keeps
WebKit's `AppleWebKit/605` where Chromium's says `537.36`. A ceremony started in a pop-out anyway,
one the user opened or Settings there, reports the refusal in its own words rather than the
per-browser message (`ceremony` in `webauthn-ceremony.ts`). It matches Search's message rather than
detecting Search, so it stops firing once Search lets extension pages through.

### Testing it without hardware

`e2e/extension/tap-to-unlock.spec.ts` drives the real Settings and unlock UI against a **CDP
virtual authenticator** (`addVirtualAuthenticator` in `e2e/extension/helpers.ts`), so the whole
feature runs headless in CI. `transport: "internal"` emulates Touch ID / Windows Hello and
`"usb"` a security key.

`hasPrf` is the useful knob: turning it off reproduces the failure a real user hits by choosing
their browser's own passkey store over iCloud Keychain, which is otherwise awkward to trigger on
purpose. The fallback test removes the platform authenticator after registering, so the ordering's
first guess must miss and the retry is what completes the unlock; without that removal the
platform rpID answers immediately and the retry never runs.

**What this cannot cover:** cross-browser unlock, the entire point of the shared rpID. It needs
one credential shared by a real OS provider across two browsers, and Playwright's Firefox has no
virtual authenticator. That stays a manual check, as does the old-browser `SecurityError` path.

**What this cannot cover: popup lifetime.** `e2e/extension/helpers.ts` opens the popup with
`page.goto(popupUrl(...))`, which loads `popup.html` as a TAB with unlimited lifetime, and
Playwright cannot click a toolbar icon to get a real panel popup. That blind spot let a fully
broken Firefox feature through a green 125-test suite; it was found by hand on the second manual
test. Anything touching popup lifetime, or a real OS dialog, needs a device.

### How it is surfaced

One row under Settings → Security → **Additional unlock methods** (`TapToUnlockSection`) holds platform
authenticators and security keys together, because they are one mechanism: same slot,
same list, same revoke path. Add asks which one, and that is forced rather than a UX
preference, since the two need incompatible `residentKey` values and the ceremony is
chosen before the OS dialog opens.

Gating is three capabilities (`flags.ts`), deliberately:

- `platformKeys` (chromium + firefox) decides whether Add offers **This device**.
- `securityKeys` (chromium + firefox + desktop) decides whether it offers **Security key**.
  The section and the unlock-screen button show wherever either is on (`useWebauthnUnlock`).
  On desktop, with security keys only, the section is called **Security keys** and the PIN is
  typed into Bramble itself; see [security-keys-desktop-firefox.md](security-keys-desktop-firefox.md).
- `keyOnlyUnlock` (chromium + firefox) decides whether the master password can be turned off.

Rows report where a key works, from the `synced` flag the ceremony measured, not from the
OS: "all your devices" for an Apple Passwords credential, "this device only" for Windows
Hello. Labels live in the `pref.securityKeyLabels` local pref and never travel with the
vault file, so a slot registered on another device reads as an unnamed security key;
`describeWebauthnKeys` in `slot-policy.ts` holds those fallbacks and their tests.

## Enrolling a device (master password only)

Joining a sync group is master-password only. A key-based join existed in the engine and was
briefly offered in the UI; both are gone. It skipped a joiner-side password check that turned out
not to gate anything (see [p2p-sync.md](p2p-sync.md)), and the only case that needed it was a
password-less vault.

So pairing requires a master password, on both sides. A vault with no password slot cannot add a
device: "Add a device" asks the user to turn one on first, and core's `inviteDevice` refuses with
`MasterPasswordRequiredError`. For the same reason a vault in a sync group cannot turn its master
password off: the toggle is disabled until this device disconnects from sync, and
`disableMasterPassword` refuses too. See [p2p-sync-revocation-hardening.md](p2p-sync-revocation-hardening.md).

## Unlock with several keys: one prompt

Every slot has its own PRF salt, and the PRF output depends on the salt. Unlock
offers all credentials in `allowCredentials` and hands each its own salt through
the PRF extension's `evalByCredential` (keyed by base64url credential id), so
whichever key the user taps answers with the right secret on the first prompt.
The tapped slot is identified by matching the response `rawId` against the
stored `credentialId` (`matchSlotByCredentialId`).

**Apple's code picks the wrong salt.** On iOS (#387) and in Firefox on a Mac, a security key gets the
`evalByCredential` entry of the first credential in the list, whichever one it holds
(`continueGetAssertionAfterCheckAllowCredentials` in WebKit's `CtapAuthenticator.cpp`). Its secret
then doesn't open the vault, and unlock asks that key once more, alone. Measured 2026-12-29 on macOS
27.3.1 and Firefox 162 with a Touch ID key and a YubiKey: two prompts at every unlock. So:

- A new key is added with the salt the vault's other keys use (`registerWebauthnKey`), one under
  today's rpID first. The salt isn't secret, and each credential still gives its own secret for it.
- Keys are named in the order they are likely to answer (`askOrder`): those added under the rpID
  being asked for, then those nothing describes, a security key before this machine's own.

Two security keys with different salts (added on two devices before they synced, or before this) can
still cost the second prompt until one is added again.

**Transports.** `allowKey` tells the browser that a security key is one (`usb`, `nfc`, `ble`), so it
doesn't offer a QR code for it. Firefox on a Mac asks macOS for passkeys and security keys at once
whatever is given, so its sheet can still list both.

This used to pass only slot[0]'s salt and re-prompt, narrowed to the tapped key,
whenever another key answered. A mixed vault can still cost two prompts, but only
for the rpID split above: one `get()` names a single rpID, so a security key
tapped while the platform rpID is being tried misses and the other rpID follows.

## Revocation

`removeWebauthnSlot` drops the slot by id and refuses if it would leave the vault
with no primary unlock method (invariant B, see
[auth-and-unlock.md](auth-and-unlock.md)). The stored label is dropped alongside
the slot.
