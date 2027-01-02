import { App, type Platform, PlatformProvider } from "@core/index";
import { createRoot } from "react-dom/client";
import "@core/styles/index.css";
import { extensionAutofill } from "./autofill";
import { extensionClipboard } from "./clipboard";
import { extensionCrypto } from "./crypto";
import { extensionDesktopLink, lendPipeToWorker } from "./desktop-link";
import { extensionFiles } from "./files";
import { followNormalWindowFocus } from "./normal-window";
import { api } from "./platform-api";
import { watchPopoutBounds } from "./popout-bounds";
import { extensionHttp } from "./redirect-target";
import { isExtensionSender } from "./sender";
import { extensionShell } from "./shell";
import { extensionStorage } from "./storage";
import { extensionTarget } from "./target";
import { connectViewPort } from "./view-port";

// Hold a port for this view's lifetime so "Immediate" auto-lock can lock the vault when
// the last extension view closes (background/view-lock.ts). No-op in other auto-lock modes.
connectViewPort();
lendPipeToWorker();

const platform: Platform = {
	target: extensionTarget,
	storage: extensionStorage,
	crypto: extensionCrypto,
	autofill: extensionAutofill,
	shell: extensionShell,
	clipboard: extensionClipboard,
	desktopLink: extensionDesktopLink,
	files: extensionFiles,
	http: extensionHttp,
};

/** Claim this toolbar popup if the background opened it solely to unlock, so it echoes its token
 * back and closes itself on unlock, or reports abandonment on pagehide. */
async function wireUnlockPopup(): Promise<void> {
	const res = (await api.runtime
		.sendMessage({ type: "POPOUT_CLAIM_UNLOCK_POPUP" })
		.catch(() => undefined)) as { ok?: boolean; data?: unknown } | undefined;
	const token = res?.ok && typeof res.data === "string" ? res.data : null;
	if (!token) return;
	api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
		if (
			msg?.type === "POPOUT_CLOSE_UNLOCK_POPUP" &&
			msg.payload?.token === token &&
			isExtensionSender(sender)
		) {
			sendResponse({ ok: true, data: token });
			// Yield one tick so the browser flushes the token reply before tearing down the view.
			window.setTimeout(() => window.close(), 0);
			return false;
		}
	});
	window.addEventListener("pagehide", () => {
		void api.runtime
			.sendMessage({ type: "POPOUT_UNLOCK_POPUP_CLOSED", payload: { token } })
			.catch(() => {});
	});
}

/** Safari's toolbar popover focuses the first button in the DOM ("Open in window") instead of
 * honoring React's mount-time autoFocus; move initial focus onto the password input until the user
 * interacts or focus moves elsewhere. */
function focusSafariUnlockInput(): void {
	let done = false;
	const stop = () => {
		done = true;
		window.removeEventListener("focus", focusPassword);
		document.removeEventListener("pointerdown", stop, true);
		document.removeEventListener("keydown", stop, true);
	};
	const focusPassword = () => {
		if (done) return;
		const field = document.querySelector<HTMLInputElement>('input[type="password"]');
		if (!field) return;
		const active = document.activeElement;
		if (active && active !== document.body && active.tagName !== "BUTTON") {
			stop();
			return;
		}
		window.focus();
		field.focus();
	};
	window.addEventListener("focus", focusPassword);
	document.addEventListener("pointerdown", stop, true);
	document.addEventListener("keydown", stop, true);
	window.setTimeout(focusPassword, 80);
	window.setTimeout(focusPassword, 250);
}

async function boot() {
	const root = document.getElementById("root");
	if (!root) throw new Error("missing #root");

	let initialPath: string | undefined;
	let initialDraft: unknown;
	let initialVaultId: string | undefined;

	let focusLockedSafari = false;

	if (extensionShell.isDetached()) {
		// In the popped-out window the popup.html's fixed 400px height would
		// leave dead space. Let html/body track the window so h-screen fills
		// the chrome window.
		document.documentElement.style.height = "100%";
		document.documentElement.style.width = "100%";
		document.documentElement.style.overflow = "auto";
		document.body.style.height = "100%";
		document.body.style.width = "100%";
		document.body.style.overflow = "auto";
		followNormalWindowFocus();
		if (extensionTarget === "firefox") {
			const send = (type: string) => {
				const payload = { width: window.outerWidth, height: window.outerHeight };
				void api.runtime.sendMessage({ type, payload }).catch(() => {});
			};
			watchPopoutBounds(
				window,
				() => send("POPOUT_BOUNDS_CHANGED"),
				() => send("POPOUT_BOUNDS_SETTLED"),
			);
		}

		// Resume on the route the originating popup was showing, with any
		// half-filled form restored. consumeHandoff is a one-shot read.
		const handoff = await extensionShell.consumeHandoff();
		if (handoff) {
			initialPath = handoff.path;
			initialDraft = handoff.draft;
			initialVaultId = handoff.vaultId;
		} else if (!(await extensionCrypto.isLocked())) {
			// No handoff means this window was RELOADED rather than opened: the boot read already
			// consumed it. Fall back to the persisted route so a reload stays where it was, which
			// is how a window picks up a permission granted during its own lifetime.
			const stored = await extensionShell.restoreRoute?.();
			if (stored) initialPath = stored;
		}
	} else {
		// Normal popup: resume the route from the last close, but only when the session is
		// still unlocked. If locked, boot to "/" so the unlock screen shows (the route
		// guards would bounce a restored deep route there anyway), and close ourselves once
		// unlocked if the background opened this popup solely to unlock.
		if (!(await extensionCrypto.isLocked())) {
			const stored = await extensionShell.restoreRoute?.();
			if (stored) initialPath = stored;
		} else {
			focusLockedSafari = extensionTarget === "safari";
			await wireUnlockPopup();
		}
	}

	createRoot(root).render(
		<PlatformProvider platform={platform}>
			<App initialPath={initialPath} initialDraft={initialDraft} initialVaultId={initialVaultId} />
		</PlatformProvider>,
	);

	if (focusLockedSafari) focusSafariUnlockInput();
}

void boot();
