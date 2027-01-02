# Storage and persistence

Where the vault bytes live, how writes survive a crash, and how a legacy
file-backed vault is migrated. Code: `clients/extension/src/storage.ts`. The desktop app's folder,
and why it stays in Roaming on Windows, is at the end.

## One backend: chrome.storage.local

The vault (the VLT1 binary blob, base64-encoded under `vault-blob-b64`) lives in
**`chrome.storage.local`** — the extension's own sandboxed storage. This is the
same backend mobile uses. It needs no user gesture, it survives service-worker
restarts, and the background can read and write it headlessly. `unlimitedStorage`
lifts the quota, so vault size is not a concern.

The **format is location-independent**: the exact same VLT1 bytes were previously
written to a File System Access file; only *where* they are stored changed. See
`vault-format.md` for the layout.

### Only the extension's own pages read it

The background limits `chrome.storage.local` to trusted contexts each time it starts
(`setAccessLevel`, `background/page-settings.ts`): the background and the extension's own pages,
including the menu and the Username box framed in web pages. A page's content script gets neither
the vault file nor the settings. It needs three values for what it draws there (the text size, the
colours, and whether an identity has reached this device's autofill), so it asks the background for
them with `PAGE_SETTINGS`, and the background pushes the same message to every tab when one changes.

It asks before anything is drawn: in a top frame as the page loads, which wakes the background
anyway for the save card, and in any other frame once it finds a field Bramble fills. A new value the
content script needs goes through `PAGE_SETTINGS` too, never `storage.local`.

`setAccessLevel` covers `storage.local` from Chrome and Edge 140 and Safari 27.2 (looked up
2026-12-29). Older versions refuse the call, which is ignored, and Firefox has no such limit. The
content script works the same way in all of them.

### Why not a real file (File System Access)

Earlier builds stored the vault in a real file the user picked, via the File
System Access API (an `FileSystemFileHandle` persisted in IndexedDB). That gave
users a portable file but cost them a permission that only `requestPermission`
can (re)grant, and `requestPermission` requires a **user gesture (transient
activation)**. Under MV3 the background service worker is killed after ~30s idle,
and the granted permission lapses with it. Reopening the popup then hit
`requestPermission` with no activation, the vault read threw
`SecurityError: User activation is required`, and the UI fell back to the unlock
screen — indistinguishable from an auto-lock, even though nothing had locked.
`chrome.storage.local` has none of this: it is inside the origin's sandbox, so no
per-file permission exists to lapse.

The "I want a real file" use case is served two other ways instead: **P2P sync**
(the vault is replicated across the user's own devices) and an **export** to a
`.bramble` file on demand, rather than a file that must stay attached and
re-permissioned forever.

## Crash recovery via a backup key

Every write snapshots the current vault bytes into a backup key
(`vault-blob-backup-b64`) **before** overwriting the live blob, so an interrupted
write leaves a recoverable previous copy (`restoreVaultFromBackup`, run when
`readVaultBlob` no longer decodes). The copy goes back under the vault write lock, after reading
the file again, so a save another window made since the damaged read is kept. A read whose caller
may already hold the lock in this window restores without taking it again, since the lock isn't
reentrant. `chrome.storage.local` writes are atomic, so
the backup key always holds either a complete previous blob or nothing, never a
partial one.

Two deliberate asymmetries:

- On vault creation (nothing stored yet) the snapshot step clears any stale
  backup, so a pre-creation snapshot cannot later be restored over a freshly
  created vault.
- `restoreVaultFromBackup` skips the snapshot step, since overwriting the backup
  with the (likely corrupt) live blob would discard the only good copy.

Snapshotting is best-effort: if it fails, the write still proceeds, because
failing a save just because a backup could not be taken would leave the user
unable to save at all.

## Legacy File System Access migration

An install that predates this change still has its vault in a real file, with the
handle in IndexedDB and nothing in `chrome.storage.local`. Migration is lazy and
gesture-safe:

- `hasVaultHandle()` reports a vault exists if either a local blob **or** a legacy
  handle is present, so the unlock screen shows normally.
- On the **first unlock** — a real click, so the one-time file read is permitted —
  `readVaultBlob` finds no local blob, reads the legacy file, writes those bytes
  into `chrome.storage.local`, and drops the IndexedDB handle. Every read after
  that is local and gesture-free.
- Local storage is written before the handle is dropped, so a crash mid-migration
  simply re-migrates next time. The **original file is never modified or deleted**
  — it remains on disk as the user's own backup.

This block (`getLegacyHandle` / `migrateLegacyVault` / `clearLegacyHandle`) is
read-only legacy support and can be deleted once no file-backed installs remain.

## Durability

Extension `storage.local` is treated separately from website data, so **"clear
cookies and site data" does not wipe the vault** on either browser (Chrome:
"extension storage is not cleared when a user clears browsing data"; Firefox:
"data saved using the storage.local API is correctly persisted in these
scenarios"). What actually clears it is uninstalling the extension, an explicit
"clear this extension's data", or deleting the browser profile.

The remaining risk is automatic **eviction under disk pressure**, and it differs by
browser:

- **Chrome:** `chrome.storage.local` is its own store (not the quota-managed origin
  storage). The `unlimitedStorage` permission (declared in the manifest) exempts it
  from quota *and* eviction, so `navigator.storage.persist()` is effectively a no-op
  here.
- **Firefox:** `storage.local` is IndexedDB-backed and quota-managed, so eviction can
  apply — except eviction "skips over origins that have been granted data persistence
  by using `navigator.storage.persist()`". That call (in `background.ts`) is what
  earns its keep on Firefox; `unlimitedStorage` also lifts the quota.

`persist()` only prevents *silent* eviction; it never blocks a user who deliberately
clears data (the browser asks first). The real backstops against loss are **P2P sync**
(other devices hold a copy) and **export** (a `.bramble` backup the user saves): the
vault is not pinned to one browser profile.

## The desktop app's folder

The desktop app keeps its files in Tauri's `app_data_dir` for `app.bramble.desktop`, through
`packages/vault-store`:

- `vaults/`: each vault's file and its backup copy, encrypted.
- `blobs/`: attachments, encrypted.
- `meta.json`: settings and everything readable while locked. Vault names and colors, backup
  targets (address, account name, last error), and each vault's sync group: its key, and its
  devices' names and public keys.
- `pairing.json`: the linked browsers' names and public keys.
- The native messaging manifests and lock files.

What has to work before a vault is open and isn't for other programs to read or change is in the OS
credential store instead: the private sync keys, the browser link's private key, backup credentials,
the auto-lock settings and the biometric unlock's record. Logs, the webview's own profile and
attachments opened in another app are in the local and cache folders.

### On Windows it stays in Roaming AppData

`app_data_dir` is `%APPDATA%\app.bramble.desktop` there, the Roaming half of AppData. The Local half
would fit better: a vault reaches another computer through sync, not through the Windows profile.
Decided 2026-12-29: the folder doesn't move.

**What roams.** On most computers nothing does: Windows copies Roaming AppData only for an account
whose administrator set up roaming profiles or redirected the folder. There the whole folder above
goes to the server that holds the profiles, and to each computer the person signs in on. The
credential store's entries go with the profile too: the library saves them with Windows' "enterprise"
persistence.

**What that exposes** to whoever runs that server: what is readable in `meta.json` and `pairing.json`.
The group key alone gets a stranger onto the waiting list and nothing more
([sync-keys-at-rest.md](sync-keys-at-rest.md), "Left plain on purpose").

**What it doesn't.** No entry, attachment, master password or vault key is in the folder in the
clear. A copy of a vault file is as hard to open as its master password is to guess, like a backup in
someone's cloud storage ([cryptography.md](cryptography.md)). Windows encrypts the credential store's
entries for the account, and the Windows Hello record opens nothing without that computer's Hello
key. Linked browsers can't be added by editing `pairing.json`, which is sealed. An administrator of
the computer itself could run programs as the person anyway, wherever the folder is.

**Why not move it.** The gain is small, and a mistake costs someone their vault:

- Every install would need a one-time move of the only copy on that computer, right through a crash,
  a full disk, a file another program holds open, and an older version put back afterwards.
- The path is worked out in several places that have to agree in every version installed: the app, the
  browser proxy (the pipe between them is named after the path), the browsers' manifests, the
  command-line app, which writes to the same vaults, and the uninstaller. An older command-line app
  would go on using the old folder, and the vault would split in two.
- The uninstaller deletes both folders when asked to, and one from an older version, run on the way to
  a newer one, asks too (#397). A move would put a second folder in reach of versions that don't know
  why it is there.
- Where profiles do roam, a move would take the vault away from the person's other computers.

**Limits.** Computers that share a roaming profile share this device's sync keys, so the others see
them as one device, and Windows copies whole files, so an edit made on one can replace an edit made on
another. Bramble isn't tested there. If the folder ever has to move for another reason, the credential
store's entries should stop roaming in the same change.
