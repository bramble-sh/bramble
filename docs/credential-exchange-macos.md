# Credential exchange on macOS

Design, not built. Settings > Backups > **Send to another app** in the desktop app on macOS 26 and
later, and the same transfer inbound, using the OS feature iOS already has
([credential-exchange.md](credential-exchange.md)).

## Why

A KeePass export carries passkeys in KeePassXC's attributes, which only KeePass apps read. Another
manager that opens the file gets everything except working passkeys. There is no file format every
manager reads passkeys from, so the way out for them is a transfer the OS runs between two apps. On
the phone that exists for iOS. On the desktop nothing does.

Goals:

- Send logins, codes and passkeys from the Mac app to another app, with nothing written to disk.
- Receive the same from another app, Apple Passwords first.

Not goals: Windows and Linux (below), a CXF file, a plain-text export, choosing single entries.

## Where the OS offers it

Checked 2026-12-26. Recheck before building.

| OS | System transfer | Source |
|---|---|---|
| macOS 26+ | Yes, `ASCredentialExportManager` and `ASCredentialImportManager` | The SDK's own interface |
| Windows 11 | None found. It lets a passkey manager plug in for sign-in, not for moving passkeys | Secondary sources only; no Microsoft page either way |
| Linux | None found. The credential portal work covers signing in | One search |

If Windows or Linux gains one, only the adapter below is new: the payload is already built and read
by shared code.

**Who is on the other end.** On macOS 27.3.1, Apple Passwords declares the exchange activity, so it
can receive. A public report from September 2026 found no other Mac app that does. Until others
follow, this moves passkeys between Bramble and Apple Passwords, and to a third app only by way of
an iPhone. That is the main reason not to rush it.

## What exists already

- `packages/core/src/exchange/` builds and parses the payload, and is not tied to a platform.
- The Settings row, the password prompt, the import card and the vault picker for an inbound
  transfer are shared. They appear when the platform has an `exchange` adapter.
- The Mac app ships a signed credential provider extension, which the API requires.

So the work is an adapter, the native half, and a few strings that say "iOS".

## Two constraints

**1. Sending can't ship without receiving.** Apple requires `SupportsCredentialExchange` on the
extension of an app that takes part in either direction. That key also lists Bramble as a
destination in every other app's picker. Sending alone would offer people a destination that opens
Bramble and does nothing.

**2. The API is Swift only.** `ASCredentialExportManager` has no Objective-C interface, and the
desktop shell reaches Apple's frameworks from Rust through Objective-C messages. It needs a piece of
Swift inside the app's own process, because the sheet is anchored to the app's window.

## Approaches for the Swift half

| Approach | For | Against |
|---|---|---|
| **A small dylib, loaded on first use (chosen)** | Built by `swiftc` beside the extension, as today. A library that fails to load leaves the row unavailable and the app running | One more file to sign, and to compare in the reproducible build |
| A static library linked into the shell | Nothing extra in the bundle | `cargo build` and every test run on a Mac would need the Swift step, and a link problem stops the app from starting |
| A helper app | Isolated | Can't anchor the sheet to Bramble's window, and the exchange would name the helper instead of Bramble |

Tried 2026-12-26: a universal dylib with a macOS 13 deployment target compiles, weak-links the
macOS 26 classes, and loads from C on 27.3.1. No transfer was attempted.

## Design

### Bundle

- `macos/BrambleAutoFill/Info.plist`: `SupportsCredentialExchange` = true and
  `SupportedCredentialExchangeVersions` = `["1.0"]`, inside
  `ASCredentialProviderExtensionCapabilities`. No new entitlement or provisioning profile.
- `src-tauri/Info.plist`: `NSUserActivityTypes` = `["ASCredentialExchangeActivity"]`.
- `Contents/Frameworks/libBrambleExchange.dylib`, compiled by `scripts/build-appex.mjs`, signed by
  `scripts/build-macos.ts` with the app's identity, and added to what `verify-release.ts` compares.

### Swift library

C functions only: available (none, 26.0, or 26.4 for passkey extensions), request an export for a
window, send a payload, redeem a token. Each async call answers through a callback once. It keeps
the export manager between the request and the send, as they are one session, and drops it after
either outcome. Both JSON coders use `.secondsSince1970`; the default moves every date 31 years.

`CredentialExchange.swift` in the iOS app does the same work inside a Capacitor plugin. Move the part
that isn't Capacitor (the coders, the session) into a file both compile, like the AutoFill code the
two extensions share.

### Rust shell

A new `exchange_macos.rs` with one command per method of `CredentialExchangeAdapter`, answering the
vault window only, since the quick-access panel is a webview too.

**The inbound activity needs a hook.** macOS delivers it to
`application:continueUserActivity:restorationHandler:` on the app delegate. That method belongs to
tao, which handles web links and returns false for everything else, so the token never reaches us.
The shell replaces the method on tao's delegate class: it takes the exchange activity and passes
every other one to the original. It has to be in place between Tauri's `build()` and `run()`, because
a cold launch can deliver the activity before setup.

From there it follows `otpauth.rs`: park the token, bring the vault window forward, emit an event
that carries nothing, and let the window take the token once.

### Desktop adapter

`clients/desktop/src/adapters/exchange.ts`, present only on macOS, so the row and the import card
stay hidden on Windows and Linux. `exporterId` is `app.bramble.desktop`. An inbound transfer opens
the import screen, as on iOS, where unlocking and picking a vault already come before the token is
claimed.

There is no equivalent of the iOS grace period to add: the desktop has no "Immediately" timeout and
doesn't lock on losing focus. A screen lock mid-transfer still locks the vault. The payload is
already with the OS or not built yet, so nothing is half sent.

### Wording

- "Transferring between apps needs iOS 26. This device is on iOS X." needs a macOS version.
- So does the warning that iOS before 26.4 drops passkey PRF secrets.
- The help article's "Send to another app (iPhone)" section and its table gain the Mac.

## Security

- Sending asks for the master password or a key again, as on iOS, then macOS shows its own consent.
- The whole vault passes through the shell's memory as JSON. It is never logged or written, and the
  buffer is zeroed after the call.
- A token is taken once and holds no credentials. Redeeming needs an unlocked vault.
- The replaced delegate method acts on one activity type and checks that the token is a UUID.

## Order of work

1. **Prove it, throwaway.** A signed build with the two plist keys, the library and the hook. Send one
   login and one passkey to Apple Passwords, then sign in on a test site with the passkey from there.
   Then the reverse, once with Bramble running and once from a cold launch. Stop here if either fails.
2. Shared Swift, the library, and its build, signing and reproducibility steps.
3. Shell commands and the hook, with unit tests for parking and for passing other activities on.
4. The adapter, the import routing and the strings, with the existing transfer tests run against it.
5. Help text gated on the release, and a device check from the signed build.

## Open questions, all for step 1

- Does sending work while Bramble is switched off under AutoFill & Passwords, or only while it is on?
- Does macOS deliver the activity to tao's delegate class at a cold launch, before setup?
- Does the picker show "Bramble", or the extension's own name, `BrambleAutoFill`?
- How long does a token last while the vault is still locked?
