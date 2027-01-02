import { App as CapacitorApp } from "@capacitor/app";
import { Device } from "@capacitor/device";
import { SplashScreen } from "@capacitor/splash-screen";
import {
	App,
	OptionsApp,
	type OptionsScreen,
	type Platform,
	PlatformProvider,
	tryAppBack,
	useHeldTotpHandoff,
} from "@core/index";
import { PREF_AUTOLOCK_MINUTES } from "@core/vault/auto-lock-minutes";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import "@core/styles/index.css";
import "./styles/mobile.css";
import { mobileAutofill, startAutofillLockSync, startSeveralVaultsSync } from "./adapters/autofill";
import { mobileBiometric } from "./adapters/biometric";
import { mobileClipboard } from "./adapters/clipboard";
import { mobileCrypto } from "./adapters/crypto";
import { resolveExchange } from "./adapters/exchange";
import { sweepExportFolders } from "./adapters/export-folder";
import { startOpenedCopySweeps } from "./adapters/file-presenter";
import { sweepSealSpools } from "./adapters/file-sealer";
import { mobileFiles } from "./adapters/files";
import { mobileHttp } from "./adapters/http";
import { installSecurityKeys } from "./adapters/security-key";
import { mobileShell, mobileTarget, registerOpenSetup, resolveAppVersion } from "./adapters/shell";
import { mobileSlotMarks } from "./adapters/slot-marks";
import { mobileStorage } from "./adapters/storage";
import { startKeepingOneOpen } from "./adapters/vault-session";
import { startAutoLock } from "./auto-lock";
import { createPendingSaves } from "./autofill-pending";
import { mobileBackupActivity, startBackupRuns } from "./backup";
import { hasPendingImport, onImportAvailable } from "./credential-exchange";
import { followFold } from "./fold";
import { resolveInstallSource } from "./install-source";
import { trackNativeCalls } from "./native-calls";
import { installNativeWebRtc } from "./native-webrtc";
import { keepPageTop } from "./page-top";
import { initMailbox } from "./sync/mailbox";
import { endInviteOnLock, initRosterSync } from "./sync/sync-manager";
import { onTotpHandoff } from "./totp-handoff";

// First, so every plugin call after it is counted. See ./native-calls.ts.
trackNativeCalls();
// iOS WKWebView (capacitor:// scheme) has no RTCPeerConnection; install the native-backed
// shim before any sync transport runs. No-op on Android/extension/dev-browser.
installNativeWebRtc();

// Decrypted attachment copies (opened into another app) are deleted at startup and on every
// lock, so none outlives the session it was opened in. See ./adapters/file-presenter.ts.
startOpenedCopySweeps();
// Every app lock ends autofill's keep-unlocked session too.
startAutofillLockSync();
startKeepingOneOpen();
startSeveralVaultsSync();
// Plaintext a crash left spooled mid-attach. See ./adapters/file-sealer.ts.
void sweepSealSpools();
// Exports an app killed with the save dialog open left staged, an emergency code among them,
// which is plaintext. At startup only, never on lock. See ./adapters/export-folder.ts.
void sweepExportFolders();
// A foldable's fold, for the vault's two panes to meet at. See ./fold.ts.
followFold();
// A form's top bar stays clear of the status bar while a number pad is up. See ./page-top.ts.
keepPageTop();

const platform: Platform = {
	target: mobileTarget,
	storage: mobileStorage,
	crypto: mobileCrypto,
	autofill: mobileAutofill,
	shell: mobileShell,
	clipboard: mobileClipboard,
	biometric: mobileBiometric,
	http: mobileHttp,
	backupActivity: mobileBackupActivity,
	// iOS only, and presence just means the plugin exists; the UI asks it whether this
	// particular device can actually exchange. Kept off the async boot path on purpose.
	exchange: resolveExchange(),
	files: mobileFiles,
	slotMarks: mobileSlotMarks,
};

let deviceLocale: string | undefined;

function Root() {
	// "app" = vault/unlock UI; "setup" = create/open a vault; the rest are the OptionsScreen
	// they name. All but "app" render OptionsApp and dismiss back to "app" on completion/close.
	const [view, setView] = useState<"app" | "setup" | OptionsScreen>("app");
	const [saves] = useState(createPendingSaves);
	const pendingLogin = useSyncExternalStore(saves.subscribe, saves.next);
	// A 2FA key handed over by another app or the OS. Held here until App can route it,
	// which is after the vault unlocks: with the default "Immediately" auto-lock, being
	// launched from another app means arriving locked almost every time.
	const [pendingTotp, totpTaken] = useHeldTotpHandoff(onTotpHandoff);
	// The back-button listener is registered once; read the current view through a ref.
	const viewRef = useRef(view);
	viewRef.current = view;
	useEffect(() => registerOpenSetup((screen) => setView(screen ?? "setup")), []);

	// An inbound credential-exchange transfer (iOS 26+): the OS launches us with a token, so
	// route to the import wizard, which owns claiming and redeeming it.
	//
	// Two paths, because one is not enough. The event covers an app that is already running.
	// At a COLD launch the activity is delivered before the webview exists, so that event
	// fires into nothing; the token is parked natively and we ask for it on mount instead.
	// Routing while still locked is deliberate: the import screen shows its own unlock gate
	// and claims the token the moment the vault opens, so the user is never dropped on the
	// vault list having forgotten what they started.
	useEffect(() => onImportAvailable(() => setView("import")), []);
	useEffect(() => {
		void hasPendingImport().then((pending) => {
			if (pending) setView("import");
		});
	}, []);

	// Android hardware / gesture back (github #15): let what is on screen step back via tryAppBack
	// (the app's memory-history router, or setup from a form to its choices), else close an open
	// setup/import overlay, else background the app (Android's back-at-root norm). iOS has no hardware back, so backButton never fires there.
	useEffect(() => {
		const sub = CapacitorApp.addListener("backButton", () => {
			if (tryAppBack()) return;
			if (viewRef.current !== "app") setView("app");
			else void CapacitorApp.minimizeApp();
		});
		return () => {
			void sub.then((h) => h.remove());
		};
	}, []);

	// Autofill "save login" handoff: the native AutofillService captures each sign-in to a
	// file and launches us. Look on launch and on resume; App opens a prefilled add-login form
	// for each in turn once the vault is unlocked, and says when one is taken. No-op on iOS.
	useEffect(() => {
		const check = () => void saves.refresh();
		check();
		const sub = CapacitorApp.addListener("resume", check);
		return () => {
			void sub.then((h) => h.remove());
		};
	}, [saves]);

	// Auto-lock after the configured inactivity timeout (background time counts as
	// inactivity); honors the "Never" setting. onExternalLock then re-locks the UI.
	useEffect(() => startAutoLock(), []);

	// Run ongoing roster sync while unlocked + enrolled (started on unlock).
	useEffect(() => initRosterSync(), []);
	useEffect(() => endInviteOnLock(), []);
	// And the mailbox, for the same vault (docs/mailbox-service.md).
	useEffect(() => initMailbox(), []);
	// No background scheduler exists on either OS, so backups happen on unlock and on resume.
	useEffect(() => startBackupRuns(), []);

	if (view === "app")
		return (
			<App
				pendingLogin={pendingLogin}
				onPendingLoginTaken={saves.take}
				onPendingLoginDone={saves.done}
				pendingTotp={pendingTotp}
				onPendingTotpTaken={totpTaken}
				preferredLocale={deviceLocale}
			/>
		);
	return (
		<OptionsApp
			onComplete={() => setView("app")}
			mobile
			screen={view === "setup" ? undefined : view}
			preferredLocale={deviceLocale}
		/>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");

// Mobile defaults the auto-lock timeout to "Immediately" (-1) on first run, so the vault
// and autofill both re-lock when you leave the app unless you pick a longer window. Set it
// before the first render so the settings UI and auto-lock read the same value.
void (async () => {
	if ((await mobileStorage.getMeta<number>(PREF_AUTOLOCK_MINUTES)) === undefined) {
		await mobileStorage.setMeta(PREF_AUTOLOCK_MINUTES, -1);
	}
	await Promise.all([resolveAppVersion(), resolveInstallSource()]);
	// Best-effort: detect the device locale before render so the UI loads the right
	// catalog with no English flash. Falls back to navigator.language inside @core.
	deviceLocale = await Device.getLanguageTag()
		.then((r) => r.value)
		.catch(() => undefined);
	// Security keys reach the key through the native plugin; installed before the first render,
	// which reads it. On Android, where Bramble asks for the key's PIN, the screens get a PIN field.
	const securityKeyPin = await installSecurityKeys().catch((e) => {
		console.error("[unlock] security keys unavailable:", e);
		return undefined;
	});
	createRoot(root).render(
		<PlatformProvider platform={{ ...platform, securityKeyPin }}>
			<Root />
		</PlatformProvider>,
	);
	// Hold the native splash (launchAutoHide:false) across the async boot above, then
	// fade it out after the first frame has painted so the app never shows a blank white
	// WebView. No-op in the dev browser. Double-rAF ensures the first render is on screen.
	requestAnimationFrame(() =>
		requestAnimationFrame(() => {
			void SplashScreen.hide({ fadeOutDuration: 200 });
		}),
	);
})();
