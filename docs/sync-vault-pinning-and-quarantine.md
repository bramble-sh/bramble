# Sync vault pinning, silent quarantine and friendly unlock errors

How browser sync is kept from writing one vault's entries into another, how a damaged vault is kept from spreading through its sync group, how an affected vault opens silently with its stray entries set aside, and why a raw crypto error never shows at unlock.

## Background

A Chromium extension user (1.30.1) with two synced vaults, "work-desktop" and "personal-desktop", got `Error: aes decrypt: aead::Error` when unlocking work-desktop with the correct password. A read-only diagnostic showed:

- work-desktop held 544 entries; 499 didn't decrypt under its key. Its stored previous copy (`vault-blob-backup-b64:<id>`, the bytes before the last write) held 45 entries, all readable.
- The last save added exactly those 499 entries and removed or changed nothing. Their writers included devices that only belonged to personal-desktop's sync group. They were personal-desktop's entries.
- Six device-list (roster) entries appeared in both groups with identical millisecond `addedAt` stamps: the groups' device lists crossed too.

Root cause, reproduced by `e2e/sync/vault-switch-sync.spec.ts` ("...even when that vault's sync group lists the same devices"):

- `maybeStartSync` (`clients/extension/src/background/sync.ts`) started the offscreen roster-sync host with ONE vault's group key and device keypair, and did nothing while `syncRunning`, so unlocking another vault never redirected it.
- The host's four callbacks (`syncLocalPayload`, `syncApplyRemote`, `syncLocalRoster`, `syncApplyRoster`) each followed whichever vault was active at that moment, falling back to the first registered vault. The per-frame peer gate (`currentRoster`, `packages/core/src/sync/transport/roster-sync.ts`) read the active vault's device list, and fell back to the session's start-time list when that read was empty or unparseable.
- Mobile and desktop used ONE Noise device keypair for all their vaults, so a device in both groups passed the other vault's gate.
- Result: while the host still served personal-desktop's group, work-desktop became active and unlocked, and personal-desktop's payload was merged into work-desktop's file. The desktop app pinned its session; the extension never did.

What made it worse:

- A correct-password unlock started sync as soon as the key unwrapped, before the entries loaded, so a damaged vault reached its sync group before anything could clean it.
- The whole vault was decrypted in one call that threw on the first bad entry, so one stray entry blocked the unlock.
- Merges accepted any incoming entry verbatim, and the extension ran its relay and desktop-link merges without a queue.
- `useCryptoErrorMessage` passed unknown messages through, so the raw AEAD error reached the unlock screen.

Decisions:

- Don't bother the user with the app's own faults: no banner, count or confirmation. Clean up silently.
- Silent must not be destructive: unreadable entries are QUARANTINED (kept sealed as they are, local only, never synced, never shown). They are kept until the vault itself is deleted; there is no time-based purge. No tombstones.
- Using the quarantine (rescue, export, restore) is a future feature. See "Future: using the quarantine".
- Translate the raw error into calm copy that doesn't scare the user.
- Batch decryption stays one call per vault (no per-entry round-trips, no parallelism work).

Two facts that shape the design:

- Local saves REBUILD the whole payload from the decrypted in-memory entries (`packages/core/src/vault/entry-mutations.ts`). Any entry left in the blob but not in memory is silently dropped by the next save, so unreadable entries MUST be moved out before the in-memory state is built.
- By the time entries are decrypted, the vault's outer layer has already opened under the same key. A vault whose entries ALL fail is therefore normally a vault holding only stray entries (exactly what the bug produced in a fresh second vault), not a wrong key. A device that can't decrypt entries at all is detected with a probe instead.

## Design

**A sync session is pinned to one vault.** The extension's session carries the vault id it started for, through the offscreen host and back through every storage callback, the way the desktop app pins its own. A session for a vault that is no longer active reads an empty payload and an empty device list, writes nothing, and is stopped by `retargetSync`. The stop names the vault to keep (`keepVaultId`), and is sent even when the worker thinks nothing is running: after a service worker restart the offscreen sessions live on, and a healthy one for the current vault must survive. A roster stop never touches a pairing in progress. There is no fallback to the first registered vault. Merges for one vault run one at a time.

**Batch decryption is tolerant.** `decrypt_entries` in the Rust core returns `null` for an entry that fails (wrong key, altered bytes, bad encoding) and rejects the whole call only when the vault is locked. It stays one call per vault.

**Each vault has a quarantine store.** It sits beside the vault, not in settings storage: a file on desktop and mobile, a `vault-quarantine:<id>` key on the extension. It is deleted with the vault, and a lone quarantine file never counts as a vault. The change is additive: the vault blob and the sync wire format are untouched.

**Opening a vault moves out what it can't read** (`vault/open-vault.ts`, `vault/quarantine.ts`). Every readable entry is parsed before anything is moved. If some entries fail, a probe entry is sealed and opened first: when the probe fails too, the device can't decrypt at all, so nothing is written and nothing is quarantined. Otherwise the strays go to the quarantine store first, then the vault is re-read and rewritten without them, so a failure between the two leaves a copy in both places and a merge that landed since the load survives.

**An unlock either opens the vault or locks it again.** A failed open throws `VAULT_OPEN_FAILED` and drops the key. The extension starts sync only once the entries have loaded (`notifyVaultOpened`), so a damaged vault can't reach its sync group first.

**Merges refuse foreign entries.** `applyRemotePayload` asks the port whether each version that would newly land opens under the receiving vault's key (`openable`) and drops the ones that don't. A refused entry's stamp isn't witnessed, so it can't advance this device's clock. Refusals are remembered (until sync stops on desktop and mobile, for the worker's lifetime on the extension) so the same entry isn't checked on every exchange.

**The error copy is calm.** `useCryptoErrorMessage` maps a failed open and raw crypto internals to translated copy, so a message like `aead::Error` never reaches the screen.

## Future: using the quarantine

Not built; recorded so it isn't lost. Quarantined entries are kept until their vault is deleted precisely so this can be built later. Each record keeps the sealed envelope (`ciphertext`, `iv`, `wrappedDek`, `dekIv`), its `id` and `hlc` (which name the device and time that wrote it), and `quarantinedAt`. Directions to weigh when it comes up:

- Rescue with the right key: when another vault is unlocked, try its key on other vaults' quarantined entries. An entry whose id that vault already holds is a stray copy and can be dropped; one it doesn't hold is likely a vault's own entry sealed under the wrong key (the issue #27 case) and should be re-sealed into the vault it was quarantined from. That needs both keys at once, which the extension only has transiently today.
- A support path: let the read-only diagnostic report quarantine counts per vault, and offer an advanced action to export a vault's quarantine as a file for assisted recovery.
- Retention: if storage ever matters, purge only entries a rescue has proven to be duplicates; never purge on a timer.

## Deliberately out of scope

- Cleaning crossed device lists. There is no reliable way to tell which roster entries crossed; affected users revoke manually in Settings, Sync.
- ~~Wiring `readVaultBackup` through `makeVaultScopedStorage`~~ Done 2026-12-10 (`9fbe0710`; the extension implements it too). The rollback this note feared is held off two ways: only an unlock whose key came from a slot the file still has (password, emergency code, security key) recovers, so a key held from before (biometric, another window's, the session's) can never open an older copy in place of a newer file (`keyFromSlot`, vault/recover-entries.ts), and on desktop and mobile the slot mark refuses a copy whose slots this device didn't last write (vault/slot-mark.ts). A restored copy is always announced.
- Desktop and mobile still start sync at unwrap. The relock on a failed open stops them, the quarantine makes a failed open rare, and merges refuse foreign entries at every receiver; gating their start on "opened" is a follow-up.
- Tombstones from a crossed group: they can't be checked cryptographically and only name ids this vault never had.
- A decrypted entry that fails to parse (a newer format) still fails the open; it shows the calm copy and nothing is written.
- Mobile's single global VEK (per-vault VEK port).
