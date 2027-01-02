/// <reference types="chrome" />

import { CRYPTO_SESSION_CHANGED } from "@core/adapters/crypto";
import { ownAutoLockKey, PREF_AUTOLOCK_MINUTES } from "@core/vault/auto-lock-minutes";
import { clearHandoffs } from "../files/idb";
import { api } from "../platform-api";
import { isExtensionSender } from "../sender";
import {
	ACTIVE_VAULT_SESSION_KEY,
	CORNER_HANDOFF_KEY,
	LAST_OPENED_VAULT_KEY,
	OPENED_VAULT_KEY,
	POPUP_ROUTE_KEY,
} from "../session-keys";
import { SyncVaultMsgSchema } from "../sync/messages";
import { clearIndex, forgetVault } from "./autofill-index";
import { runDueBackups } from "./backup";
import { CAPTURE_KEY_PREFIX } from "./corner-prompt";
import { retargetLink } from "./desktop-link";
import {
	clearPendingShortcutFill,
	resumePendingShortcutFill,
	takePendingShortcutFill,
} from "./fill-shortcut";
import { flagsHydration } from "./flags";
import { mailboxDriver, retargetMailboxToOpenVault } from "./mailbox";
import { sendToOffscreen } from "./offscreen-client";
import { closeUnlockPopout, POPOUT_HANDOFF_KEY } from "./popout";
import { getAutoLockMinutes } from "./prefs";
import { extensionOnly, type MessageEnvelope, on, onBeforeDispatch, onPrefix } from "./router";
import { maybeStartSync, retargetSync, stopSync } from "./sync";
import * as vekStore from "./vek-store";

const LEGACY_AUTOFILL_INDEX_KEY = "autofill.index";

// One alarm per open vault, so each closes by its own timer: vault:autolock:<id>.
const AUTOLOCK_ALARM_PREFIX = "vault:autolock:";
const autoLockAlarm = (vaultId: string): string => `${AUTOLOCK_ALARM_PREFIX}${vaultId}`;

/** The vault whose auto-lock timer this alarm is, or null for any other alarm. */
export function autoLockAlarmVault(name: string): string | null {
	return name.startsWith(AUTOLOCK_ALARM_PREFIX) ? name.slice(AUTOLOCK_ALARM_PREFIX.length) : null;
}

/** Wakes the worker to look for the views that keep an "Immediate" vault open (view-lock.ts). */
export const VIEW_CHECK_ALARM = "vault:viewcheck";

/** Set it for a minute from now. A view that is open connects again to each new worker, which sets it
 * again, so it only goes off soon after the last view is gone. */
export function armViewCheck(): void {
	void api.alarms.create(VIEW_CHECK_ALARM, { delayInMinutes: 1 });
}

/** Longer than any file operation takes, so plaintext parked this long belongs to none. */
const HANDOFF_STALE_MS = 10 * 60_000;

// Autofill requests must not span a vault-session transition. This state deliberately
// lives only in the background process: a service-worker restart drops pending response
// channels, so persisting it would add state without protecting an in-flight request.
let autofillSessionGeneration = 0;
// Locks and key changes under way: one vault's own, or every vault's (EVERY_VAULT).
const EVERY_VAULT = Symbol("every vault");
type Transitioning = string | typeof EVERY_VAULT;
const transitions = new Map<Transitioning, number>();
let prestartedCryptoLocks = 0;
let autofillSessionTokenSerial = 0;

function nextAutofillSessionToken(): string {
	try {
		return crypto.randomUUID();
	} catch {
		return `autofill-session-${++autofillSessionTokenSerial}`;
	}
}

// Each open vault's session. Its token goes when that vault locks, unlocks or changes key, so work
// begun in one session can't land in the next; another vault's changes don't end it.
const sessionTokens = new Map<string, string>();

function sessionToken(vaultId: string): string {
	let token = sessionTokens.get(vaultId);
	if (token === undefined) {
		token = nextAutofillSessionToken();
		sessionTokens.set(vaultId, token);
	}
	return token;
}

/** The vault/key session that owns decrypted autofill data. */
export type AutofillSessionOwner = Readonly<{
	vaultId: string;
	token: string;
}>;

/** Snapshot used by an autofill request before it awaits hydration or scheduling work. */
export function autofillSessionSnapshot(): number {
	return autofillSessionGeneration;
}

/** True only when no lock transition happened while an autofill request was in flight. */
export function autofillSessionIsStable(generation: number): boolean {
	return !transitions.has(EVERY_VAULT) && generation === autofillSessionGeneration;
}

/** The secret-returning path additionally requires an open vault: any, since a page may draw on each. */
export function autofillSessionIsCurrent(generation: number): boolean {
	return autofillSessionIsStable(generation) && vekStore.openVaultIds().length > 0;
}

/**
 * Capture an open vault's session (the active one's by default) for a decrypted cache or async
 * operation. The token prevents lock/unlock ABA; `vaultId` keeps one vault's cache from being
 * published as another's.
 */
export function autofillSessionOwner(
	vaultId: string | null = getActiveVaultId(),
): AutofillSessionOwner | null {
	if (vaultId === null || !vaultIsOpen(vaultId)) return null;
	if (transitions.has(EVERY_VAULT) || transitions.has(vaultId)) return null;
	return { vaultId, token: sessionToken(vaultId) };
}

/** True only while an owner still names this exact open session of its vault. */
export function autofillSessionOwnerIsCurrent(owner: AutofillSessionOwner): boolean {
	return autofillSessionOwner(owner.vaultId)?.token === owner.token;
}

/** Begin/end are depth-counted because CRYPTO_LOCK and clearSession can nest. */
function beginAutofillLockTransition(of: Transitioning = EVERY_VAULT): void {
	advanceAutofillSession(of);
	transitions.set(of, (transitions.get(of) ?? 0) + 1);
}

function endAutofillLockTransition(of: Transitioning = EVERY_VAULT): void {
	const left = (transitions.get(of) ?? 0) - 1;
	if (left > 0) transitions.set(of, left);
	else transitions.delete(of);
}

/** A lock, an unlock or a new key ends what autofill had under way for that vault. */
function advanceAutofillSession(of: Transitioning): void {
	autofillSessionGeneration++;
	if (of === EVERY_VAULT) sessionTokens.clear();
	else sessionTokens.delete(of);
}

/**
 * One active-vault transition has two consumers: VEK epoch invalidation and autofill ownership.
 * Keep them together and deduplicate on the effective value, because `storage.onChanged` can be
 * delivered after a direct session read has already observed the same write.
 */
function applyActiveVaultTransition(value: unknown): boolean {
	if (!vekStore.applyActiveVaultId(value)) return false;
	// A page's rows start with the active vault's, so a request begun under another is out of date.
	autofillSessionGeneration++;
	const vaultId = vekStore.getActiveVaultId();
	if (vaultId !== null) vekStore.noteUsed(vaultId);
	retargetSync(vekStore.getActiveVaultId());
	void retargetMailboxToOpenVault();
	retargetLink(vekStore.getActiveVaultId());
	// Open already, so no unlock will say so: a page asks again, for its rows to come first.
	if (!vaultLocked()) void broadcastLockState(false, autofillSessionGeneration);
	return true;
}

function autofillGetSessionOwner(vaultId: unknown): MessageEnvelope {
	const owner = autofillSessionOwner(typeof vaultId === "string" ? vaultId : undefined);
	return owner === null
		? { ok: false, error: "unavailable" }
		: { ok: true, data: { vaultId: owner.vaultId, token: owner.token } };
}

// The router awaits background hydration before invoking handlers. Its synchronous pre-dispatch
// hook starts an incoming privileged lock before that await, so continuation revalidation cannot
// slip through a held hydration. The handler consumes this depth in its normal finally block.
onBeforeDispatch((message, sender) => {
	if (message?.type !== "CRYPTO_LOCK" || !isExtensionSender(sender)) {
		return;
	}
	beginAutofillLockTransition();
	vekStore.beginVekMutation();
	prestartedCryptoLocks++;
});

// The shell selects an active vault by writing this session key directly. Treat a
// replacement exactly like an unlock transition: a request authorized for the old
// active vault must not complete under the new one. This listener uses the standard
// storage-wide event (and is exercised by the background harness), not a tab signal.
api.storage.onChanged.addListener((changes, area) => {
	if (area !== "session") return;
	const change = changes[ACTIVE_VAULT_SESSION_KEY];
	if (change && !vekStore.consumeExpectedActiveStorageChange(change)) {
		applyActiveVaultTransition(change.newValue);
	}
});

/** True when the ACTIVE vault has no cached VEK: the lock predicate the singleton services
 * (autofill, corner-prompt, backup, storage-change listeners) mean. Backed by the vek store. */
export function vaultLocked(): boolean {
	return vekStore.activeVaultLocked();
}

/** Whether this vault's key is held, on screen or not. */
export function vaultIsOpen(vaultId: string): boolean {
	return vekStore.unlockedMru().includes(vaultId);
}

/** Whether any vault is open: what the locks that close every vault ask, since one can be open
 * behind the vault on screen. */
export function anyVaultOpen(): boolean {
	return vekStore.unlockedMru().length > 0;
}

/** The active/unlocked vault id (most recently unlocked / explicitly selected), or null. */
export function getActiveVaultId(): string | null {
	return vekStore.getActiveVaultId();
}

/** Refresh the active-vault mirror from session before a lock check that races an unlock. */
export async function refreshActiveVaultId(): Promise<string | null> {
	const stored = await vekStore.readStoredActiveVaultId();
	if (stored !== undefined) applyActiveVaultTransition(stored);
	return vekStore.getActiveVaultId();
}

/** Every currently-unlocked vault id, most recently used first. Used by backup to retry a
 * device-global target's VEK-wrapped creds across resident vaults. */
export function unlockedVaultIds(): string[] {
	return vekStore.unlockedMru();
}

// Await the vek-store rehydration (per-vault VEK map + MRU + active id, rebuilt from
// chrome.storage.session on a service-worker restart) and drop any decrypted index a previous
// build left in session. Awaited (with the index hydration) before any handler runs.
export const sessionHydration = (async () => {
	try {
		await Promise.all([vekStore.vekStoreHydration, flagsHydration]);
		await api.storage.session.remove([LEGACY_AUTOFILL_INDEX_KEY]).catch(() => {});
	} catch (e) {
		console.warn("[bramble:bg] session hydration failed", e);
	}
})();

/** Start an open vault's auto-lock timer again (the active one's by default): it was just used. */
export async function scheduleAutoLock(vaultId: string | null = getActiveVaultId()): Promise<void> {
	if (vaultId === null) return;
	const minutes = await getAutoLockMinutes(vaultId);
	// Locked meanwhile: nothing left to time.
	if (!vaultIsOpen(vaultId)) return;
	vekStore.noteUsed(vaultId);
	// 0 or absent means never auto-lock.
	if (minutes <= 0) {
		if (minutes < 0) armViewCheck();
		void api.alarms.clear(autoLockAlarm(vaultId));
		return;
	}
	void api.alarms.create(autoLockAlarm(vaultId), { delayInMinutes: minutes });
}

/** Local storage changed at `keys`. A new timeout starts the timer again of the vault it is for, or
 * with the device's, of every open one. */
export async function rescheduleAutoLocks(keys: readonly string[]): Promise<void> {
	if (!keys.some((key) => key.startsWith(PREF_AUTOLOCK_MINUTES))) return;
	await sessionHydration;
	const every = keys.includes(PREF_AUTOLOCK_MINUTES);
	// Oldest first: each one goes to the front of the list.
	for (const vaultId of unlockedVaultIds().reverse()) {
		if (every || keys.includes(ownAutoLockKey(vaultId))) await scheduleAutoLock(vaultId);
	}
}

// Cap how long unlock waits for tab lock-state delivery before resuming a pending shortcut fill.
const LOCK_BROADCAST_WAIT_MS = 100;

/** Tell every tab's content script that autofill changed: `locked` when no vault is open, else to
 * ask again. Content scripts aren't trusted contexts, so they can't watch storage.session for the
 * VEK; without this push a page's autofill dropdown keeps showing a stale "Vault locked" after an
 * unlock (and stale matches after a lock).
 * Best-effort per tab; tabs with no content script (chrome://, the store) just reject. */
async function broadcastLockState(
	locked: boolean,
	generation = autofillSessionGeneration,
): Promise<void> {
	try {
		const tabs = await api.tabs.query({});
		if (generation !== autofillSessionGeneration) return;
		const sends: Promise<unknown>[] = [];
		for (const tab of tabs) {
			if (tab.id === undefined) continue;
			sends.push(
				api.tabs
					.sendMessage(tab.id, { type: "VAULT_LOCK_STATE", payload: { locked } })
					.catch(() => {}),
			);
		}
		if (sends.length === 0) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.all(sends),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, LOCK_BROADCAST_WAIT_MS);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	} catch {}
}

/** What the vault on screen left for the next view: a draft on its way to a pop-out, and the
 * popup's route, which carries what was typed in the search box. */
const viewKeys = () => [POPOUT_HANDOFF_KEY, POPUP_ROUTE_KEY];

/** Drop every session item holding a plaintext handoff (corner captures, popout, corner handoff). */
async function removeHandoffKeys(): Promise<void> {
	try {
		const all = await api.storage.session.get(null);
		const toRemove: string[] = [...viewKeys(), CORNER_HANDOFF_KEY];
		for (const key of Object.keys(all)) {
			if (key.startsWith(CAPTURE_KEY_PREFIX)) toRemove.push(key);
		}
		await api.storage.session.remove(toRemove);
	} catch {}
}

/** Walk-away lock: forget EVERY vault's VEK and all session state, and tear down the singleton
 * services. The idle auto-lock alarm, the lock-vault command, OS screen-lock, and view-lock's
 * last-view-close all land here. */
export async function clearSession(): Promise<void> {
	// This is synchronous on entry, before any VEK/session cleanup await. A caller may
	// already have begun a wider CRYPTO_LOCK transition; the counter keeps that safe.
	beginAutofillLockTransition();
	vekStore.beginVekMutation();
	const open = vekStore.unlockedMru();
	try {
		// Content must cancel a pending fill/submit before the VEK/session cleanup awaits.
		// This remains best-effort, but initiating it here closes the timer race locally.
		void broadcastLockState(true, autofillSessionGeneration);
		clearIndex();
		void clearPendingShortcutFill();
		void stopSync();
		mailboxDriver.retarget(null);
		let durableCleanupError: unknown;
		try {
			await vekStore.clearAllVeks();
			// A re-unlock must reopen before it syncs again.
			await api.storage.session.remove(OPENED_VAULT_KEY);
		} catch (error) {
			// The caller must see this failure, but other sensitive session cleanup and the alarm
			// teardown still belong to this lock attempt.
			durableCleanupError = error;
		}
		await removeHandoffKeys();
		// Plaintext parked for an attach or a download in flight: none may outlive the session.
		void clearHandoffs().catch(() => {});
		for (const vaultId of open) void api.alarms.clear(autoLockAlarm(vaultId));
		if (durableCleanupError) throw durableCleanupError;
	} finally {
		endAutofillLockTransition();
	}
}

/** Close one vault and leave the others: its auto-lock timer ran out, or it's being deleted. The last
 * one open closes as any lock does, which also ends what isn't any one vault's. */
export async function closeVault(vaultId: string): Promise<void> {
	const open = unlockedVaultIds();
	if (!open.includes(vaultId)) return;
	await (open.length > 1 ? lockVault(vaultId) : clearSession());
	// The crypto host's scratch slot may hold the key of whichever vault it last worked for.
	await sendToOffscreen({ type: "CRYPTO_LOCK" }).catch(() => {});
}

/** closeVault, with others open. Whatever the active vault ran (sync, the mailbox) stops with it;
 * its id stays, so a view opens on its unlock screen. */
async function lockVault(vaultId: string): Promise<void> {
	beginAutofillLockTransition(vaultId);
	try {
		forgetVault(vaultId);
		if (vekStore.getActiveVaultId() === vaultId) {
			void stopSync();
			mailboxDriver.retarget(null);
		}
		await vekStore.removeVek(vaultId);
		// A re-unlock must reopen before it syncs again.
		if (vekStore.getActiveVaultId() === vaultId) {
			await api.storage.session.remove([OPENED_VAULT_KEY, ...viewKeys()]).catch(() => {});
		}
		void clearHandoffs(HANDOFF_STALE_MS).catch(() => {});
		void api.alarms.clear(autoLockAlarm(vaultId));
		// The others still fill: pages drop this vault's rows and ask again.
		void broadcastLockState(false, autofillSessionGeneration);
	} finally {
		endAutofillLockTransition(vaultId);
	}
}

/**
 * Forward a CRYPTO_* message to the crypto host (sendToOffscreen owns the per-vault key map and
 * does the inject/cache/strip) and run the unlock/lock side effects off the already-stripped
 * result: schedule auto-lock, start the active vault's sync + due backups, broadcast lock state.
 */
async function cryptoHandler(message: any): Promise<MessageEnvelope> {
	const type = message.type as string;
	if (type === "CRYPTO_LOCK") {
		// Invalidate before the crypto host await, not after zeroization has completed.
		if (prestartedCryptoLocks > 0) prestartedCryptoLocks--;
		else beginAutofillLockTransition();
		try {
			const response = await sendToOffscreen(message); // zeroize the scratch slot
			// Every vault, whichever the view that asked shows: Lock never leaves one open behind it.
			await clearSession();
			return response;
		} finally {
			endAutofillLockTransition();
		}
	}
	if (type === "CRYPTO_CLOSE_VAULT") {
		if (typeof message.vaultId !== "string") return { ok: false, error: "no vault to close" };
		await closeVault(message.vaultId);
		return { ok: true, data: null };
	}
	const installsOrReplacesVek = vekStore.replacesVek(type);
	// Apply a just-written active id before capturing the install epoch. A storage event may arrive
	// after this direct read; applyActiveVaultTransition then recognizes the same value and does
	// nothing, rather than invalidating this completed unlock.
	if (installsOrReplacesVek) await refreshActiveVaultId();
	// sendToOffscreen installs a recovered/generated VEK before its own storage await completes.
	// Hold this nested-safe transition across that entire seam.
	const vekEpoch = installsOrReplacesVek ? vekStore.beginVekMutation() : undefined;
	const vaultId = typeof message.vaultId === "string" ? message.vaultId : getActiveVaultId();
	const changing: Transitioning = vaultId ?? EVERY_VAULT;
	if (installsOrReplacesVek) beginAutofillLockTransition(changing);
	try {
		const response = await sendToOffscreen(message, vekEpoch);
		if (installsOrReplacesVek && !vekStore.vekMutationIsCurrent(vekEpoch!)) {
			return { ok: false, error: CRYPTO_SESSION_CHANGED };
		}
		if (response.ok) {
			if (type === "CRYPTO_GENERATE_VEK") {
				await refreshActiveVaultId();
				if (!vekStore.vekMutationIsCurrent(vekEpoch!)) {
					return { ok: false, error: CRYPTO_SESSION_CHANGED };
				}
				advanceAutofillSession(changing);
				await scheduleAutoLock(vaultId);
				if (!vekStore.vekMutationIsCurrent(vekEpoch!)) {
					return { ok: false, error: CRYPTO_SESSION_CHANGED };
				}
				void broadcastLockState(false, autofillSessionGeneration);
			} else if (type === "CRYPTO_UNLOCK_WITH_VEK" || type === "CRYPTO_ROTATE_VEK") {
				// Rollback/recovery unlocks and rotation replace the active VEK in the same
				// cache seam as slot unlocks, so old autofill work cannot cross either.
				await refreshActiveVaultId();
				if (!vekStore.vekMutationIsCurrent(vekEpoch!)) {
					return { ok: false, error: CRYPTO_SESSION_CHANGED };
				}
				advanceAutofillSession(changing);
			} else if (vekStore.unwrapsSlot(type)) {
				// The unwrap reply was stripped to a boolean; true means the VEK was recovered and
				// cached (by sendToOffscreen). Every slot kind counts as an unlock of the active vault.
				if (response.data === true) {
					// The UI writes the active vault id to session right before the unwrap, but the
					// onChanged mirror can still be in flight - and vaultLocked() reads that mirror.
					// Refresh it BEFORE announcing the unlock, or the autofill re-query the broadcast
					// triggers is answered "locked" and the page keeps its "Vault locked" row.
					await refreshActiveVaultId();
					if (!vekStore.vekMutationIsCurrent(vekEpoch!)) {
						return { ok: false, error: CRYPTO_SESSION_CHANGED };
					}
					advanceAutofillSession(changing);
					await scheduleAutoLock(vaultId);
					if (!vekStore.vekMutationIsCurrent(vekEpoch!)) {
						return { ok: false, error: CRYPTO_SESSION_CHANGED };
					}
					const sessionCurrent = () => vekStore.vekMutationIsCurrent(vekEpoch!);
					void runDueBackups(sessionCurrent); // back up any target that's due, now that the VEK is live
					const lockBroadcast = broadcastLockState(false, autofillSessionGeneration);
					// Take the waiting press before closing the unlock view so close listeners cannot
					// race it, and let VAULT_LOCK_STATE land before resuming so it cannot cancel the fill.
					void takePendingShortcutFill().then((pending) =>
						Promise.all([lockBroadcast, closeUnlockPopout(sessionCurrent)]).then(([, closed]) => {
							void resumePendingShortcutFill(pending, closed, sessionCurrent);
						}),
					);
				}
			}
		}
		return response;
	} finally {
		if (installsOrReplacesVek) endAutofillLockTransition(changing);
	}
}

// CRYPTO_* reaches the offscreen crypto host (incl. decryption); only extension
// pages may drive it, never a content script. See docs/sec-audit-7726.md (A3).
onPrefix("CRYPTO_", extensionOnly(cryptoHandler));

// The UI loaded this vault's entries; only now may it sync.
on(
	"VAULT_OPENED",
	extensionOnly(async (message) => {
		const { vaultId } = SyncVaultMsgSchema.parse(message.payload);
		if ((await refreshActiveVaultId()) !== vaultId || vaultLocked()) {
			return { ok: false, error: "not the open vault" };
		}
		await api.storage.session.set({ [OPENED_VAULT_KEY]: vaultId });
		await api.storage.local.set({ [LAST_OPENED_VAULT_KEY]: vaultId }).catch(() => {});
		void maybeStartSync(vekStore.vekMutationSnapshot());
		mailboxDriver.retarget(vaultId);
		return { ok: true };
	}),
);
on(
	"AUTOFILL_GET_SESSION_OWNER",
	extensionOnly(async (message) =>
		autofillGetSessionOwner((message.payload as { vaultId?: unknown } | undefined)?.vaultId),
	),
);
