/// <reference types="chrome" />

import { api } from "../platform-api";
import { pickFromOpenDesktop } from "./desktop-link";
import { openUnlockView } from "./popout";
import { whenReady } from "./router";
import {
	type AutofillSessionOwner,
	autofillSessionIsCurrent,
	autofillSessionIsStable,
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
	const origin =
		tab?.id === undefined
			? (await api.tabs.query({ active: true, lastFocusedWindow: true }))[0]
			: tab;
	if (origin?.id === undefined) return;
	const tabId = origin.id;
	// A command can wake a worker before it has restored the browser's own sessions.
	await whenReady();
	const session = autofillSessionSnapshot();
	if (!autofillSessionIsCurrent(session)) {
		if (
			origin.url &&
			autofillSessionIsStable(session) &&
			(await pickFromOpenDesktop(tabId, origin.url, () => autofillSessionIsStable(session)))
		)
			return;
		await openUnlockView(undefined, "fill");
		return;
	}
	grants.set(tabId, { session, expiresAt: Date.now() + FILL_SHORTCUT_TTL_MS });
	// Every frame gets it; the one holding focus answers (content.ts, fillFromShortcut).
	await api.tabs.sendMessage(tabId, { type: "AUTOFILL_SHORTCUT" }).catch(() => {});
}

api.commands?.onCommand.addListener((command, tab) => {
	if (command === "fill-login") void fillFromShortcut(tab);
});

api.tabs.onRemoved?.addListener((tabId) => {
	grants.delete(tabId);
	filled.delete(tabId);
});
