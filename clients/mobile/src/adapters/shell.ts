import { App } from "@capacitor/app";
import { Capacitor, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import type { OptionsScreen, ShellAdapter } from "@core/index";
import { bytesToBase64 } from "@core/util/bytes";
import { requestStoreReview } from "../app-review";
import { armFilePickGrace, keepUnlockedOnce, showVaultOnScreen } from "../auto-lock";
import { consumePendingAssociations as drainPendingAssociations } from "../autofill-pending-assoc";
import { peekPendingLogins, removePendingLogins } from "../autofill-pending-logins";
import {
	consumePendingPasskeys as drainPendingPasskeys,
	returnPendingPasskeys,
} from "../autofill-pending-passkeys";
import { onDisplaySettings, shareTextSize } from "../display-settings";
import { installedByUpdater } from "../install-source";
import { installedApp, openApp } from "../linked-apps";
import { mailboxStore } from "../mailbox-store";
import { pendingNativeCalls } from "../native-calls";
import { scanQr } from "../qr-scanner";
import { screenCapture } from "../screen-capture";
import { shareText } from "../share-text";
import { mailboxDriver, mailboxVaultSwitching } from "../sync/mailbox";
import {
	ACTIVE_VAULT_KEY,
	approveEnrollment,
	claimShortCode,
	getPendingEnrollApproval,
	onSyncEvent,
	onSyncStatus,
	resetSyncState,
	restartSync,
	retargetActiveVault,
	signRoster,
	startEnrollInvite,
	startEnrollJoin,
	stopEnrollInvite,
	stopSync,
	syncAdmissionPublicKey,
	syncAdmissionSign,
	syncDevicePublicKey,
	syncSigningPublicKey,
} from "../sync/sync-manager";
import { cryptoFor } from "./crypto";
import { newExportFolder } from "./export-folder";
import { FileSaver } from "./file-saver";
import { uriFromPath } from "./paths";
import { spoolToCache } from "./spool";
import { mobileStorage } from "./storage";
import { mobileTarget } from "./target";
import { opened } from "./vault-session";

// Single-window in-app navigation to the setup/create-vault and import flows. The
// root (main.tsx) registers a handler that swaps the mounted view; `openSetup`
// invokes it (with the optional screen) instead of opening a separate tab.
type OpenSetupHandler = (screen?: OptionsScreen) => void;
let openSetupHandler: OpenSetupHandler | null = null;
export function registerOpenSetup(fn: OpenSetupHandler): () => void {
	openSetupHandler = fn;
	return () => {
		if (openSetupHandler === fn) openSetupHandler = null;
	};
}

/** Offer a file on the share sheet. True once the user picked where it goes, false if they
 * dismissed it: that rejects, and is a normal cancel, not a failure. */
async function shareFile(title: string, uri: string): Promise<boolean> {
	try {
		// `files` (not `url`) is the cross-platform file-share path: on Android it routes the
		// file:// URI through a FileProvider (a raw file:// url would throw FileUriExposedException).
		await Share.share({ title, files: [uri] });
		return true;
	} catch (e) {
		if (/cancel/i.test(String((e as Error)?.message))) return false;
		throw e;
	}
}

/** Save a file on disk where the user picks, in Android's system save dialog (./file-saver).
 * True once the copy there is whole, false if they backed out; a failed copy rejects, and so
 * does a dialog that couldn't open, saying why. */
async function saveFile(path: string, name: string, mime: string): Promise<boolean> {
	const { saved } = await FileSaver.saveAs({ srcPath: path, name, mime });
	return saved;
}

/** Hand a file on disk to the OS, to save where the user picks. Both the dialog and the sheet
 * background the app, which would trip "Immediate" auto-lock, so the file-pick grace is armed
 * first (see ../auto-lock.ts). */
async function handOff(path: string, name: string, mime: string): Promise<boolean> {
	armFilePickGrace();
	// Per call: getPlatform() answers "web" until the bridge is injected (see biometric.ts).
	return Capacitor.getPlatform() === "android"
		? saveFile(path, name, mime)
		: shareFile(name, uriFromPath(path));
}

// Mobile is a single-window app: the pop-out / detached-window machinery and the
// "active browser tab" concept have no meaning here, so those collapse to no-ops.
// QR scanning is native AVFoundation on iOS (../qr-scanner) and jsQR on Android (../scan).
export { mobileTarget };

export const mobileShell: ShellAdapter = {
	appName: "Bramble",
	// Fallback; resolveAppVersion() overwrites from the native bundle before first render.
	version: "0.0.0-mobile",
	updatesManagedExternally: installedByUpdater,

	async openSetup(screen) {
		if (!openSetupHandler) throw new Error("setup view not mounted");
		openSetupHandler(screen);
	},
	async getCurrentTabOrigin() {
		return null;
	},
	// No browser tab on mobile, so nothing is a current-site match.
	async matchCurrentTab() {
		return [];
	},
	async popOut() {},
	async consumeHandoff() {
		return null;
	},
	isDetached() {
		return false;
	},
	// iOS + Android: the native credential provider mints passkeys during sign-in registration but
	// can't write the vault, so it hands them off (iOS App Group / Android file) and the app drains
	// them here on launch. drainPendingPasskeys reads the right per-platform source.
	consumePendingPasskeys: drainPendingPasskeys,
	returnPendingPasskeys,
	consumePendingAssociations: drainPendingAssociations,
	peekPendingLogins,
	removePendingLogins,
	// On mobile this is a camera scan (the "active tab" concept doesn't apply): used for
	// sync pairing codes and TOTP otpauth:// QRs. ../qr-scanner picks the per-platform
	// scanner and holds the auto-lock guard the permission prompt needs.
	scanQrFromActiveTab: scanQr,
	async flushPendingCornerCapture() {
		return false;
	},
	// iOS only. Android ships as a GitHub APK with no store listing to review, so the method is
	// absent there and the nudge, which keys off that same fact, never goes looking for it.
	...(mobileTarget === "ios" ? { requestStoreReview } : {}),
	// The mailbox's App Store subscription: iOS only, where the App Store is how apps sell.
	...(mobileTarget === "ios" ? { appStore: mailboxStore } : {}),
	// A login's linked apps open on Android only: iOS tells an app nothing about the others.
	...(mobileTarget === "android" ? { installedApp, openApp } : {}),
	// A native file picker backgrounds the app; without this the "Immediately" auto-lock
	// would fire and drop the in-progress import. See ./auto-lock.ts.
	notifyFilePickerOpening: armFilePickGrace,
	// The same, for as long as a pairing code is out being pasted into another app.
	keepUnlockedWhileAway: keepUnlockedOnce,
	shareText,
	pendingNativeCalls,
	screenCapture,
	onDisplaySettings,
	shareTextSize,
	// Capacitor's default follows the OS scheme, not Settings > Appearance. Dark = light icons.
	setSystemBarsDark(dark) {
		void SystemBars.setStyle({
			style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light,
		}).catch(() => {});
	},
	// didBecomeActive, not `resume` (willEnterForeground): the unlock screen asks for the
	// biometric gate here, and iOS refuses one until the app is genuinely active.
	onAppStateChange(cb) {
		let disposed = false;
		void App.getState()
			.then(({ isActive }) => {
				if (!disposed) cb(isActive);
			})
			.catch(() => {});
		const sub = App.addListener("appStateChange", ({ isActive }) => cb(isActive));
		return () => {
			disposed = true;
			void sub.then((h) => h.remove());
		};
	},
	// The webview outlives a trip to the background, so it comes back on the same screen.
	// `pause` (didEnterBackground / onPause), not inactive, which a Face ID sheet also causes.
	onHide(cb) {
		const sub = App.addListener("pause", () => cb());
		return () => {
			void sub.then((h) => h.remove());
		};
	},

	// Save a file the user keeps (the emergency code, a backup, a KeePass or selection export).
	// Neither webview saves a download (WKWebView has no <a download> or navigator.share), so
	// stage the file in the cache dir and hand it to the OS from there. Android gets its system
	// save dialog, since its share sheet has no reliable "save to device" target (#217); the
	// dialog copies the file natively, so a large backup never comes back over the bridge. iOS
	// gets the share sheet, whose Save to Files sits beside Mail and the rest. A KeePass export
	// the native core already wrote goes from where it is, and its owner deletes it. Anything
	// else is staged in a folder of its own (./export-folder), deleted once the save or share
	// resolves, however it went. The dialog resolves only once its copy is whole, which for a
	// large backup is well after it has closed, with the app usable again: a second export
	// staged at the same path would cut that copy short, and this one's cleanup would delete the
	// second's file.
	async exportBytes(suggestedName, bytes, mimeType) {
		const written = bytes instanceof Uint8Array ? undefined : bytes.path;
		if (written) return handOff(written, suggestedName, mimeType);
		const folder = await newExportFolder();
		try {
			const staged = `${folder.folder}/${suggestedName}`;
			if (bytes instanceof Uint8Array) {
				await Filesystem.writeFile({
					path: staged,
					data: bytesToBase64(bytes),
					directory: Directory.Cache,
				});
			} else {
				// A backup of any size is written a chunk at a time.
				await spoolToCache(staged, bytes);
			}
			return await handOff(`${folder.path}/${suggestedName}`, suggestedName, mimeType);
		} finally {
			await folder.release();
		}
	},

	// Record / read which vault is active (unlocked). Mobile has no session store, so it rides in
	// Preferences; sync-manager reads it to target the active vault's namespaced keys, and the
	// registry restores it on reopen. Written on unlock, left in place on lock (overwritten by the
	// next unlock). See sync-manager `activeVaultId`.
	// Retarget sync BEFORE recording the new id: the live session is pinned to the old vault, and
	// a merge that lands after the id moves but before the session stops writes into the wrong
	// vault's file (issue #27). retargetActiveVault stops it and drains any in-flight merge.
	setActiveVault: async (vaultId) => {
		const before = await mobileStorage.getMeta<string>(ACTIVE_VAULT_KEY);
		mailboxVaultSwitching(vaultId ?? null);
		await retargetActiveVault(vaultId ?? null);
		await (vaultId == null
			? mobileStorage.removeMeta(ACTIVE_VAULT_KEY)
			: mobileStorage.setMeta(ACTIVE_VAULT_KEY, vaultId));
		// Open already, behind the one left: no unlock follows to start its sync and mailbox.
		if (vaultId && vaultId !== before && !(await cryptoFor(vaultId).isLocked())) opened(vaultId);
	},
	setVaultOnScreen: showVaultOnScreen,
	getActiveVault: async () => (await mobileStorage.getMeta<string>(ACTIVE_VAULT_KEY)) ?? null,

	// P2P sync runs in-webview (the offscreen indirection collapses on mobile); the
	// transport lives in @core/sync/transport and is driven by ./sync/sync-manager.
	stopSyncSpike: stopSync,
	stopEnrollInvite,
	approveEnrollment,
	getPendingEnrollApproval,
	// Wipe all local sync state on new-vault creation (group, device keys, relay, mesh); without
	// this a fresh vault inherited the old group and reconnected to the old mesh. See sync-manager.
	resetSyncState,
	onSyncStatus,
	syncNow: restartSync,
	syncDevicePublicKey,
	// Roster-entry signing + password-authority admission (Item A). Once these are present the
	// shared core signs own entries + admission-signs joiners automatically. See docs/p2p-sync-revocation-hardening.md.
	syncSigningPublicKey,
	signRoster,
	syncAdmissionPublicKey,
	syncAdmissionSign,
	startEnrollInvite,
	startEnrollJoin,
	claimShortCode,
	onSyncEvent,
	mailboxSyncNow: () => mailboxDriver.syncNow(),
	mailboxMembers: () => mailboxDriver.members(),
};

// Set the About-row version from the native bundle (App Store / TestFlight / Play).
export async function resolveAppVersion(): Promise<void> {
	try {
		const { version, build } = await App.getInfo();
		mobileShell.version = build ? `${version} (${build})` : version;
	} catch {
		// getInfo() is web-unimplemented; keep the fallback.
	}
}
