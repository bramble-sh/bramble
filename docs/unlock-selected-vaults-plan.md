# Unlocking several vaults at once on the desktop

If you use one vault for your own logins and another for family accounts, having
to open each one separately gets in the way of filling a login. A common password
opens the vaults you choose on one computer. Each keeps its own master password.

This is an experimental implementation of [#461](https://github.com/bramble-sh/bramble/issues/461).
The [multiple vaults plan](multiple-vaults.md#not-doing) points out the cost of a
device keyring. Anyone who can use your account on this computer and knows the
common password can open every vault you enrolled. Setup is optional. Review this
trade-off and the handling of the keys before enabling the feature more widely.

## Try it on your computer

Keep the original credentials somewhere safe. Replacing the computer or
resetting its TPM can make the local password unusable.

- **Linux** needs a working Secret Service keyring, TPM 2.0 and support for
  user credentials in `/usr/bin/systemd-creds`.
- **Windows** needs a working TPM and Credential Manager. Set up Windows Hello
  in Windows to make it available as a second way to open the group.
- **macOS** needs the [signed desktop app](release-signing.md) with its
  Keychain entitlement. Bramble offers Touch ID, Apple Watch or both,
  depending on what the Mac can use.

1. Enable `severalVaults` in both the desktop app and the extension. Development
   builds enable it by default. In a release build, open the flags panel with
   Ctrl+Shift+Alt+F. Each app keeps its own setting.
2. Link each vault you want to use in Chrome or Firefox to that browser profile.
   For example, link Personal and Family and leave Shop on the desktop. In the
   desktop app, go to Settings > Security > Additional unlock methods > Common
   password and choose "Set up".
3. Select the vaults, or choose "Select all". Enter each master password, including
   those of open vaults. Vaults with a second factor or without a master password
   still need their usual unlock method. Leave them unchecked.
4. Choose a password of at least 12 characters. To add quick unlock, check
   "Also unlock selected vaults with Windows Hello" or the corresponding
   option on the Mac. This is separate from each vault's biometric setting.
   Choose whether to skip the idle timers. For each vault, choose which linked
   profiles may request fills and which may also view, add and edit entries.
   Save, complete the system prompt if you chose quick unlock, then lock the vaults.
   Settings > Security > Common password in the extension shows the status of
   the current link. Enter the common password only in the desktop app.
5. Choose where to start.
   - On the desktop, the button names the selected method and whether it opens
     all vaults or a selection. Cancel the system prompt to use the common
     password instead. The extension stays locked.
   - In the extension, choose "Unlock selected vaults on desktop" or "Unlock
     selected vaults with common password". Check the vault names and browser
     profile on the desktop. Choose the system prompt or enter the password there. Only
     the approved vaults linked to this profile can open. In the example, Shop
     stays locked. If all the requested vaults are already open through the
     common password, choose "Unlock browser vaults" and approve the request
     on the desktop without entering a password again.
   - Check the number of vaults that opened. If one stayed locked, open it
     separately. Unlocking alone leaves the current page untouched.
6. Open the extension. With permission to manage entries, "All vaults" groups
   entries by vault. Search across the group or choose one vault from the menu.
   Choose New, an entry type and the destination vault. If you have already
   chosen a vault, New saves there. Open an entry and choose Edit to change it.
7. For autofill, open an HTTPS sign-in page. Click the Bramble icon in the login field, choose
   "Fill from desktop" in the toolbar popup or use the fill shortcut. If the
   field menu opens on focus, choose "Fill from desktop" there. Check the site
   in Quick Access, then click a login or select it with the arrow keys and
   press Enter. Only that login goes to the page.

The [desktop link design](desktop-port.md#deferred-extension-unlock-delegation)
keeps vault keys on the desktop. The browser can ask for a single fill without
opening the entry list. To use the browser's own copy, including offline,
choose "Unlock browser vault separately" in the menu.
That copy keeps its own unlock methods and timeout.

Adding a vault or pairing another profile doesn't grant it access. Use "Manage"
in Security to change the selection, approvals, password or idle setting. This
requires the current common password and each selected vault's master password.
If you forget the common password, open a vault the usual way and use "Remove
common password". Confirming removes the local enrollment and locks the vaults.
The files, browser pairings and original unlock methods stay in place.

## Session lifetime

The default is each vault's existing idle timeout. "Keep unlocked until Bramble
quits" skips those timers for the vaults opened together. It leaves the saved
timeouts alone. Closing the window to the tray or restarting the browser can
leave that session running. The existing screen lock and sleep settings still
apply. Switching users ends the group session.

"Lock browser vaults" ends this connection's access to entries. The extension's
lock command and keyboard shortcut do the same, even when the extension holds
no vault keys. The desktop vaults stay open. Locking the screen also ends browser
access when "Lock when the screen locks" is on. The desktop's "Lock all vaults"
closes the vaults and ends browser access. Disconnecting or restarting the
browser also ends access.
Reconnecting lets the browser ask for approval again. Quitting Bramble, a
crash or a reboot loses the desktop session and requires fresh authentication.

## What stays on this computer

The [native enrollment code](../clients/desktop/src-tauri/src/local_unlock.rs)
checks the registry, the original password, the slot mark and the encrypted
entries of each selected file. The [native file reader](../packages/core-rust/src/vault_file.rs)
requires exactly one password slot and rejects second factors and unknown slot
kinds. The vault file format is unchanged.

The group contains each vault's ID, slot mark and vault encryption key, the
paired vault's ID, the browser public keys approved for each permission and the
idle setting. The existing portable vault routines seal it with the common
password and a separate context. The
[Linux adapter](../clients/desktop/src-tauri/src/local_unlock/linux.rs)
passes the sealed data to `systemd-creds` over standard input, checks the
credential type and verifies that it can read the result before saving. There
is no fallback to a portable file or a plaintext key.

On Windows, the [native adapter](../clients/desktop/src-tauri/src/local_unlock/windows.rs)
creates a per-user key in the Microsoft Platform Crypto Provider. It requires
a hardware provider. The key protects a random secret for an outer envelope.
The [Credential Manager records](../clients/desktop/src-tauri/src/local_unlock/records.rs)
use local persistence. Bramble writes a new set of parts, switches the index
after the last successful write and removes the old parts. This accommodates
the [credential size limit](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw).

On macOS, the sealed payload goes in the app's data protection Keychain.
It uses [device-only accessibility](https://developer.apple.com/documentation/security/ksecattraccessiblewhenunlockedthisdeviceonly)
and does not synchronize. Its account is separate from the item that requires
Touch ID or an Apple Watch.

Quick unlock adds an independently sealed copy of the same group. It reuses
the [single-vault platform code](desktop-biometric-unlock.md) with a fresh
credential for each enrollment. Windows Hello signs a random challenge. On
the Mac, the Keychain releases a random secret after authentication. Neither
method stores the common password. Enrollment requires a successful prompt.
A cancelled or late result cannot replace the previous enrollment. A failed
unlock leaves the password field available. The browser only learns that the
desktop offers a choice. It cannot start a system prompt or choose its method.

The reserved `local.unlock.v1` record identifies the protected data and
holds the eligible IDs and a copy of the options. The list can narrow the
selection. The options must match the authenticated copy at unlock. The item
stays out of Bramble sync, backups and exports. A slot change, removal or restore
revokes that vault. Its old key remains inside the encrypted blob until the group
is replaced or removed. Each unlock rechecks the file and slot mark. As with
other local unlock methods, a compromised user session is outside this protection.

The [desktop adapter](../clients/desktop/src/adapters/local-unlock.ts) gets IDs
back from Rust. It opens entries with storage, slot checks, clocks and indexes
scoped to each vault. Sync stays with the vault on screen. Cancelling an attempt
or locking a vault invalidates outstanding work. A failure to index a newly opened
vault closes that vault.

## Filling from the browser

The [authenticated browser link](../clients/desktop/src-tauri/src/socket.rs)
negotiates `vaultScope` and `localPick`. The current vault's link must be
approved. The extension checks for a local vault file, a sync group and a
completed link to the same desktop for every vault it wants to include.
Each additional link sends `joinSelection` on its own authenticated connection.
Only the requesting connection can use that selection, once, within ten seconds.

The desktop looks up each browser key in its own pairing records. It excludes
ambiguous and app-wide links and checks the permission for each vault.
An unlinked vault stays out of the list and Quick Access even if it is open
on the desktop. The browser cannot add a vault by sending its name or ID.

The toolbar can send `unlockGroup` without a site or an open vault.
The desktop rechecks the selection and connection before opening the vaults.
The request expires after a minute. Closing the dialog cancels it. When a
desktop advertises `localPickOpen`, the browser can request a fill. A fill
requires a separate choice of login on the desktop.

"Fill from desktop" can also ask to unlock a closed group. The field menu and
keyboard shortcut require an open session. If the desktop locks between the
click and the request, neither can bring up a password prompt on the desktop.
A request carries a hostname and a one-use token. The
[extension](../clients/extension/src/background/desktop-link.ts) keeps the tab ID
and full URL locally. The request expires after a minute. Navigation, a reload
at the same address, a lock or a disconnect cancels it.

Quick Access shows matching logins grouped by vault. Only an explicit choice
sends the selected username, password and optional current one-time code to the
requesting browser. The browser checks the tab and URL again before filling the
top frame. Passwords for unlocking, vault keys and the autofill index stay on the
desktop. The grant doesn't extend the browser's sync, export or file permissions.
When the browser has no local session, its field menu can offer "Fill from
desktop". That menu lists individual logins only from the browser's own open
vaults. Saving a captured login or using a passkey still requires the browser's
own vault. Those requests go to its unlock form even when desktop autofill is
available.

## Managing entries from the extension

To grant or remove entry access, go to Settings > Security > Common password >
Manage on the desktop. Change the checkbox for each browser and vault, then
save. Only approve profiles you trust with every entry in the corresponding
vault. A profile with this permission can request secrets one entry at a time,
including passwords, one-time password seeds, secure notes and SSH keys. It can
also change entries.

The [extension popup](../packages/core/src/app/components/DesktopVaults.tsx)
requests entries only from the approved vaults on this connection. The list
includes names, usernames, hostnames, card brands and tags for local search, plus dates and
archive status for sorting and filtering. Opening an entry fetches its
editable fields. Passkey credentials, password history and internal unlock
entries stay on the desktop.
The view keeps drafts in memory and discards them when hidden or when the
session changes. Closing the popup discards unsaved edits. For longer edits,
open the extension in a window before starting.

The [native handler](../clients/desktop/src-tauri/src/socket/entries.rs)
binds each request to the paired profile, connection, approved vaults and
session. A later approval starts a new session. Pending edits from an earlier
session cannot be saved in the new one. The handler checks access and vault
visibility before handing work to the main window, at the file write and
before returning a result. The extension checks again before showing it.
Hiding or removing a linked vault, unlinking it or changing its sync group
ends the current approval. Restoring a hidden vault does not restore access.
Request access again for the remaining vaults.
Page scripts and the field menu cannot call this handler through the extension.

The [desktop adapter](../clients/desktop/src/adapters/desktop-entries.ts)
uses the selected vault's slot guard and the shared entry writer. If an entry
has changed since it was opened or has an unresolved conflict, reopen it or
resolve the conflict on the desktop. Use the desktop for attachments, deletion,
conflict resolution and data too large for the browser link.

## Linux end-to-end test

Follow [CONTRIBUTING.md](../CONTRIBUTING.md) for the pinned tools, dependencies
and WASM build. Install Playwright's Chromium, the desktop build dependencies,
Xvfb, xauth, xdotool, Openbox, D-Bus and GNOME Keyring. The harness uses
xcompmgr when available to composite transparent windows. Leave WebKit
compositing enabled. The machine needs the same device protection as a normal
installation. Build the desktop after its Rust tests so the native messaging
proxy is present.

```sh
pnpm exec playwright install chromium
pnpm --filter @vault/platform-extension run build:chromium
cargo build --locked --manifest-path clients/desktop/src-tauri/Cargo.toml
bash e2e/desktop-link/linux.sh common-password.spec.ts
```

The [harness](../e2e/desktop-link/linux.sh) starts a separate display, session
bus, keyring and temporary home. The [test](../e2e/desktop-link/common-password.spec.ts)
creates three vaults with different passwords and links only two to Chromium.
It checks that a desktop unlock leaves the browser locked. It approves a browser
request, restarts the browser and checks that the grant has expired. It tries
to read, add and edit entries in the third vault with all three open on the
desktop. The desktop fixture supplies an existing entry ID and its current
revision to rule out a missing entry or a stale edit. It checks search,
creation, editing and conflict handling in a linked vault. It then verifies
both lock directions, a browser-initiated unlock of just two vaults and fills
on a fictitious sign-in page. It removes the second browser vault's sync group
during an approved session and checks that fresh approval covers only the
remaining vault. It hides and restores a desktop vault between browser checks
and verifies that the old approval has expired. The test also covers
cancellation, a wrong password, the flag, navigation, restarting the app,
removal of the common password and the original unlock method.

In Firefox, repeat with three desktop vaults and two linked vaults. Give all
three a login for the same site. Check that the popup and Quick Access show
only the two linked vaults. Search by username, add a note, edit it and check
that it appears only in its destination vault. Lock the desktop and confirm
that the note disappears. With only autofill approved, check that the popup
offers Quick Access without listing the vaults.

Approve entry access again and use the extension's lock shortcut. The entries
should disappear while the desktop vaults stay open. Request access, approve
it on the desktop and remove one of the two links. Check that the list closes
and that a new approval shows only the remaining linked vault.

Repeat the fill from the toolbar popup at the default text size and at 150%.
Check that the pointer stays visible over the popup and Quick Access,
even when stationary. The page should show through the rounded corners. Move
between results and wait for the caret to blink. The list should stay visible
and the form should stay empty until you choose a login. Close Firefox, leave
Bramble running and repeat with the same profile. Before opening the toolbar
popup, fill from the icon in the username field. The link should reconnect on
its own.

Before release, also exercise sleep and screen lock on real desktops, physical
reboots, TPM replacement, two browser profiles and a copied user profile on a
second machine. A successful integration test isn't a security review.

## Testing on Windows and macOS

The Linux harness and cross-target checks do not exercise native prompts.
Use disposable OS accounts and fictitious data. Repeat the three-vault,
two-link scenario in Chrome and Firefox on each platform.

On Windows with a TPM and Hello configured, run the interactive test from
the repository root. It requests enrollment and unlock, then removes its
temporary keys. Run it in the foreground so you can answer the prompts.

```powershell
cargo test --locked --manifest-path clients/desktop/src-tauri/Cargo.toml --lib windows_group_prompts_and_reopens_a_device_envelope -- --ignored
```

Check a signed Mac build with Touch ID and a paired Apple Watch. Test each
method separately and with both available. An unsigned build without the
Keychain entitlement should not offer setup.

1. Enable biometrics for one vault. Verify the group still requires separate
   setup. Cancel the group setup prompt and check that the previous method works.
2. Save with quick unlock. Lock the desktop, open the group and cancel the
   system prompt. Enter the common password. Repeat and complete the prompt.
3. Lock while the prompt is pending. Completing it must leave the vaults locked.
4. Ask from each extension. Check that the desktop shows only the linked pair
   and waits for a click before prompting. Decline, retry and approve.
5. Disable quick unlock in Manage. Restart the app and check that the common
   password works by itself. Remove the enrollment and verify ordinary unlock.
6. On a second machine, check that copying the profile does not make the group
   available. Check recovery after a Hello reset or a change to Touch ID.
