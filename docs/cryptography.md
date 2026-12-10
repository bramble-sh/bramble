# Cryptography: the VEK / slot / KEK wrapping model

This is the core of how Bramble protects vault data. All of it lives in
`packages/core-rust/src/lib.rs` (the Rust/WASM crypto) and is driven from
`packages/core/src/hooks/useVault.tsx` (the orchestration).

## The key hierarchy

Everything encrypts under one key, the **VEK** (Vault Encryption Key):

```
                password ──Argon2id──┐
                                     ├──> KEK ──wraps──> VEK ──> entry DEKs ──> entry plaintext
            security key ──HKDF──────┤                      └──> outer entries blob, settings
           recovery code ──Argon2id──┘
```

- The **VEK** is a random 32-byte key generated once at vault creation
  (`generate_vek`) and never derived from a password. It is the only thing that
  decrypts vault contents.
- Each **slot** (password, security key, recovery code) derives its own **KEK**
  and stores a copy of the VEK wrapped under that KEK. Unlocking means: derive
  the KEK, unwrap the VEK, hold it in memory.
- Each **entry** has its own random **DEK**; the entry plaintext is encrypted
  under the DEK, and the DEK is wrapped under the VEK. The outer entries blob and
  settings are encrypted directly under the VEK.

The in-memory VEK lives in a single global slot in WASM
(`vek_slot()`), wrapped in `Zeroizing` so it is wiped on drop. The master
password and all decrypted secrets stay in WASM memory and never cross to the JS
heap; only the resulting plaintext entries do.

Why this shape: adding, revoking, or rotating a slot only rewraps the VEK. It
never re-encrypts per-entry ciphertext, so changing unlock methods is cheap and
does not touch the bulk of the vault.

## KEK derivation (the difference between slot kinds)

Password and security-key slots are byte-identical on disk (verifier, wrap IV,
wrapped VEK). The only thing that differs is how the KEK is produced:

- **Password / recovery code**: Argon2id over `password + salt`, with parameters
  `time=3, memory=64 MiB, parallelism=1`, producing a 32-byte KEK
  (`derive_kek`). A recovery code is just a high-entropy passphrase, so it reuses
  the password KDF.
- **Security key**: HKDF-SHA256 over the 32-byte hmac-secret returned by the
  authenticator, domain-separated by the info string `titanpass/webauthn/v1`
  (`derive_kek_hkdf`). The authenticator owns the entropy; HKDF just shapes it
  into a KEK that cannot collide with other HKDF callers. That info string names
  the product Bramble was called before it was renamed, and is frozen: it is a
  domain separator rather than a label, and changing it would change every
  derived KEK and strand every enrolled security key. See
  [security-keys.md](security-keys.md).

Reusing the same on-disk slot layout for both keeps slot serialization uniform on
the JS side.

## Verifier-based unlock (reject wrong credentials cheaply)

Each slot stores a **verifier**: `HMAC-SHA256(KEK, magic_version || slot_id)`.
On every unlock attempt the KEK is re-derived, the verifier is recomputed, and
the two are compared in **constant time** (`ct_eq`) before any AES-GCM unwrap
runs.

This lets a wrong password be rejected without paying for a failing AEAD tag
check, and without leaking timing. The `magic_version` prefix
(`"VLT1" || 0x02`) binds a verifier to a specific format version so a verifier
from one format revision cannot be replayed against another.

`verify_*_slot` does the verifier check only (no unwrap). It is used to confirm
the current password while the vault is already unlocked, for example in the
Settings change-password flow, without touching the live in-memory VEK.

## Password change does NOT rotate the VEK

This is a deliberate tradeoff (see `writeMasterPasswordSlot` in `useVault.tsx`).

A password change re-wraps the VEK under a new KEK and replaces the password
slot's verifier. It does **not** generate a new VEK. The reasons:

- The recovery slot's code is offline and cannot be re-wrapped on demand.
- Every security key would each need a physical tap to re-wrap.

Keeping the VEK stable lets those other slots survive a password change
untouched. The cost is no VEK forward-secrecy on password change. That is
acceptable because a leaked *password* is still fully addressed: its KEK and
verifier are replaced, so the old password no longer unlocks, and an older copy
of the file put back is refused (see "Older files" in
[vault-format.md](vault-format.md)). Entries are never
re-encrypted (same VEK), so a bad write can only damage the password-unlock path,
not the data. The write is verified after the fact and rolled back from backup if
the post-write verifier check fails.

`rotate_vek` (a real VEK rotation, used on key revocation rather than password
change) generates a fresh VEK and requires the caller to re-wrap every slot under
it before persisting. It refuses to run on a locked vault, since rotating from a
zero state would silently drop the old key.

## Entry and outer encryption

- **Per entry** (`encrypt_entry` / `decrypt_entry`): a fresh random DEK and IV
  per entry. The plaintext is AES-256-GCM under the DEK; the DEK is wrapped under
  the VEK with its own IV. Re-randomized on every save (sub-millisecond per
  entry), so slot rotations never need to re-encrypt entries.
- **Outer blobs** (`encrypt_with_vek` / `decrypt_with_vek`): the entries blob,
  settings, and similar single-use payloads are encrypted directly under the VEK
  with a random IV, skipping the per-entry DEK indirection.

## Exported files use a key of their own

`seal_portable_vault` / `open_portable_vault` are the one pair of calls that
encrypt vault data under a key that is **not** the VEK. Exporting a selection as a
`.bramble` generates a fresh 32-byte key for that file, seals the entries under it,
and wraps it in a password slot keyed by the password the user chose for the export.

This is a deliberate departure from everything above, and the reason is the threat
model rather than convenience. An exported file leaves the device, and the password
someone picks for a file is typically far weaker than their master password. Sealing
it under the VEK would mean the file is a second door to the *whole* vault: crack
that weaker password and you hold the key that decrypts every entry in the vault
blob, including the ones that were never exported. A per-file key bounds the loss to
exactly what was in the file.

Both calls are session-free. They never read or write the VEK slot, so an export
works on a locked vault and an import cannot disturb an unlocked one. Minting the
key locally also avoids `generate_vek`, which *replaces* the session key: doing that
mid-session is the multi-vault VEK hazard behind issue #27.

See [encrypted-import.md](encrypted-import.md) for the file format and the import
side.

## Post-quantum

Nothing at rest depends on public-key crypto. Every stored key is reached through
symmetric steps only: Argon2id or HKDF to a KEK, then AES-256-GCM wraps of the VEK
and the DEKs. The same holds for backups (the sealed vault blob), `.bramble` exports
(a per-file key in a password slot), attachments, and mailbox messages (AES-256-GCM
under a key from the VEK, salted with the group key, `core-rust/src/mailbox.rs`). A copy taken
today is bounded by AES-256 under Grover (about 128 bits) and by the password through
Argon2id, and a quantum computer shortens neither in any meaningful way.

Adding a KEM to the vault would not change that: its private key would have to be
stored under the same password-derived KEK, so the vault would be exactly as strong
as it is now. This is why issue #293 was declined.

X25519 does carry data in three places (`core-rust/src/handshake.rs`):

- **Enrollment** (Noise XXpsk3). The bundle (VEK, group key, entries) travels under
  transport keys that mix in the 32-byte PSK from the pairing code. Paired by QR code
  or full code, the PSK never crosses the network, so a recorded enrollment cannot be
  decrypted later without the code. Paired by short code, the full code crosses inside
  the courier sealed to a one-time ML-KEM-768 key as well as under X25519, so a
  recording of both can't be decrypted later either (Phase 1 of
  [post-quantum.md](post-quantum.md)).
- **Ongoing P2P sync** (Noise KKpsk2 inside DTLS, which is also classical). The PSK
  is an HKDF subkey of the group key (info `bramble/sync/kk-psk/v1`), mixed in after
  the second message, so a recorded session can't be decrypted later without the group
  key, as relay-forwarded frames (sealed under the group key) already couldn't. Entries
  inside are sealed under the VEK as well, but a session would otherwise expose the
  roster (device names, public keys), entry ids and HLC stamps, tombstones, file hashes
  and sizes, and synced settings, which include secrets: the email-alias provider's API
  key, a custom mailbox's token and the mailbox account number. A session with a build
  from before KKpsk2 runs plain KK, X25519 alone, until that device updates, and the
  sync log says so (Phase 2 of [post-quantum.md](post-quantum.md)).
- **Desktop link** (Noise XX, then KK). Runs over a local socket, so there is no
  network traffic to record.

Signatures (Ed25519 roster and admission keys, BIP340 Nostr events) authenticate
rather than encrypt. A recording gives nothing to decrypt later; they matter only once
a quantum computer can forge them live.

Outside Bramble's control: security-key unlock through the hybrid transport (a phone
as the authenticator) moves the PRF output through the platform's tunnel, which uses
classical key agreement.

## Session resume

The background keeps each open vault's VEK in `chrome.storage.session` (`vek-store.ts`)
and sends it with every crypto op, so when Chrome kills the service worker the user
does not retype their password. See [auth-and-unlock.md](auth-and-unlock.md) and
[storage.md](storage.md).

### Where the VEK lives while unlocked (and the threat reality)

The VEK's home is the Rust WASM module (generated there, `Zeroizing`-wrapped so it
can be wiped). While the vault is unlocked it also exists as a base64 JS value in a
few places: the session cache above (`chrome.storage.session` + the SW's in-memory
copy) for resume, and transiently during device enrollment (it is exported, sealed
Noise-only over the channel, and re-loaded; see [p2p-sync.md](p2p-sync.md)).

This is the floor for every pure browser-extension password manager, not a gap
specific to this project: the platform gives an extension no secure enclave for its
own symmetric vault key, and JS can read WASM linear memory anyway, so while
unlocked the key is reachable by code running in the extension's process. Managers
that do better (e.g. biometric unlock) delegate the secure store to a native app
behind an OS keychain, which this project intentionally does not require.

What actually bounds exposure is therefore **lock policy**, not where the key sits
during the unlocked window: auto-lock on idle (sliding alarm), lock on OS screen
lock (`chrome.idle`), and lock on browser close (the session cache clears, so the
vault is locked on next launch and needs the password again).

### Deferred hardening: "VEK never in JS"

Keeping the VEK exclusively inside WASM (encrypt or drop the session cache; seal the
enrollment bundle inside WASM so it never becomes a JS string) is a possible
defense-in-depth step. It is deferred because the gain is modest (WASM memory is
still JS-readable, so it raises the bar against casual heap inspection and lingering
GC'd strings, but is not a hard boundary) and the session-cache half trades against
headless resume (dropping the cache means re-unlocking whenever the offscreen
restarts). The enrollment-seal half is cheap and self-contained if pursued alone.
The crossing-by-crossing inventory, the update order and the effort for each live in
[vek-residency-hardening.md](vek-residency-hardening.md).

## Tests

`lib.rs` drives the primitives directly (HKDF, AES-GCM, verifier compute,
`ct_eq`) with fixed inputs rather than going through the global VEK slot, which
would make parallel tests racy. The round-trip and rejection tests
(wrong secret, tampered verifier, tampered ciphertext, webauthn-vs-password KEK
separation) lock in that a security key set up today keeps unlocking against any
future build.

`portable_vault_tests` covers the export format: the round trip, wrong-password and
wrong-magic rejection, per-file randomness, and that nested passkey material
survives verbatim. Two of them pin the property the design rests on — that sealing
neither reads nor disturbs the session VEK, and works on a locked vault — so a
refactor that quietly reached for `with_vek` would fail rather than silently turn
every export into a copy of the vault key. Those two share the `VEK_SLOT_LOCK` used
by the round-trip tests above, since they touch the global slot.
