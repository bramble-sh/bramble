/// <reference types="chrome" />

// Background service-worker entry: wires the concern modules together and
// installs the non-message listeners (offscreen bootstrap, alarms, commands,
// idle, prefs). Each concern module registers its own message handlers; the
// router (./background/router) owns the single onMessage dispatcher.

import { isBackupTargetsKey } from "@core/backup/config";
import { isSavedAtKey } from "@core/backup/on-save";
import { onBlobArrived } from "@core/sync/blob-arrivals";
import { MAILBOX_ALARM } from "@core/sync/mailbox";
import { api } from "../platform-api";
import "./autofill-index";
import {
	BACKUP_ALARM,
	BACKUP_SAVE_ALARM,
	backupAfterSave,
	runDueBackups,
	scheduleBackups,
} from "./backup";
import "./backup-connect";
import "./browser-saving";
import "./corner-prompt";
import "./page-settings";
import "./password-gen";
import "./popout";
import "./qr";
import "./sync";
import "./theme";
import "./webauthn-proxy-init";
import "./webauthn-content-transport";
import { clearHandoffs } from "../files/idb";
import { isVaultBlobKey } from "../storage";
import { isSyncGroupKey } from "../sync/sync-config";
import { CLIPBOARD_ALARM, runClipboardClear } from "./clipboard";
import { dropOrphanedSyncKeys, installVekWithSyncKeys } from "./device-keys";
import { ensureOffscreen, sendToOffscreen, setVekInstaller } from "./offscreen-client";
import { getLockOnScreenLock } from "./prefs";
import { setReady } from "./router";
import "./desktop-link";
import { lockDesktopSession, openDesktopLink } from "./desktop-link";
import { isMailboxOffKey, mailboxDriver, retargetMailboxToOpenVault } from "./mailbox";
import {
	anyVaultOpen,
	autoLockAlarmVault,
	clearSession,
	closeVault,
	rescheduleAutoLocks,
	sessionHydration,
	unlockedVaultIds,
	VIEW_CHECK_ALARM,
	vaultLocked,
} from "./session";
import { maybeStartSync, SYNC_KEEPALIVE_ALARM } from "./sync";
import { checkViews, startViewLock } from "./view-lock";
import { isProviderEnabled, loadProviderEnabled } from "./webauthn-provider";
import { initWebauthnProxy } from "./webauthn-proxy-init";

// The device's sync keys are sealed under each vault's key, so they move with it.
setVekInstaller(installVekWithSyncKeys);

// Gate every handler on hydration completing: the session VEK, less any vault whose last view closed
// while no worker ran, and the passkey-provider opt-in.
// The latter is in here so a PASSKEY_PROVIDER_SET_ENABLED can never dispatch while its stored
// value is still in flight and then be clobbered by it.
const hydrated = Promise.all([
	checkViews().catch((e) => console.error("[bramble:bg] looking for open views failed", e)),
	loadProviderEnabled(),
]);
setReady(hydrated);

// Resume continuous sync after a service-worker restart if the vault is unlocked,
// re-arm the backup poke, and run any backup that's already due.
void hydrated.then(() => {
	// OUTSIDE the unlocked check, deliberately. Filling WHILE LOCKED is the reason the link
	// exists — the user should not have to unlock twice — so opening it only for an unlocked
	// browser defeats the feature it was built for. An open pipe grants nothing on its own: the
	// app answers only while ITS vault is unlocked, and the handshake still has to pass.
	void openDesktopLink().catch(() => {});
	if (!vaultLocked()) {
		void maybeStartSync();
		void retargetMailboxToOpenVault();
	}
	if (anyVaultOpen()) void runDueBackups();
	void scheduleBackups();
});

// Attach the proxy if the user opted in (default off). The flag itself is loaded as part of
// `hydrated` above; on Chrome it also drives attach(), while on Firefox the flag alone gates the
// MAIN-world content transport (always injected, passes through when off). The proxy's own
// listeners are registered at import, not here, because a request that arrives before they exist
// is lost. See docs/passkey-provider.md and docs/firefox-port.md.
void hydrated.then(() => {
	if (isProviderEnabled())
		void initWebauthnProxy().catch((e) => console.warn("[bramble:bg] passkey proxy", e));
});

api.runtime.onInstalled.addListener(() => {
	void ensureOffscreen();
	void dropOrphanedSyncKeys().catch((e) =>
		console.warn("[bramble:bg] deleting the sync keys of removed vaults failed", e),
	);
});

api.runtime.onStartup.addListener(() => {
	void ensureOffscreen();
	// Plaintext a crash left parked mid-attach or mid-open. A lock clears it too; this is for the
	// browser that was quit before one.
	void clearHandoffs().catch(() => {});
});

// Firefox stores the vault in storage.local (no File System Access), and that is the
// only copy, so ask the browser to keep this origin's storage from being evicted under
// disk pressure. Best-effort and harmless on Chrome, where unlimitedStorage already
// exempts it. See docs/firefox-port.md "Storage durability".
void navigator.storage?.persist?.().catch(() => {});

/** Auto-lock callers cannot return an error envelope, but must still zeroize the crypto host if
 * durable session cleanup rejects. clearSession has already failed closed in memory; log the
 * retry-worthy persistence failure and always finish the host-side lock. */
async function lockFromBackground(source: string): Promise<void> {
	try {
		await clearSession();
	} catch (error) {
		console.error(`[bramble:bg] ${source} session cleanup failed`, error);
	} finally {
		await sendToOffscreen({ type: "CRYPTO_LOCK" }).catch(() => {});
	}
}

/** A vault's own timer ran out. The last one open locks the way every other lock does; so does one
 * whose key wouldn't go, which closes the rest too rather than leave it open. */
async function lockOnTimer(vaultId: string): Promise<void> {
	// The alarm may be what started this worker, which doesn't know yet what is open.
	await sessionHydration;
	if (unlockedVaultIds().some((id) => id !== vaultId)) {
		try {
			await closeVault(vaultId);
			return;
		} catch (error) {
			console.error("[bramble:bg] closing one vault failed; locking all of them", error);
		}
	}
	await lockFromBackground("auto-lock");
}

api.alarms.onAlarm.addListener((alarm) => {
	const timedOut = autoLockAlarmVault(alarm.name);
	if (timedOut !== null) {
		void lockOnTimer(timedOut);
		return;
	}
	if (alarm.name === VIEW_CHECK_ALARM) {
		// On the worker it woke, the check at start has looked already, or is looking.
		void hydrated.then(() => checkViews());
		return;
	}
	if (alarm.name === CLIPBOARD_ALARM) {
		void runClipboardClear();
		return;
	}
	if (alarm.name === SYNC_KEEPALIVE_ALARM) {
		// Firefox keep-alive: the fire already woke the event page (which re-runs the
		// resume-on-startup above); re-ensure sync in case it wasn't a cold start.
		if (!vaultLocked()) void maybeStartSync();
		return;
	}
	if (alarm.name === MAILBOX_ALARM) {
		if (!vaultLocked()) void mailboxDriver.alarm();
		return;
	}
	if (alarm.name === BACKUP_ALARM || alarm.name === BACKUP_SAVE_ALARM) {
		if (anyVaultOpen()) void runDueBackups();
		return;
	}
});

// Manual lock via the user-bound `lock-vault` shortcut (declared without a default chord).
api.commands?.onCommand.addListener((command) => {
	if (command !== "lock-vault") return;
	void lockFromBackground("lock command");
});

// "Immediate" auto-lock: lock when the last extension view (popup / pop-out / options)
// closes. The browser analog of mobile's lock-on-background.
startViewLock();

// Lock on OS screen-lock, unless the user turned off "Lock when the screen locks" (default
// on) to stay unlocked on a trusted device even under "Never" (issue #6). Only `locked` is
// acted on; `idle` would also fire on long reads/videos and is left to the sliding alarm.
api.idle?.onStateChanged.addListener((state) => {
	if (state !== "locked") return;
	void (async () => {
		await sessionHydration;
		if (!(await getLockOnScreenLock())) return;
		// A desktop grant can be the only session, with no browser keys to clear.
		if (!anyVaultOpen()) {
			await lockDesktopSession();
			return;
		}
		await lockFromBackground("screen lock");
	})();
});

// Reschedule the auto-lock timers live when the timeout pref changes.
api.storage.onChanged.addListener((changes, area) => {
	if (area !== "local") return;
	void rescheduleAutoLocks(Object.keys(changes));
	// A vault-blob change (a local edit, or a remote merge that actually changed state — the merge
	// skips the write otherwise, so this can't echo) pushes to peers now instead of waiting for the
	// rebroadcast tick. Matters most on Firefox, whose event page suspends between ticks; the write
	// itself wakes it. Match any vault's namespaced `vault-blob-b64:<id>` key (only the unlocked
	// vault changes while unlocked).
	// Best-effort. See docs/p2p-sync.md.
	if (Object.keys(changes).some(isVaultBlobKey) && !vaultLocked()) {
		mailboxDriver.changed();
		void (async () => {
			await maybeStartSync();
			await sendToOffscreen({ type: "SYNC_BROADCAST_NOW" }).catch(() => {});
		})();
	}
	// A group appearing (a fresh invite) or its roster growing (a device just enrolled) means this
	// vault should be syncing. Start the ongoing-sync host now instead of waiting for the first local
	// edit or the keepalive tick, so a freshly paired vault reconciles promptly. maybeStartSync is a
	// no-op if already running (its own guard), so a roster gossip write can't restart-loop it.
	if (Object.keys(changes).some(isSyncGroupKey) && !vaultLocked()) {
		void maybeStartSync();
		// Joined, left or re-paired: the mailbox re-checks which group it speaks for.
		mailboxDriver.changed();
	}
	// Opting this device out of (or back into) the mailbox takes effect at the next round, now.
	if (Object.keys(changes).some(isMailboxOffKey) && !vaultLocked()) mailboxDriver.changed();
	// Re-arm or clear the backup poke when any vault's target list or schedule changes.
	if (Object.keys(changes).some(isBackupTargetsKey)) void scheduleBackups();
	if (Object.keys(changes).some(isSavedAtKey) && anyVaultOpen()) {
		void backupAfterSave.saved().catch(() => {});
	}
});

// An attachment a waiting backup needed may just have arrived; the runner no-ops if not.
onBlobArrived(() => {
	if (anyVaultOpen()) void runDueBackups();
});
