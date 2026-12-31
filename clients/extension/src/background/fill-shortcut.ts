/// <reference types="chrome" />

import { onSafari } from "../browser-name";
import { api } from "../platform-api";
import {
	openTrackedUnlockView,
	parseUnlockView,
	sameUnlockView,
	setUnlockPopupAbandoned,
	type UnlockView,
} from "./popout";
import {
	type AutofillSessionOwner,
	autofillSessionIsCurrent,
	autofillSessionOwner,
	autofillSessionOwnerIsCurrent,
	autofillSessionSnapshot,
} from "./session";
import type { EntryRef } from "./vault-rows";

// The fill shortcut (#215). Only the browser can deliver a command, so pressing it opens the tab it
// was pressed in to one fill, also with "Autofill on web pages" off. In memory and secret-free,
// like the launch grants. The rules that spend one are in autofill-index.ts. See docs/autofill.md.

export const FILL_SHORTCUT_TTL_MS = 30_000;

const grants = new Map<number, { session: number; expiresAt: number }>();

// A press waiting on an unlock (docs/autofill.md, "Pressed while locked"): bound to the page
// document (`intent`) and the unlock view it opened (`view`), in storage.session across restarts.
const PENDING_KEY = "shortcut.pendingFill";

interface PendingShortcutFill {
	intent: string;
	tabId: number;
	view: UnlockView;
}

function pendingFill(value: unknown): PendingShortcutFill | null {
	const p = value as Partial<PendingShortcutFill> | null | undefined;
	const view = parseUnlockView(p?.view);
	if (!p || typeof p.intent !== "string" || typeof p.tabId !== "number" || !view) return null;
	return { intent: p.intent, tabId: p.tabId, view };
}

let waitSeq = 0;

async function readPendingFill(): Promise<PendingShortcutFill | null> {
	const stored = await api.storage.session.get(PENDING_KEY).catch(() => ({}));
	return pendingFill((stored as Record<string, unknown>)[PENDING_KEY]);
}

export async function clearPendingShortcutFill(): Promise<void> {
	waitSeq++;
	await api.storage.session.remove([PENDING_KEY]).catch(() => {});
}

/** Read and remove the waiting press, so whatever happens next it is tried at most once. */
export async function takePendingShortcutFill(): Promise<PendingShortcutFill | null> {
	const pending = await readPendingFill();
	await clearPendingShortcutFill();
	return pending;
}

setUnlockPopupAbandoned(() => void clearPendingShortcutFill());

/** Whether the shortcut was just pressed in this tab, with no vault locked or opened since. */
export function shortcutGrantLive(tabId: number | undefined): boolean {
	if (tabId === undefined) return false;
	const grant = grants.get(tabId);
	if (!grant) return false;
	if (Date.now() >= grant.expiresAt || !autofillSessionIsCurrent(grant.session)) {
		grants.delete(tabId);
		return false;
	}
	return true;
}

export function spendShortcutGrant(tabId: number | undefined): void {
	if (tabId !== undefined) grants.delete(tabId);
}

const filled = new Map<number, { owner: AutofillSessionOwner; entryId: string }>();

/** Remember the login the shortcut just filled in a tab, for the sign-in's next step (#426). Any
 * other fill (`login` null) ends it. */
export function noteShortcutLogin(tabId: number | undefined, login: EntryRef | null): void {
	if (tabId === undefined) return;
	const owner = login && autofillSessionOwner(login.vaultId);
	if (owner) filled.set(tabId, { owner, entryId: login.entryId });
	else filled.delete(tabId);
}

/** The login the shortcut last filled in this tab, while its vault has stayed open. */
export function shortcutLogin(tabId: number | undefined): EntryRef | null {
	const last = tabId === undefined ? undefined : filled.get(tabId);
	return last && autofillSessionOwnerIsCurrent(last.owner)
		? { vaultId: last.owner.vaultId, entryId: last.entryId }
		: null;
}

async function fillFromShortcut(tab: chrome.tabs.Tab | undefined): Promise<void> {
	const queried =
		tab?.id !== undefined
			? undefined
			: (await api.tabs.query({ active: true, lastFocusedWindow: true }))[0];
	const tabId = tab?.id ?? queried?.id;
	if (tabId === undefined) return;
	const session = autofillSessionSnapshot();
	if (!autofillSessionIsCurrent(session)) {
		await waitForUnlock(tabId, tab?.windowId ?? queried?.windowId);
		return;
	}
	void clearPendingShortcutFill();
	grants.set(tabId, { session, expiresAt: Date.now() + FILL_SHORTCUT_TTL_MS });
	// Every frame gets it; the one holding focus answers (content.ts, fillFromShortcut).
	await api.tabs.sendMessage(tabId, { type: "AUTOFILL_SHORTCUT" }).catch(() => {});
}

/** Locked: send the document token and open an unlock view; leave the press waiting only if both
 * succeed (tabs with no content script still get the unlock view, with nothing waiting). */
async function waitForUnlock(tabId: number, windowId: number | undefined): Promise<void> {
	const seq = ++waitSeq;
	const intent = crypto.randomUUID();
	const held = api.tabs
		.sendMessage(tabId, { type: "AUTOFILL_SHORTCUT_PENDING", payload: { intent } })
		.then(
			(res) => (res as { ok?: unknown } | undefined)?.ok === true,
			() => false,
		);
	const view = await openTrackedUnlockView(undefined, { anchorWindowId: windowId });
	if (seq !== waitSeq) return;
	const ok = view !== undefined && (await held);
	if (seq !== waitSeq) return;
	if (!ok || autofillSessionIsCurrent(autofillSessionSnapshot())) {
		await clearPendingShortcutFill();
		return;
	}
	const pending: PendingShortcutFill = { intent, tabId, view };
	await api.storage.session.set({ [PENDING_KEY]: pending }).catch(() => {});
}

/** Resume a locked `fill-login` press once its own unlock view is proven closed and its tab is
 * still active, granting one fill for the document holding `pending.intent`. */
export async function resumePendingShortcutFill(
	pending: PendingShortcutFill | null,
	closed: readonly UnlockView[],
	sessionCurrent: () => boolean,
): Promise<void> {
	if (!pending || !closed.some((view) => sameUnlockView(view, pending.view))) return;
	if (!sessionCurrent()) return;
	const session = autofillSessionSnapshot();
	if (!autofillSessionIsCurrent(session)) return;
	const tab = await api.tabs.get(pending.tabId).catch(() => undefined);
	if (!tab || !sessionCurrent() || !autofillSessionIsCurrent(session)) return;
	if (tab.active === false) return;
	grants.set(pending.tabId, { session, expiresAt: Date.now() + FILL_SHORTCUT_TTL_MS });
	await api.tabs
		.sendMessage(pending.tabId, {
			type: "AUTOFILL_SHORTCUT",
			payload: {
				resumed: true,
				intent: pending.intent,
				...(onSafari() ? { allowUnfocusedTop: true } : {}),
			},
		})
		.catch(() => {});
}

api.commands?.onCommand.addListener((command, tab) => {
	if (command === "fill-login") void fillFromShortcut(tab);
});

api.tabs.onRemoved?.addListener((tabId) => {
	grants.delete(tabId);
	filled.delete(tabId);
	void readPendingFill().then((pending) => {
		if (pending?.tabId === tabId) void clearPendingShortcutFill();
	});
});

// The unlock window closing ends the press waiting on it; on unlock the press is taken first
// (session.ts), so this only clears one the user closed or abandoned.
api.windows.onRemoved?.addListener((windowId) => {
	void readPendingFill().then((pending) => {
		if (pending && sameUnlockView(pending.view, { windowId })) void clearPendingShortcutFill();
	});
});
