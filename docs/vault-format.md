# Vault format (VLT1 v2)

The on-disk binary layout of a vault. Code:
`packages/core/src/vault-format.ts`. The crypto that fills these fields is in
[cryptography.md](cryptography.md).

## On-disk layout

```
  0       4   Magic "VLT1"
  4       1   Version (0x02)
  5       1   slotCount (uint8, max 16)
  6       …   slots[] (each slot is TLV):
                1 byte  kind  (0x01 password, 0x02 webauthn, 0x03 recovery)
                2 bytes len   (big-endian)
                N bytes payload
  …      12   entriesIv
  …       N   entriesCiphertext  (AES-256-GCM under VEK)
```

Slots wrap copies of a single random VEK. Entry DEKs and the outer entries blob
are encrypted under the VEK, so adding, revoking, or rotating a slot never
touches per-entry ciphertext.

## Slots are TLV

Each slot is a type-length-value record: a 1-byte kind, a 2-byte big-endian
length, then the payload. There are at most 16 slots (`MAX_SLOTS`).

Three kinds are understood:

- **Password** (`0x01`): fixed-length payload of
  `slotId(16) | salt(16) | verifier(32) | wrapIv(12) | wrappedVek(48)`. The salt
  is the Argon2id salt; the wrapped VEK is 32 bytes plus a 16-byte GCM tag.
- **WebAuthn** (`0x02`): variable-length, because the credentialId varies per
  authenticator. Layout is
  `slotId(16) | credentialIdLen(u16-BE) | credentialId | salt(32) | verifier(32) | wrapIv(12) | wrappedVek(48)`.
  The salt here is 32 bytes (the CTAP2 hmac-secret salt requirement). The
  credentialId is not secret; it drives `allowCredentials` on the unlock prompt.
- **Recovery** (`0x03`): byte-identical to the password payload. The codec is
  shared (`encodePasswordPayload` takes either slot type); only the
  kind byte differs so the two never collapse into one slot type. See
  [recovery-codes.md](recovery-codes.md).

## Forward compatibility

Unknown slot kinds are preserved verbatim as an `OpaqueSlot` (kind + raw
payload). A build that does not understand a slot kind still round-trips a blob
containing it without losing data, so a newer build can add slot kinds and an
older build can read and re-emit those blobs. **Rotate secret** is the exception: a new
vault key keeps only the slots made for it.

Entry *fields* have the same property one layer in. A decrypted entry is JSON,
`normalizeEntryData` returns the parsed object rather than a schema-stripped
copy, and `entryDataSchema` is a gate at the write seam rather than a transform,
so a key an older build has never heard of survives being read, edited and
written back by it. That is what let `archivedAt` and `tags` ship without a format bump.

The cost is worth stating plainly: an older build preserves the field but does
not act on it, so between the release that adds a field and the one a given
device is running, a synced vault can have an entry that is archived on one
device and listed (and autofilled) on another. Degraded, not corrupted, and it
resolves when the older device updates.

## Older files

Nothing in the file says how recent its slots are, and they are in the clear. An
older copy put back over the file, or the copy kept from before the last save
(the `.bak` every platform writes before an overwrite) restored over a damaged
one, would otherwise bring back a master password, security key or recovery
code the user has since replaced.

So each device keeps a mark of the slots it last wrote, outside the file, in the
platform's protected store: the OS credential store on desktop, the Keychain or
Keystore on a phone (`vault/slot-mark.ts`, `SlotMarkAdapter`). The mark is the
SHA-256 of the slots as encoded here, plus the new slots while a write that
changes them is in progress, and nothing else. Slots never sync (a merge keeps
the file's own), so every change to them is made on the device that holds the
mark. Security keys that travel ride the synced settings instead, and each
device writes them into its own slots itself, through the same guarded writes
([security-key-sync.md](security-key-sync.md)).

- Every read checks the file's slots against the mark. Other slots are refused:
  the unlock screen says the file is older than the last one saved on this
  device, and opens it only if the user chooses to; an open vault stops saving
  and says so. The background merges on desktop and mobile refuse too.
- A write that changes slots records them as pending first, so a write cut short
  is settled by the next read either way, then settles the mark after.
- The copy kept from before is restored only when its slots match the mark. One
  that doesn't leaves the damaged file in place until the user decides.
- A slot change that fails its check after writing (a key rotation, a password
  change, Pair again) puts back the copy kept from before only when it holds the
  slots read before that write, and keeps to it only if the file then holds
  them. A write refused as over an older file wrote nothing, so nothing is put
  back.
- A vault with no mark yet (one from before the mark, or a new one) is marked
  from its first read. Where the store can't be read (a Linux desktop with no
  keyring, a locked phone) nothing is checked, rather than nothing opening.

Every restore of the copy kept from before is shown in the app, not only logged.

Limits: the extension has no store a process writing the vault couldn't also
write, so it keeps no mark. On Linux and Windows any process of the user can
write the credential store, so there the mark stops a backup or sync tool
putting an old file back, not malware.

## Verifier prefix

`verifierPrefix()` returns `MAGIC || VERSION` (`"VLT1" || 0x02`). This is the
`magic_version` passed to the WASM wrap / unwrap / verify functions, binding a
verifier to a specific format version. It is exported so callers do not
reconstruct it by hand.

## Decoder safety

`decodeVaultBlob` bounds-checks every read: it rejects a short header, wrong
magic, an unsupported version, a zero or over-limit slot count, and any slot or
trailing IV that overruns the blob. Each failure is a specific thrown error.
Those raw errors are not shown to users directly; the unlock layer wraps them in
a friendly message (see [auth-and-unlock.md](auth-and-unlock.md)).
