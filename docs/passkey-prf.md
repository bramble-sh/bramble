# Passkey PRF (WebAuthn `prf` extension)

Bramble's passkeys answer the WebAuthn PRF extension on every provider surface (Chrome, Firefox, Android, iOS), and their PRF secrets survive every import, export and credential-exchange path.

Every new passkey gets a CTAP-style pair of 32-byte secrets (`credWithUV`, `credWithoutUV`) stored inside the encrypted passkey. The shared Rust core computes PRF output (wasm for the extension, uniffi for iOS and Android), so all four surfaces produce identical bytes. Each surface only parses the site's PRF inputs and wraps the core's output in its own response format.

Background: [passkey-provider.md](passkey-provider.md), [credential-exchange.md](credential-exchange.md), [passkey-import.md](passkey-import.md).

**Status:** built 2026-11-01 on all four surfaces, plus the Proton import and credential exchange.
Verified: the Rust known-answer test; the TS, Kotlin JVM and mobile unit tests; Chrome's real
webAuthenticationProxy end to end (`e2e/extension/passkey-prf.spec.ts`: registration and sign-in
give the same key, `evalByCredential` wins over `eval`); Apple's CXF decoder accepting our export
(the macOS 26.6 probe); Android and iOS compiling (Kotlin, simulator builds of both targets); and, by hand,
Android, iPhone, Firefox and the cross-device check (a passkey made on one device gives the same
output on another). An adversarial review of the provider followed on 2026-11-01; its findings and
fixes are in [passkey-security-review.md](passkey-security-review.md).

## Why

Issue #169: sites that use a passkey as an encryption key (AliasVault's passkey unlock, Corbado's PRF demo, Bitwarden's passkey login) ask for PRF at registration and refuse when the response carries no `prf` output. Before this, Bramble answered every ceremony with `clientExtensionResults: {}` (`webauthn-json.ts`, `WebauthnJson.kt`), iOS never set `extensionOutput`, and the Proton and CXF imports dropped the secret.

## Design

Facts this rests on, checked 2026-11-01:

- **Chrome's proxy carries PRF both ways.** `components/webauthn/json/value_conversions.cc` writes `extensions.prf.eval` and `evalByCredential` into `requestDetailsJson` as base64url of the site's raw inputs (`authenticator.mojom`: "These are unhashed values when used as inputs"). It parses `clientExtensionResults.prf` from our response: on create `enabled` (bool) is required, and `results.first` / `second` must decode to exactly 32 bytes.
- **iOS 18 SDK** (Xcode 26.4): `ASPasskeyCredentialRequest.extensionInput` is an enum (`.assertion`, `.registration`, `.none`); `ASPasskeyCredentialRequestParameters.extensionInput` is the assertion input. PRF inputs are `inputValues` (`saltInput1`, `saltInput2`) and `perCredentialInputValues` (keyed by credential ID `Data`); registration adds `shouldCheckForSupport`. Outputs go through the `extensionOutput:` initializers of `ASPasskeyAssertionCredential` and `ASPasskeyRegistrationCredential`. Apple documents the inputs as "analogous to AuthenticationExtensionsPRFValues", which is to say raw.
- **Apple's CXF types** (iOS and macOS 26.4) carry `fido2Extensions.hmacCredentials { algorithm: "hmac-sha256", credWithUV, credWithoutUV }` (base64url) plus `largeBlob`. Probed on macOS 26.6 against the real framework: **a payload whose `hmacCredentials` lacks `credWithoutUV` is rejected whole**, and `credBlob` / `payments` are dropped by Apple's decoder. Before 26.4 the field doesn't exist, so the OS drops it without a word.
- **Proton Pass** exports `ext.hmac_secret { cred_with_uv, cred_without_uv | null }`, the shape of 1Password's passkey-rs.

Decisions:

1. **Stored shape.** `PasskeyCredential.prf?: { credWithUV: string; credWithoutUV: string }`, standard base64. Both halves are required inside `prf` because CXF (and Apple) require both. The field is optional on the passkey, since passkeys created before this change have none. The change is additive, so there is no migration: older builds keep unknown keys on read and write (`normalizeEntryData`, the mutation `validate` gate), and sync merges passkeys whole by `credentialId`.
2. **Minting.** `passkey_make_credential` returns both secrets (32 random bytes each) for every new passkey, whether or not the site asked for PRF.
3. **Never mint a secret later.** A passkey without `prf` answers PRF requests with no output. If two devices each minted one lazily before syncing, whatever the site encrypted under the losing secret would be unrecoverable.
4. **PRF only with user verification, and always `credWithUV`.** A PRF request always gets a real verification in its own ceremony, and the ceremony reports UV: the extension opens a confirm-it's-you window when the vault is already unlocked, Android skips its keep-unlocked session, and iOS's no-UI fast path sends the request to the UI path (`.userInteractionRequired`). So a site always gets the same output for the same input. `credWithoutUV` is stored and exported for fidelity; Bramble never evaluates it. (As first built, the extension and Android reported UV on a card click or a live session; the review in [passkey-security-review.md](passkey-security-review.md) fixed that.)
5. **Formula.** `salt = SHA-256("WebAuthn PRF" || 0x00 || input)`, then `output = HMAC-SHA256(credWithUV, salt)`, for `first` and the optional `second`. This is WebAuthn's PRF-to-hmac-secret mapping, so secrets imported from Proton or Apple keep producing the outputs sites already rely on. The core accepts any non-empty secret length, because CXF doesn't pin it to 32.
6. **Input selection.** On get: `evalByCredential[base64url(credentialId)]` if present, else `eval`. On create only `eval` applies. A `prf` object with no usable `eval` still counts as "requested".
7. **Responses.** Create, when requested: `clientExtensionResults.prf = { enabled: true, results? }`. Get, when inputs exist and the passkey has secrets: `{ prf: { results } }`. Otherwise there is no `prf` key at all. A failed evaluation never blocks the ceremony: it answers without results.
8. **Imports.** Proton: keep `hmac_secret`. CXF: keep `hmacCredentials` when `algorithm` is absent or `hmac-sha256`. Anything else is left out and warned about. A missing `credWithoutUV` is filled with 32 fresh random bytes: the source never produced a without-UV output, so nothing depends on it, and exporting needs both halves.
9. **Other CXF members.** Every other `fido2Extensions` member (`largeBlob`, `credBlob`, `payments`, unknown keys) is kept verbatim on `PasskeyCredential.fido2Extensions?: Record<string, unknown>` and re-emitted on export. Bramble doesn't serve a large blob to sites; it just stops dropping one. An `hmacCredentials` stored among them is never re-emitted: export writes PRF secrets only from `prf` (`keptExtensions`, [credential-exchange.md](credential-exchange.md)).
10. **Old iOS.** `ExchangeAvailability.passkeyExtensions` is true on iOS 26.4+. Below that, export leaves `fido2Extensions` out and warns with a count, and import warns once when passkeys arrived.

## Encoding and platform rules

- Stored passkey base64 is STANDARD; WebAuthn JSON and CXF are base64url. Convert only at those edges (`@core/util/bytes`, `WebauthnJson.stdToUrl` / `urlToStd`).
- The AAGUID, `signCount` 0, ES256-only minting and the origin/rpId checks are the same with or without PRF.
- Records holding secrets (`PasskeyPrfSecrets`, `PasskeyPrfOutput`) don't derive `Debug`, matching the other passkey records.
- iOS: PRF code is `@available(iOS 18.0, *)`, and stored request captures use plain types (no iOS 18 types in stored properties).
- The content script stays flat: `webauthn-inpage-codec.ts` imports nothing.

## What must hold

1. **Cross-platform agreement.** The same passkey and input must give the same 32 bytes on Chrome, Firefox, Android and iOS. The Rust known-answer test pins the formula, and every surface hands the site's raw input to the core unhashed.
2. **An old passkey asked for PRF.** It signs in normally with no `prf` key in the response, never an error.
3. **An older Bramble build editing a login.** It must not strip `prf` or `fido2Extensions`: an unknown passkey-level key survives `normalizeEntryData` and the schema gate.
4. **iOS fast path.** A PRF request with a live keep-unlocked session and UV not required must reach the unlock UI rather than be answered without PRF.
5. **Malformed inputs.** A page passing `prf: { eval: {} }`, non-buffer values or junk `evalByCredential` keys gets a normal ceremony without PRF output. A CXF payload with a malformed `fido2Extensions` still imports the passkey.
