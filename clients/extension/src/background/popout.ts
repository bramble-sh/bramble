/// <reference types="chrome" />

import { flagValue } from "@core/dev-flags";
import { parseRegistry, VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { runsOnWebKit } from "../browser-name";
import { lastNormalWindow } from "../normal-window";
import { api } from "../platform-api";
import { isExtensionSender } from "../sender";
import {
	ACTIVE_VAULT_SESSION_KEY,
	CORNER_HANDOFF_KEY,
	LAST_OPENED_VAULT_KEY,
	POPOUT_ANCHOR_KEY,
} from "../session-keys";
import { extensionStorage } from "../storage";
import { extensionTarget } from "../target";
import { linkIsHeld } from "./desktop-link";
import { getAutoLockMinutes } from "./prefs";
import { extensionOnly, type MessageEnvelope, on } from "./router";
import { splitRowId } from "./vault-rows";
import { getActiveVaultId, openVaultIds, resolveActiveVaultId } from "./vek-store";
import { armViewGrace } from "./view-lock";

// In-memory only: a draft can hold a plaintext password, never persist to local.
export const POPOUT_HANDOFF_KEY = "popout.handoff";
// Id of the detached window we opened, so a later request focuses it instead of duplicating.
// storage.session (not local) survives a service-worker restart but clears on browser restart,
// which matches the lifetime of a chrome window id.
const POPOUT_WINDOW_KEY = "popout.windowId";
// Id of a pop-out opened solely to unlock (the picker's "Vault locked" row). It is a step in the
// page's fill flow, not a place the user asked to be, so it closes itself once the vault unlocks.
const POPOUT_UNLOCK_WINDOW_KEY = "popout.unlockWindowId";
// The pop-out's last size and the bounds a normal window had then (see restoreNormalBounds). In
// local, not session: after a quit, the next launch's first window opens at the saved size too.
const POPOUT_RESTORE_KEY = "popout.restoreBounds";

type Size = { width: number; height: number };
type Restore = {
	popout: Size;
	normal: { left?: number; top?: number; width?: number; height?: number; maximized: boolean };
};

/** Make the last opened vault the active one, so a view opened to unlock boots on its unlock
 * screen instead of the picker. Leaves an existing selection alone and skips a deleted vault. */
async function targetLastOpenedVault(): Promise<void> {
	try {
		if ((await resolveActiveVaultId()) !== null) return;
		const id = await extensionStorage.getMeta(LAST_OPENED_VAULT_KEY);
		if (typeof id !== "string") return;
		const reg = parseRegistry(await extensionStorage.getMeta(VAULT_REGISTRY_KEY));
		if (reg.vaults.some((v) => v.id === id)) {
			await api.storage.session.set({ [ACTIVE_VAULT_SESSION_KEY]: id });
		}
	} catch {}
}

/** The tracked pop-out window, if it is still open. Undefined when there is none: the id was
 * never stored, or the window was closed while the worker slept (windows.get rejects). */
async function trackedPopout(): Promise<chrome.windows.Window | undefined> {
	const stored = await api.storage.session.get(POPOUT_WINDOW_KEY);
	const id = stored[POPOUT_WINDOW_KEY];
	if (typeof id !== "number") return undefined;
	const win = await api.windows.get(id).catch(() => undefined);
	return win?.id === undefined ? undefined : win;
}

/** Ask the open pop-out to show the handed-over route. False when it declines (it holds a form,
 * or is on another vault) or doesn't answer. */
async function reusePopout(windowId: number, handoff: { path?: string }): Promise<boolean> {
	if (handoff.path === undefined) return false;
	const res = (await api.runtime
		.sendMessage({ type: "POPOUT_REUSE", payload: { windowId, handoff } })
		.catch(() => undefined)) as { data?: unknown } | undefined;
	return res?.data === true;
}

const WIDTH = 500;
const HEIGHT = 600;
const CHROME_INSET = 80;

/** Create the pop-out window, anchored beside `anchor` when the position is usable. Chrome rejects
 *  bounds that fall (mostly) off-screen, which used to take the whole pop-out down with them - so a
 *  rejected position (or no anchor) falls back to letting the browser place the window. */
async function createPopoutWindow(
	anchor?: chrome.windows.Window,
	browserUnlock = false,
): Promise<chrome.windows.Window | undefined> {
	const url = api.runtime.getURL(`popup.html?detached=1${browserUnlock ? "&browserUnlock=1" : ""}`);
	const base = { url, type: "popup" as const, focused: true, width: WIDTH, height: HEIGHT };
	if (!anchor) return api.windows.create(base).catch(() => undefined);
	const top = (anchor.top ?? 0) + CHROME_INSET;
	const left = (anchor.left ?? 0) + (anchor.width ?? WIDTH) - WIDTH;
	const created = await api.windows.create({ ...base, top, left }).catch(() => undefined);
	if (!created) return api.windows.create(base).catch(() => undefined);
	if (created.id !== undefined) {
		// Re-assert the bounds: some platforms ignore them on create.
		await api.windows
			.update(created.id, { state: "normal", width: WIDTH, height: HEIGHT, top, left })
			.catch(() => undefined);
	}
	return created;
}

/** Search shows a pop-out as one of its tabs, where its own passkey handling refuses anything but a
 *  website, so a key can't unlock there. Its toolbar popup can (#364). */
function unlocksInToolbarPopup(): boolean {
	return extensionTarget === "chromium" && runsOnWebKit();
}

/** Open the toolbar popup (Chrome 127+). False where the browser can't. */
async function openToolbarPopup(): Promise<boolean> {
	try {
		const openPopup = (api.action as { openPopup?: () => Promise<void> }).openPopup;
		if (typeof openPopup === "function") {
			await openPopup.call(api.action);
			return true;
		}
	} catch {}
	return false;
}

/** Open a view to unlock in, on `vaultId` or the last opened vault. Returns the detached window's
 *  id, or undefined for the toolbar popup, which dismisses itself. */
export async function openUnlockView(
	vaultId?: string,
	reason: "browser" | "fill" = "browser",
): Promise<number | undefined> {
	// A passkey or a save needs this browser's vault even when the desktop can already fill.
	const browserUnlock = reason === "browser" && flagValue("severalVaults");
	const preferWindow = browserUnlock && linkIsHeld() && !unlocksInToolbarPopup();
	if (vaultId === undefined) await targetLastOpenedVault();
	else await api.storage.session.set({ [ACTIVE_VAULT_SESSION_KEY]: vaultId }).catch(() => {});
	if (preferWindow) {
		const view = await createPopoutWindow(undefined, true);
		if (view) return view.id;
	}
	if (await openToolbarPopup()) return undefined;
	return (await createPopoutWindow(undefined, browserUnlock))?.id;
}

/** Open a detached window on app route `path`, in `vaultId` or the vault on screen (via the boot
 * handoff); returns its window id. */
export async function openPopoutAt(path: string, vaultId?: string): Promise<number | undefined> {
	await api.storage.session.set({
		[POPOUT_HANDOFF_KEY]: { path, ...(vaultId ? { vaultId } : {}) },
	});
	return (await createPopoutWindow())?.id;
}

/** A page row's "Open in Bramble": its entry, in the vault it is in. The page names the row, and never
 * a route of its choosing. */
async function entryHandoff(rowId: string): Promise<{ path: string; vaultId?: string }> {
	const { vaultId, entryId } = splitRowId(rowId);
	const inVault = vaultId ?? openVaultIds()[0] ?? (await resolveActiveVaultId());
	return {
		path: `/vault/${encodeURIComponent(entryId)}`,
		...(inVault ? { vaultId: inVault } : {}),
	};
}

async function popoutOpen(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	// The popup closes as the detached window takes focus; hold "Immediate" auto-lock across
	// that gap so popping out doesn't lock the vault out from under the new window.
	armViewGrace();

	const payload = message.payload as
		| {
				handoff?: { draft?: unknown; path?: string; vaultId?: string };
				reason?: string;
				entryId?: unknown;
		  }
		| undefined;
	// Only the app's own pages hand over a route: a page must not steer the window to one of its
	// choosing. It names a reason, as the dropdown's "new login" row does; that form reads the site
	// from the tab behind it (#213).
	const newLogin = payload?.reason === "new-login";
	let handoff = isExtensionSender(sender) ? payload?.handoff : undefined;
	if (newLogin) handoff = { path: "/vault/new/login" };
	else if (payload?.reason === "entry" && typeof payload.entryId === "string") {
		handoff = await entryHandoff(payload.entryId);
	}
	const unlock = payload?.reason === "unlock";
	if (unlock && unlocksInToolbarPopup()) {
		await targetLastOpenedVault();
		if (await openToolbarPopup()) return { ok: true };
	}
	// Single instance: reuse an already-open pop-out instead of spawning a duplicate. A request
	// carrying an in-flight draft is the exception - the open window consumed its boot handoff
	// once, so reusing it would silently drop the new draft (which can hold a plaintext
	// password). A route moves the open window there, if it agrees; else a new window opens.
	if (!newLogin && handoff?.draft === undefined) {
		const open = await trackedPopout();
		if (open?.id !== undefined && (!handoff || (await reusePopout(open.id, handoff)))) {
			const update: chrome.windows.UpdateInfo = { focused: true };
			if (open.state === "minimized") update.state = "normal"; // un-minimize; leave other states
			await api.windows.update(open.id, update).catch(() => undefined);
			return { ok: true };
		}
	}
	if (unlock) await targetLastOpenedVault();

	// Stash the handoff before creating the window so the new window's boot read sees it.
	if (handoff) {
		await api.storage.session.set({ [POPOUT_HANDOFF_KEY]: handoff });
	} else {
		await api.storage.session.remove([POPOUT_HANDOFF_KEY]);
	}
	// Prefer the sender's window so the pop-out lands next to the active tab.
	let anchor: chrome.windows.Window | undefined;
	if (sender.tab?.windowId !== undefined) {
		anchor = await api.windows.get(sender.tab.windowId).catch(() => undefined);
	}
	if (!anchor) {
		anchor = await api.windows.getCurrent().catch(() => undefined);
	}
	const browserUnlock =
		flagValue("severalVaults") && !!handoff?.vaultId && !openVaultIds().includes(handoff.vaultId);
	const created = await createPopoutWindow(anchor, browserUnlock);
	if (created?.id !== undefined) {
		// Track this window so the next pop-out request focuses it rather than duplicating.
		await api.storage.session.set({ [POPOUT_WINDOW_KEY]: created.id });
		if (anchor?.id !== undefined) await api.storage.session.set({ [POPOUT_ANCHOR_KEY]: anchor.id });
		// An unlock-only pop-out closes itself once the vault opens (see closeUnlockPopout).
		if (unlock) {
			await api.storage.session.set({ [POPOUT_UNLOCK_WINDOW_KEY]: created.id });
		}
	}
	return { ok: true };
}

/**
 * Close the pop-out that was opened just to unlock, now that the vault is open: the user asked to
 * fill a form, so the window has done its job and would otherwise sit over the page. No-op for a
 * pop-out the user opened themselves. Two cases keep it open: "Immediate" auto-lock, where closing
 * the last view would re-lock the vault we just unlocked (see view-lock.ts), and a parked corner
 * capture for a vault that is open now, which the view still has to flush (and confirm) first.
 */
// `sessionCurrent` is required, not defaulted: a default of "always current" would silently
// disarm the staleness check for any future caller that forgot to pass one.
export async function closeUnlockPopout(sessionCurrent: () => boolean): Promise<void> {
	try {
		if (!sessionCurrent()) return;
		const stored = await api.storage.session.get(POPOUT_UNLOCK_WINDOW_KEY);
		if (!sessionCurrent()) return;
		const id = stored[POPOUT_UNLOCK_WINDOW_KEY];
		if (typeof id !== "number") return;
		await api.storage.session.remove([POPOUT_UNLOCK_WINDOW_KEY]);
		if ((await getAutoLockMinutes(getActiveVaultId())) < 0) return;
		if (!sessionCurrent()) return;
		const parked = await api.storage.session.get(CORNER_HANDOFF_KEY);
		if (!sessionCurrent()) return;
		const forVault = (parked[CORNER_HANDOFF_KEY] as { vaultId?: string } | undefined)?.vaultId;
		if (forVault && openVaultIds().includes(forVault)) return;
		await api.windows.remove(id).catch(() => undefined);
		// It was the tracked pop-out too; drop that so the next request opens a fresh window.
		const win = await api.storage.session.get(POPOUT_WINDOW_KEY);
		if (win[POPOUT_WINDOW_KEY] === id) await api.storage.session.remove([POPOUT_WINDOW_KEY]);
	} catch {}
}

async function popoutConsumeHandoff(): Promise<MessageEnvelope> {
	// Read-and-delete one-shot: reloading the window must not re-seed a stale draft.
	let handoff: unknown = null;
	try {
		const r = await api.storage.session.get(POPOUT_HANDOFF_KEY);
		handoff = r[POPOUT_HANDOFF_KEY] ?? null;
		await api.storage.session.remove([POPOUT_HANDOFF_KEY]);
	} catch {}
	return { ok: true, data: handoff };
}

/** The pop-out's size, as both of its bounds messages carry it. */
function sizeOf(payload: unknown): Size | undefined {
	const { width, height } = (payload ?? {}) as { width?: unknown; height?: unknown };
	return typeof width === "number" && typeof height === "number" ? { width, height } : undefined;
}

/**
 * Firefox keeps one saved size and position for all of its windows, and the pop-out overwrites
 * them each time it moves or resizes (#225). Setting a normal window to the bounds it already has
 * makes Firefox save that window's again, and nothing moves on screen. The pop-out asks for this
 * once its own bounds settle (popout-bounds.ts).
 */
async function popoutBoundsSettled(
	message: { payload?: unknown },
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	if (!isExtensionSender(sender)) return { ok: false, error: "forbidden" };
	const win = await lastNormalWindow();
	if (win?.id === undefined || win.state !== "normal") return { ok: true };
	// A window at the pop-out's size opened at Firefox's saved bounds and may be getting its own put
	// back right now: re-saving the bounds just read would undo that.
	const size = sizeOf(message.payload);
	if (size && atSize(win, size)) {
		await restoreNormalBounds(win);
		return { ok: true };
	}
	const { left, top, width, height } = win;
	await api.windows.update(win.id, { left, top, width, height }).catch(() => undefined);
	return { ok: true };
}

/** Settling comes too late when the normal window closes first, or is maximized: Firefox can only
 * re-save a maximized window by restoring it. So each change notes the pop-out's size, and the
 * normal window's bounds while there is one, for restoreNormalBounds. */
async function popoutBoundsChanged(
	message: { payload?: unknown },
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	if (!isExtensionSender(sender)) return { ok: false, error: "forbidden" };
	const popout = sizeOf(message.payload);
	if (!popout) return { ok: false, error: "needs a width and height" };
	const win = await lastNormalWindow();
	const normal =
		win?.state === "normal" || win?.state === "maximized"
			? {
					left: win.left,
					top: win.top,
					width: win.width,
					height: win.height,
					maximized: win.state === "maximized",
				}
			: (await readRestore())?.normal;
	if (normal) {
		const restore: Restore = { popout, normal };
		await api.storage.local.set({ [POPOUT_RESTORE_KEY]: restore });
	}
	return { ok: true };
}

/** The stored record, if every part of it is a window's: these bounds are given to one. */
async function readRestore(): Promise<Restore | undefined> {
	const stored = await api.storage.local.get(POPOUT_RESTORE_KEY).catch(() => ({}));
	const { popout, normal } = ((stored as Record<string, unknown>)[POPOUT_RESTORE_KEY] ??
		{}) as Partial<Record<"popout" | "normal", unknown>>;
	const size = sizeOf(popout);
	const { left, top, width, height, maximized } = (normal ?? {}) as Record<string, unknown>;
	if (!size || !within(left, -MOST_PX) || !within(top, -MOST_PX)) return undefined;
	if (!within(width, LEAST_SIDE_PX) || !within(height, LEAST_SIDE_PX)) return undefined;
	return { popout: size, normal: { left, top, width, height, maximized: maximized === true } };
}

/** Past any arrangement of screens, and under any window a browser opens. */
const MOST_PX = 50_000;
const LEAST_SIDE_PX = 100;
const within = (value: unknown, least: number): value is number =>
	typeof value === "number" && value >= least && value <= MOST_PX;

/** With slack for rounding at fractional display scales. */
function atSize(win: chrome.windows.Window, { width, height }: Size): boolean {
	return Math.abs((win.width ?? 0) - width) <= 2 && Math.abs((win.height ?? 0) - height) <= 2;
}

/** A normal window opening at the pop-out's size got it from Firefox's saved bounds: give it the
 * normal window's back, which Firefox then saves in turn. */
async function restoreNormalBounds(win: chrome.windows.Window): Promise<void> {
	if (win.type !== "normal" || win.id === undefined) return;
	const restore = await readRestore();
	if (!restore || !atSize(win, restore.popout)) return;
	await api.storage.local.remove(POPOUT_RESTORE_KEY);
	const { maximized, ...bounds } = restore.normal;
	await api.windows
		.update(win.id, maximized ? { state: "maximized" } : bounds)
		.catch(() => undefined);
}

on("POPOUT_OPEN", popoutOpen);
on("POPOUT_BOUNDS_CHANGED", popoutBoundsChanged);
on("POPOUT_BOUNDS_SETTLED", popoutBoundsSettled);
on("POPOUT_CONSUME_HANDOFF", extensionOnly(popoutConsumeHandoff));
// Only Firefox's pop-out reports its bounds, so Chrome needn't wake for every new window.
if (extensionTarget === "firefox") {
	api.windows.onCreated.addListener((win) => void restoreNormalBounds(win));
	api.runtime.onStartup.addListener(async () => {
		for (const win of await api.windows.getAll().catch(() => [])) await restoreNormalBounds(win);
	});
}
