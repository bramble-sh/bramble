# Encrypted vault imports

How Bramble handles *encrypted* imports. Three formats are in play, at different
levels of support:

- **Bramble `.bramble`** — our own portable vault, sealed at export under a password
  chosen for the file, or a full backup under its vault's master password. The only
  import that keeps passkeys and password history, since the entries arrive already
  normalized. See [below](#bramble-portable-vault).
- **KeePass KDBX4** — fully decrypted inside WASM and imported. See below.
- **Bitwarden encrypted JSON** — *not* decrypted. Bramble detects it and tells the
  user what to do, because one of the two Bitwarden encrypted formats can't be
  decrypted by anyone but Bitwarden. See [below](#bitwarden-encrypted-json).

Plain (unencrypted) exports — Bitwarden JSON, 1Password 1PUX, Proton Pass — go
through their own parsers with no decryption step and are not covered here.

Those parsers run in a module worker, one per file (`core/import/parse-off-thread.ts`,
`parse-worker.ts`). On the extension every page of the add-on shares one thread, so a
parse on the import page would freeze the popup with it. Leaving the screen or picking
another file ends the worker, and the memory it took goes with it. The worker's one
crypto call, converting a Proton passkey's PKCS#8 key, is answered by the page. A
parser refuses a file with a plain `Error`, whose message the user sees; anything else
(a worker that stopped, V8's "Map maximum size exceeded") shows "Couldn't read this
file." Where no worker can start, the file is parsed on the page.

Every one of them, encrypted or not, lands in the same place: `ImportShell` runs
`splitAlreadyImported` (`core/vault/entry-identity.ts`) over the parsed entries
before the preview, so re-importing a file adds nothing and says how many it
skipped. That check compares content, leaving out what the vault adds afterwards
(dates, tags, archived state, breach results, old passwords), so it only catches the same file: the same
login exported by another manager differs field by field (custom fields, extra
URLs, titles, notes), and importing a second manager's export used to double the
vault. A second, looser check holds those back: a login with the same site
(host without `www.`, or app link), username (case-insensitive) and non-empty
password as a vault login, or a card with the same number, is listed as "look like
entries you already have" with an Import them anyway button. A login sharing a site
and username under a different password is still imported as new, and the preview
says how many. Hosts, not registrable domains, because core carries no public
suffix list, and missing a duplicate is the safer error. Import always merges into
the current vault, a full Bramble backup included. Adding a backup as a vault of its
own is a different operation, restore-from-backup, offered at vault setup and described
in [cloud-storage-backups.md](cloud-storage-backups.md).

---

# Bramble portable vault

A `.bramble` written by **Actions → Export selection** in the vault list. It is a
VLT1 blob like any other, so the existing restore path reads it too, but its
contents are a plain `{ entries }` payload rather than a vault's own
`EntriesPayload` of DEK-sealed records.

Code: `seal_portable_vault` / `open_portable_vault` in
`packages/core-rust/src/lib.rs`, framed by
`packages/core/src/export/portable-vault.ts`.

- **Its key is not the vault's key.** Sealing generates a fresh 32-byte key used
  for that file alone, wrapped in a password slot under the password the user chose
  at export. Sealing under the session VEK would mean that cracking one exported
  file's password yields the key to every entry in the vault it came from, exported
  or not. That is the entire reason these calls exist rather than reusing
  `encrypt_with_vek` + `wrap_vek_password`.
- **Session-free.** Neither call reads or writes the VEK slot, so an export works on
  a locked vault and an import cannot disturb an unlocked one. Note that generating
  the file key via `generate_vek` would *replace* the session key: that is the
  multi-vault VEK hazard from issue #27, and it is why the core mints the key
  locally instead.
- **Framing lives in TypeScript.** The core returns the sealed pieces (slot fields,
  entries IV and ciphertext) and `encodeVaultBlob` assembles them, so VLT1 keeps a
  single implementation instead of gaining a second one in Rust.
- **Wrong password is not an error.** The core answers `None`/`null`, kept distinct
  from a corrupt or non-Bramble file so the UI can say which happened.

The prompt (`BrambleUnlock`) takes the file's password, or a backup's emergency code.

## Importing a full backup

A backup (plain VLT1, or the ZIP with attachments) merges like an export. Code:
`packages/core/src/import/bramble.ts`, and `open_vault_backup` in core-rust.

- **Told apart by the payload.** `openPortableVault` opens either kind, since both are a
  VLT1 password slot over an entries payload. An export's entries are plain; a backup's
  are `{ id, ciphertext, ... }` records still sealed under per-entry DEKs, which is how
  the opener knows to take the second step.
- **The backup's key never becomes the session key.** `open_vault_backup` unwraps it
  from the backup's password or emergency-code slot, opens each entry's DEK with it and drops it
  on return, so the vault that is open stays open and unchanged (the issue #27 hazard again).
  The password is derived twice, once per call; that is the price of keeping both calls
  free of payload parsing in Rust.
- **Attachments are moved, not re-sealed.** Each file key is unwrapped under the backup's
  key and wrapped again under the session VEK, so the sealed blob and its sealed name
  belong to this vault as they are. Import copies the blob from the archive into the
  vault's store, checked against its hash on the way in (`storeSealedAttachment`), and
  writes a record with the moved key. Nothing is decrypted to disk, and a large backup is
  read a piece at a time. This call is VEK-scoped (on the extension it is in `USE_VEK`).
- **What stays behind is counted.** Local-only entries (the hidden unlock key) belong to
  the device that made the backup and are skipped. An unlock key the file doesn't mark
  local-only, or one in a portable export's plain entries, is left out too (counted, as left
  out or skipped): any app can write a .bramble, and an unlock key is only ever made on the
  device it unlocks, where Settings → Security is the one screen that lists it. An entry
  that won't open, or a file whose key won't open, whose bytes aren't in the file, or that
  is on no entry the import brings, is counted and shown in the preview. A file whose bytes
  don't match their hash at import time stops the whole import, as a file that can't be
  sealed does.
- **A backup of this vault adds only what it lost.** Entry ids belong to a vault and outlive
  every edit, so a backup entry whose id the open vault still shows is left out (counted with
  the duplicates) and never even opened: the vault's copy is the same or newer, and the
  backup's would come back beside it as an old version. Entries deleted since come back. An
  attachment of a kept entry goes onto that entry, if it lacks a file of that name and size.
  Everything else, a backup from another vault included, goes through `splitAlreadyImported`
  like any import, and each file follows its entry as KeePass's do.

---

# KeePass KDBX4

Importing a KeePass KDBX4 database. Code: `packages/core-rust/src/kdbx.rs`,
driven from `keepass.ts` on the JS side. This is the spike for reading external
vaults; export reuses the same VariantDictionary codec and `derive_keys` chain, and
writes attachments (see [file-attachments.md](file-attachments.md), "Export, backup,
import").

## Scope and boundary

The database is opened entirely inside WASM. The foreign master password and
every decrypted secret stay in this module (`Zeroizing`), never the JS heap,
matching the rest of the vault's crypto boundary (see
[cryptography.md](cryptography.md)). Only normalized entry key/value pairs cross
back to JS, which then maps them to `EntryData` along the same path the other
importers use.

Supported, by deliberate choice:

- **KDBX4 only.** KDBX3 is rejected.
- Outer cipher **AES-256-CBC** or **ChaCha20**. Twofish rejected.
- KDF **Argon2d** (KeePass default) or **Argon2id**. AES-KDF rejected.
- Inner stream **ChaCha20**.
- Attachments are imported, each onto the entry that holds it. See
  [file-attachments.md](file-attachments.md), "Export, backup, import".

Each rejection has a stable machine code (`KdbxError::code()`, for example
`KDBX_UNSUPPORTED_CIPHER`, `KDBX_WRONG_CREDENTIAL`) so the JS layer can show the
right UI: keep the user on the unlock step for a wrong credential, or surface
"unsupported" for an out-of-scope database. Out-of-scope cipher and KDF are
rejected up front, before spending Argon2 on a file that cannot open and so the
error stays credential-independent.

## Key derivation

Following KeePass rules exactly:

- **Composite key** = `SHA256( [SHA256(password)] [|| keyfile_key] )`. A component
  that is not set contributes nothing. An empty password (a key-file-only
  database) is omitted entirely, because hashing `SHA256("")` would derive the
  wrong key.
- **Key file** resolution: an XML key file (v2.0 hex, v1.0 base64), else raw 32
  bytes, else 64 hex characters, else `SHA-256` of the file contents.
  KeePass takes any file at all, so the app refuses only one over 200 MB, the cap on
  the database itself, and says so without reading it.
- **Transform**: Argon2 (d or id, per the KDF `$UUID`) over the composite key with
  the parameters from the header's VariantDictionary.
- **Final keys**: `cipher_key = SHA256(master_seed || transformed)`;
  `hmac_base = SHA512(master_seed || transformed || 0x01)`.

The derivation takes the file's own settings, up to the ceiling (a minute or so of one core),
so it never runs where other work waits: the extension opens the database in a module worker of
the importing page (`crypto/kdbx-open.ts`), never in the crypto host, and ends it after; the
phones on a queue (iOS) or thread (Android) of the plugin's own, not Capacitor's shared one;
desktop in an async Tauri command, on a pool thread.

## Authentication and the wrong-password signal

Before any payload is decrypted, the outer header is authenticated:

- `SHA256(header)` must match the stored header hash (integrity). It needs no key, so it is
  checked before the derivation and a damaged header fails at once.
- An HMAC-SHA256 over the header (keyed from `hmac_base`) must verify. A wrong
  password produces the wrong key and so a failed HMAC, which surfaces as
  `WrongCredential`. This is how a wrong password is detected, without leaking
  timing.

The body is then read as HMAC-verified blocks, decrypted (AES-CBC/Pkcs7 or
ChaCha20), and gunzipped if compressed. Gunzipping stops at 200 MB, the zip
importers' ceiling: a payload that inflates past it is refused as
`KDBX_TOO_LARGE`, with its own message.

## Inner XML and what gets emitted

The inner XML is walked with a streaming reader. Protected (`Protected="True"`)
values are decrypted with the inner ChaCha20 stream. The keystream is consumed by
**every** protected value in document order, including History revisions and
Recycle Bin entries that are ultimately discarded, so decryption always applies
the keystream and emission is decided separately.

Only top-level current entries are emitted. Excluded: History revisions, entries
under the Recycle Bin group, and those entries' attachments with them.

Each entry also carries its folders below the root group as a `Group` string,
which the importer turns into tags. A path keeps at most 64 levels and 1 KiB of
folder names, outermost first, and all paths together may not outgrow the XML
they came from. Attributes are read without quick-xml's duplicate-name check, so
every step of the walk costs time in proportion to the bytes it reads.

## Test coverage

Real fixtures cover AES-256-CBC + Argon2d, with and without a key file (the only
variants `pykeepass` / `keepassxc-cli` can emit), plus a rich database exercising
Recycle Bin, History, and a protected TOTP Seed field. Byte-mutation negative
tests cover the rejections (KDBX3, bad magic, unsupported cipher, AES-KDF) without
needing exotic real files. Two paths are covered by reasoning rather than a
fixture and the comment in `kdbx.rs` says so: Argon2id (a one-line algorithm
branch over the same machinery Argon2d exhausts) and ChaCha20 as the *outer*
cipher (it shares all framing with the AES path and the ChaCha20 primitive runs on
every test via the inner stream; only the 12-byte-IV outer application is
unexercised).

---

# Bitwarden encrypted JSON

Code: `packages/core/src/import/bitwarden.ts`. **Bramble does not decrypt Bitwarden
encrypted exports** — it detects them and routes the user to a fixable path. This
section records why, and what a future decrypt would take.

## Two encrypted formats, only one is ever decryptable

Bitwarden's "Encrypted export" has two variants, both with `encrypted: true`:

- **Account-restricted** (no `passwordProtected`, no `salt`). Encrypted with the
  user's Bitwarden *account key*. It can **only** be re-imported into that same
  account, and rotating the account key makes it undecryptable even for Bitwarden.
  **No password unlocks it**, so Bramble (or any third party) fundamentally cannot
  read it. Nothing we can do here but tell the user to re-export.
- **Password-protected** (`passwordProtected: true`, plus `salt`, `kdfType`,
  `kdfIterations`, `encKeyValidation_DO_NOT_EDIT`, `data`). Encrypted with a
  password the user chose at export time. **Anyone with that password can decrypt
  it** — this is the only variant a decrypt feature could ever support.

## Current handling

`parseBitwarden` checks for `encrypted === true` / `passwordProtected === true`
right after `JSON.parse`, before the generic format check, and throws a specific,
actionable error: re-export from Bitwarden as a plain `.json` with "Password
protected" turned off. Without this, an encrypted file has no `items` array and
would trip the generic "This doesn't look like a Bitwarden JSON export" — telling
the user their valid Bitwarden file isn't Bitwarden. (The two variants are not yet
distinguished in the message; both get the "re-export unencrypted" advice, which
is correct for both.)

## What decrypting the password-protected variant would take (deferred)

Deliberately not built. If added, it needs **no Rust/WASM** — every primitive is in
WebCrypto — because Bitwarden's password-protected exports use a fixed scheme:

1. `masterKey = PBKDF2-SHA256(password, base64(salt), kdfIterations)` (32 bytes).
   Password-protected exports are always `kdfType: 0` = PBKDF2.
2. Stretch with **HKDF-Expand** (not full HKDF; the key is already strong):
   `encKey = HMAC-SHA256(masterKey, "enc" || 0x01)`,
   `macKey = HMAC-SHA256(masterKey, "mac" || 0x01)`.
3. `encKeyValidation_DO_NOT_EDIT` and `data` are `AesCbc256_HmacSha256_B64`
   EncStrings of the form `2.<iv>|<ct>|<mac>`. Decrypt each by verifying
   `HMAC-SHA256(macKey, iv || ct) == mac`, then `AES-256-CBC(encKey, iv, ct)`.
4. Decrypt `encKeyValidation…` first to confirm the password (wrong password ->
   MAC fails -> keep the user on the password step, as KDBX does), then decrypt
   `data` -> the plaintext `{ folders, items }` JSON -> hand to `parseBitwarden`.

Wiring note: unlike KDBX, "needs a credential" here is **per file, not per
provider** — a Bitwarden file is usually plain, so the password step would fire
only when the password-protected shape is detected, then reuse the KDBX unlock UI.
A real Bitwarden-generated fixture (known password) would be needed for the test;
round-tripping against our own encrypt only proves internal consistency.

Sources: [Bitwarden — Encrypted Exports](https://bitwarden.com/help/encrypted-export/),
[BitwardenDecrypt](https://github.com/GurpreetKang/BitwardenDecrypt).
