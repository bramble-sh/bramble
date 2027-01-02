/// <reference types="chrome" />

import { api } from "../platform-api";
import { sendToOffscreen } from "./offscreen-client";
import { getAutoLockMinutes } from "./prefs";
import {
	armViewCheck,
	clearSession,
	closeVault,
	sessionHydration,
	unlockedVaultIds,
} from "./session";
import { CLOSE_DEBOUNCE_MS } from "./view-lock-windows";

// "Immediate" auto-lock (a timeout < 0): a vault set to it is only unlocked while an extension
// view is open. Each view (popup, pop-out window, options page) holds a runtime port for its
// lifetime; when the last one disconnects we lock those vaults. The extension has no "app
// backgrounded" signal like mobile, so a closed view is the analog. Timed modes (> 0) use the
// alarm in session.ts; "Never" (0) does neither.
//
// A pop-out hands off popup -> detached window, briefly leaving zero views open; the popup's
// port disconnects a beat before the new window connects. armViewGrace() (called when a
// pop-out is requested) keeps the vault unlocked across that gap.
//
// A setup tab on its finished screen ("Vault ready") posts VIEW_FINISHED and stops counting as
// open, or it would hold off the lock until someone closed it. The vault isn't locked there and
// then, so whoever just typed a password isn't asked for it again: the next view to close locks, or
// checkViews when it finds no other view.
//
// A view in a tab that reloads, or goes on to another of Bramble's pages (setup's "Vault ready" to
// Import), closes its port before the new page connects, and a slow machine can take longer than
// the debounce to load it. While that tab is still loading, the lock waits for it, up to
// RELOAD_GRACE_MS; a closed tab or a page that finished loading without a view locks as before.
//
// The ports live in the worker's memory, and a view that closes while the worker is stopped (or in
// the moment before it stops) closes unheard. So checkViews asks the browser which views are on
// screen: at every worker start, before anything is answered, and on an alarm that wakes a worker
// nothing else would (armViewCheck).
const VIEW_PORT = "tp-view"; // must match view-port.ts (page side)
const VIEW_FINISHED = "finished"; // must match view-port.ts (page side)
const POPOUT_GRACE_MS = 8_000; // popup -> detached-window handoff can be slow to reconnect
const RELOAD_GRACE_MS = 8_000;
const RECONNECT_MS = 1_000; // more than a view waits before connecting again (view-port.ts)
const VIEW_PAGES = ["popup.html", "options.html"];

const openViews = new Set<chrome.runtime.Port>();
let graceUntil = 0;
// Tabs whose view closed its port and hasn't come back, with when it went.
const reloadingTabs = new Map<number, number>();
// Tabs on a finished screen: still among the browser's documents, but no longer a view.
const finishedTabs = new Set<number>();
let timer: ReturnType<typeof setTimeout> | undefined;

async function lockEveryVault(): Promise<void> {
	try {
		await clearSession();
	} catch (error) {
		// The VEK store has failed closed; still zeroize the offscreen scratch slot and leave a
		// useful diagnostic because this timer has no response channel to report the failure.
		console.error("[bramble:bg] view-close session cleanup failed", error);
	} finally {
		await sendToOffscreen({ type: "CRYPTO_LOCK" }).catch(() => {});
	}
}

function scheduleCheck(): void {
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => void runCheck(), Math.max(CLOSE_DEBOUNCE_MS, graceUntil - Date.now()));
}

async function runCheck(): Promise<void> {
	timer = undefined;
	if (openViews.size > 0) return; // a view (re)opened before the timer fired
	if (Date.now() < graceUntil) return scheduleCheck(); // still inside a pop-out handoff window
	const due = await openImmediateVaults();
	if (due.length === 0) return;
	if (await aTabIsReloading()) return scheduleCheck();
	if (openViews.size > 0) return; // it connected while we looked
	reloadingTabs.clear();
	await lockVaults(due);
}

/** Only "Immediate" (< 0) locks on close. None open: don't spin the offscreen back up. */
async function openImmediateVaults(): Promise<string[]> {
	await sessionHydration;
	const due: string[] = [];
	for (const id of unlockedVaultIds()) if ((await getAutoLockMinutes(id)) < 0) due.push(id);
	return due;
}

async function lockVaults(due: string[]): Promise<void> {
	if (unlockedVaultIds().every((id) => due.includes(id))) await lockEveryVault();
	else for (const id of due) await closeVault(id);
}

/** Whether the browser shows a view, connected to this worker or not. True where it can't say. A
 * finished one counts until it has connected and said so. */
async function viewOnScreen(): Promise<boolean> {
	try {
		// Safari has no getContexts, but its background is a page, which can list the others.
		const urls = api.runtime.getContexts
			? (await api.runtime.getContexts({}))
					.filter((context) => !finishedTabs.has(context.tabId))
					.map((context) => context.documentUrl)
			: api.extension.getViews().map((view) => view.location.href);
		const pages = VIEW_PAGES.map((page) => api.runtime.getURL(page));
		return urls.some((url) => pages.some((page) => url?.startsWith(page)));
	} catch {
		return true;
	}
}

/** Lock what a close nobody heard left open; while a view is open, set the alarm to look again. */
export async function checkViews(again = false): Promise<void> {
	const due = await openImmediateVaults();
	// A close this worker heard has its own check coming, which knows what it is waiting for.
	if (due.length === 0 || timer) return;
	if (openViews.size > 0 || (await viewOnScreen())) {
		armViewCheck();
		// On screen but not connected yet, it can still close unheard.
		if (openViews.size === 0 && !again) setTimeout(() => void checkViews(true), RECONNECT_MS);
		return;
	}
	if (openViews.size > 0 || timer) return; // it connected while we looked
	await lockVaults(due);
}

async function aTabIsReloading(): Promise<boolean> {
	for (const [tabId, since] of reloadingTabs) {
		const loading =
			Date.now() - since < RELOAD_GRACE_MS &&
			(await api.tabs.get(tabId).then(
				(tab) => tab.status === "loading",
				() => false, // closed
			));
		if (loading) return true;
		reloadingTabs.delete(tabId);
	}
	return false;
}

/** Keep the vault unlocked across a handoff that closes the popup: to a pop-out, whose window
 * connects a beat later, or to a launched tab (`ms`). */
export function armViewGrace(ms = POPOUT_GRACE_MS): void {
	graceUntil = Date.now() + ms;
	// If the popup already closed (its disconnect scheduled a short lock), extend that
	// pending timer over the handoff window.
	if (openViews.size === 0 && timer) scheduleCheck();
}

/** Track extension views and lock on last-close in "Immediate" mode. Call once at startup. */
export function startViewLock(): void {
	api.runtime.onConnect.addListener((port) => {
		if (port.name !== VIEW_PORT) return;
		openViews.add(port);
		const tabId = port.sender?.tab?.id;
		if (tabId !== undefined) {
			reloadingTabs.delete(tabId);
			finishedTabs.delete(tabId);
		}
		if (timer) {
			clearTimeout(timer); // a view is open again: cancel any pending close -> lock
			timer = undefined;
		}
		port.onMessage.addListener((message) => {
			if (message !== VIEW_FINISHED) return;
			openViews.delete(port);
			if (tabId !== undefined) finishedTabs.add(tabId);
		});
		port.onDisconnect.addListener(() => {
			openViews.delete(port);
			if (tabId !== undefined) reloadingTabs.set(tabId, Date.now());
			if (openViews.size === 0) scheduleCheck();
		});
	});
}
