# iOS AutoFill: generate, save and insert

Design for issue #357: Bramble as a full iOS AutoFill citizen, not only a filler. Three system
hooks, all in the AutoFill extension (`clients/mobile/ios/App/AutoFillProbe`):

| Hook | iOS | Info.plist capability | What the person sees |
|------|-----|-----------------------|----------------------|
| Generate | 26.2 | `SupportsGeneratePasswordCredentials` | Bramble's strong password offered on a new-password field |
| Save | 26.2 | `SupportsSavePasswordCredentials` | New logins saved after a sign-up; "Update password?" after a change |
| Insert | 18 | `ProvidesTextToInsert` | Bramble under AutoFill on any text field: pick an item, then the field to insert |

macOS has none of these three (the headers mark them iOS and visionOS only), so the macOS extension
is unchanged.

## Goals and limits

- Nothing about the vault readable before the person authenticates, as today: the save path must not
  leave a password in the clear in the App Group, and must not leave one saved nowhere either.
- A sign-up with a generated password never loses the password, even when the vault is locked and
  the person cancels every sheet that follows.
- No sheet where nothing needs deciding: a login Bramble just filled, then submitted, is not offered
  for saving.
- The extension still never writes the vault. Everything it makes goes through the existing
  pending-login handoff, which the app adds through the ordinary mutations (and so through sync).

Out of scope here, and why:

- Conditional passkey registration (`SupportsConditionalPasskeyRegistration`, iOS 18): it may only
  run without UI, so only with a keep-unlocked session, which the mobile default (Auto-lock
  "Immediately") never has. Worth doing once save has been on devices.
- Credential update signals (`SupportsCredentialUpdate`): a site saying a passkey is unknown would
  mean deleting or hiding vault data from the background, which needs its own design.

## Generate

`performWithoutUserInteraction(generatePasswordsRequest:)` answers with up to three
`ASGeneratedPassword`s, never touching the vault, so it works while locked. The OS shows them in its
own UI: `SupportsGeneratePasswordCredentialsWithUI` is false, so there is no Bramble sheet to open.

- **Rules.** The request carries the site's `passwordrules` (field, confirm field) and Apple's
  curated quirks. Quirks win when present (they exist because a site's own attribute is missing or
  wrong), then the field's, then the confirm field's. `PasswordRules.swift` parses Apple's language as
  Apple's reference parser does (MIT, password-manager-resources): `required` sets AND together and
  each is an OR of its classes, `allowed` is the union of `allowed` and every `required`, the largest
  `minlength`, the smallest `maxlength`, `max-consecutive`/`max-repeating` and `max-sequential`.
- **The person's settings.** The app mirrors its generator settings (non-secret) to the App Group
  whenever they change. Length is the person's, clamped to the site's bounds. Where a site allows
  the whole `special` class, the person's symbol set stands in for it (space, quotes and backslash
  are allowed by the class and rejected by too many forms); a site's own listed characters are used
  as listed.
- **Candidates**, in order: the person's mode first (a passphrase if that is their mode, else a
  strong password; PIN mode reads as password), then the others. "Letters and numbers" is left out
  when the site requires a symbol; a passphrase is left out when no passphrase can meet the rules.
  Every candidate is checked against the rules before it is offered.
- The passphrase wordlist is the app's (EFF large list), shipped as `eff-wordlist.txt` in the
  extension; a Swift test (`pnpm test:appex`) keeps the two identical.
- "New login" in the picker uses the same generator, so it now follows the person's settings too.

## Save

The OS calls `performWithoutUserInteractionIfPossible(savePasswordRequest:)` first, and shows
Bramble's sheet (`prepareInterface(for:)`) only if that cancels with `userInteractionRequired`.
A request is one of three events: a generated password was filled into a form not yet sent
(`generatedPasswordFilled`), a form was sent or went away (`formDidDisappear`), or the person asked
to save (`userInitiated`). Each carries a `sessionID`, but Safari gives every form the same one,
across pages, so Bramble doesn't use it.

### Deciding, once the vault is open

Against the logins for the requested host in every open vault (each bundle plus its pending logins,
matched as filling matches them). Once a vault is chosen on the sheet, by its unlock or its menu, only
that one is looked in: the same login may be wanted in two. An app with no website has no host to match by: its login is done if the same
username and password are anywhere in the vault, and queued new otherwise.

| Found | generatedPasswordFilled | formDidDisappear | userInitiated |
|-------|-------------------------|------------------|---------------|
| Same username and password | done | done | done |
| Nothing for this username | queue new | queue new | queue new |
| This username, other password | queue new (not sent yet) | ask "Update password?" | queue update |
| No username, other logins here | queue new | ask which login to update | ask which login to update |

With several vaults open (the `severalVaults` flag, off), an update goes to the vault its login is in, and a username found in more than
one is asked about even for `userInitiated`. A new login goes to the vault that took an earlier telling
of it, else to an open one with a login for the site, the one used last first, else to the vault unlocked
last. When that one is closed, it is handled as below.

Queued records are VEK-encrypted pending logins, so the app adds them on its next open and the
extension offers them meanwhile. A new login is named by its site's host, as New login names one,
or by the app's own name. A login for another host of the same site (`accounts.example.com` on
`shop.example.com`) may have a password of its own, so "Save password" asks before updating it too. An
update record names the entry (`entryId`); the app applies it
with the ordinary update, which moves the old password into the password changelog
(docs/password-changelog.md), so an update is never destructive. "Save as new login" is always the
other choice. A record replaces an earlier one it tells again with as much or more: same site, same
password, the earlier username empty or the same (a generated password, then the sent form with its
username), and nothing of the earlier one's lost. So never an update to another login, and never a
new login whose name isn't the request's own (one typed in New login) unless the later record is an
update. The decision leaves out the records the request replaces, so a filled password still asks
"Update password?" when its form is sent, and the answer drops exactly those, whatever login it
names. "Not now" drops nothing: a generated password stays queued and is saved as a new login,
since the site already has it. The app drops any replaced records left (`planPendingLogins`), and
counts a login as already saved only for the same site, as both providers do when they lay the
queue over their list. Every other record is kept, so two sign-ups before the app opens both save.
An update whose login was deleted meanwhile is saved as a new login.

### When the vault is locked

The decision above needs the vault, which needs the person. So without a keep-unlocked session:

1. **Just filled.** If the request's username and password are a login Bramble filled in the last
   five minutes, there is nothing to save: complete without a sheet. The extension keeps, per fill,
   an HMAC of the username and password under a random key, in one Keychain item that only this
   device's unlocked state opens, and drops entries after five minutes.
2. **A generated password was filled.** Seal it (below) and complete, with no sheet: the event asks
   for no decision, and the password must survive the person cancelling whatever comes next.
3. **Anything else** asks for the sheet: unlock, then decide as above. A new login shows a short
   "Saved" and closes itself.

### Sealing without the vault key

The app publishes a public key for the open vault with each bundle, only when the VEK in its native
core opens that bundle, so the key is always the bundle's vault's. The extension seals a generated
password to it with HPKE (X-Wing, ML-KEM-768 + X25519, so the record is post-quantum like sync), and
appends the sealed record to the pending-login queue. Only the VEK opens it: the private key's seed
is HKDF-SHA256 over the VEK (salt `bramble autofill seal`, info `x-wing v1`), so there is no private
key to store, and a
record sealed for one vault never opens under another. Whichever side next holds the VEK (the app on
its drain, or the extension after an unlock) opens sealed records and writes them back as ordinary
VEK records, so the TypeScript drain only ever sees one kind. A sealed record stays sealed until its
own vault is opened, like another vault's records today.

Limit: a record sealed under a VEK that is then rotated can't be opened. Rotation needs the app
unlocked, and unlocking drains first, so this needs a seal, a rotation on another device and a sync
before this device's next unlock.

## Insert

`prepareInterfaceForUserChoosingTextToInsert()` unlocks (session or sheet, as for filling), then
lists every login, card and identity in the open vaults, searchable. Picking one shows its fields; picking
a field inserts its text with `completeRequest(withTextToInsert:)`:

- login: username, password, one-time code (made at the tap), custom fields
- card: cardholder name, number, expiry (MM/YY), CVV, custom fields
- identity: name, email, phone, company, street address (one line), city, region, postal code,
  country (by its name in the phone's language), birthday (as the phone's locale writes a date)

The list masks passwords, CVVs and custom fields, shows a card number by its last four and a code as
it is now. Cards and identities ride a third VEK-encrypted blob (`autofill.items`), and a login's
custom fields ride its existing record, so nothing new is in the clear. The picker's own search is the only way in: the system passes no site for text insertion.

Declaring `ProvidesTextToInsert` is also what lists Bramble in the AutoFill menu of fields that are
not login fields, which issue #357 reported missing.

## Files

- `AutoFillProbe/PasswordRules.swift`: parser, generator, checker (pure; `pnpm test:appex`).
- `AutoFillProbe/AutofillSave.swift`: the decision table, pending records, the queue laid over the
  saved logins, and the note of recent fills (pure but for its Keychain item; tested).
- `AutoFillProbe/AutofillInsert.swift`: Insert's items, what the list shows and what a tap inserts
  (pure; tested).
- `App/AutofillSeal.swift`: key derivation, seal, open, and converting sealed records (App and
  extension; tested).
- `AutoFillProbe/CredentialProviderViewController.swift`: the three entry points and their views.
- `App/AutofillBridge.swift`: publishes the seal key, generator settings and item blob; opens sealed
  records before the app peeks the queue.
- `packages/core/src/vault/provider-mirror.ts`: login custom fields, and the cards and identities.
- `packages/core/src/vault/pending-login.ts` and `hooks/usePendingHandoffs.tsx`: update records and
  records told again.

## Verification owed

All three run in an iOS 27.2 simulator, where the Maestro flows in `e2e/ios/maestro/` drive them
from Safari (e2e/README.md). They still need an iPhone on iOS 26.2 or later: a sign-up on a page with
`passwordrules` (generate, then save with the vault locked and with Auto-lock "Immediately"), a
password change on a site already in the vault (update), a plain sign-in after filling (no sheet),
and Insert on a non-login field.
