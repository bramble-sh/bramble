/// <reference types="chrome" />

// Transport-agnostic passkey-provider wiring: the corner-card ceremony, popup unlock,
// vault IO, crypto, and the enabled flag that both delivery paths share. The pure
// handlers (handleCreate/handleGet in ./webauthn-proxy) consume the deps built here.
//
// Two deliveries drive the same deps:
//  - Chrome: chrome.webAuthenticationProxy (./webauthn-proxy-init), with the origin from
//    Chrome's own stamp on each proxied request.
//  - Firefox: a MAIN-world content script (./webauthn-content-transport) that overrides
//    navigator.credentials and forwards, with the origin from the message sender.
// See docs/passkey-provider.md and docs/firefox-port.md.

import type { PasskeyPromptResponse, SavePasskeyPrompt, VaultLabel } from "@core/adapters/autofill";
import type { Entry } from "@core/hooks/useVault";
import { bytesToBase64 } from "@core/util/bytes";
import type { PasskeyPlacement } from "@core/vault/passkey";
import { api } from "../platform-api";
import { keepAwake } from "./event-page-keepalive";
import {
	loadDecryptedEntries,
	passkeyGetAssertion,
	passkeyMakeCredential,
	passkeyPrfEval,
	savePlacement,
} from "./passkey-store";
import { openPopoutAt, openUnlockView } from "./popout";
import { getPasskeyConfirmOncePerUnlock, getPasskeyProviderEnabled } from "./prefs";
import { extensionOnly, on } from "./router";
import { vaultChoice, vaultForNew } from "./save-vault";
import { vaultIsOpen } from "./session";
import {
	type EntryRef,
	listedVaultLabels,
	splitRowId,
	vaultRowId,
	vaultsForPages,
} from "./vault-rows";
import { openVaultIds } from "./vek-store";
import {
	type CardReply,
	type CeremonyFn,
	type CeremonyHost,
	type CeremonyRequest,
	type PasskeyProxyDeps,
	runCreateCeremony,
	runGetCeremony,
} from "./webauthn-proxy";

// One budget for a whole ceremony (cards and unlock together), under the Firefox page's 180 s
// backstop: the page must never give up while a ceremony could still save a passkey.
const CEREMONY_DEADLINE_MS = 150_000;

type PromptReply = CardReply & { dismissed?: boolean };
// In-flight passkey cards keyed by promptId; resolved by PASSKEY_PROMPT_RESPONSE.
const pendingPrompts = new Map<string, (reply: PromptReply) => void>();

const isUnlocked = (vaultId?: string) =>
	vaultId === undefined ? openVaultIds().length > 0 : vaultIsOpen(vaultId);

async function waitForUnlock(timeoutMs: number, vaultId?: string): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (isUnlocked(vaultId)) return true;
		await new Promise((r) => setTimeout(r, 400));
	}
	return isUnlocked(vaultId);
}

/** Every open vault's entries, the one on screen's first, each under its row id; or one vault's. */
async function loadEntries(only?: string): Promise<Entry[]> {
	const vaultIds = only === undefined ? vaultsForPages(await listedVaultLabels()) : [only];
	const read = await Promise.allSettled(
		vaultIds.map(async (vaultId) =>
			(await loadDecryptedEntries(vaultId)).map((entry) => ({
				...entry,
				id: vaultRowId({ vaultId, entryId: entry.id }),
			})),
		),
	);
	const entries = read.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
	// One that can't be read doesn't stand in the way of the others.
	if (entries.length === 0) throw new Error("no open vault could be read");
	return entries.flat();
}

/** The open vault a row id is in. */
function refOf(rowId: string): EntryRef {
	const { vaultId, entryId } = splitRowId(rowId);
	if (vaultId === null) throw new Error("vault locked");
	return { vaultId, entryId };
}

function savePlacementIn(plan: PasskeyPlacement, vaultId?: string): Promise<void> {
	if (plan.kind === "attach") {
		const { vaultId: holder, entryId } = refOf(plan.entryId);
		return savePlacement({ ...plan, entryId }, holder);
	}
	// None named: there is one vault.
	const into = vaultId ?? openVaultIds()[0];
	if (into === undefined || !vaultIsOpen(into)) throw new Error("vault locked");
	return savePlacement(plan, into);
}

// Show one corner card (same placement as save-login) and await the reply; teardown or
// timeout counts as declined.
function showCard(
	tabId: number,
	payload: SavePasskeyPrompt,
	timeoutMs: number,
): Promise<PromptReply> {
	return new Promise((resolve) => {
		pendingPrompts.set(payload.promptId, resolve);
		// Top frame only (where the corner card renders), matching the save-login prompt.
		api.tabs
			.sendMessage(tabId, { type: "CORNER_PROMPT_SHOW", payload }, { frameId: 0 })
			.catch(() => {
				if (pendingPrompts.delete(payload.promptId)) resolve({ approved: false });
			});
		setTimeout(() => {
			if (pendingPrompts.delete(payload.promptId)) resolve({ approved: false });
		}, timeoutMs);
	});
}

async function cardPayload(
	req: CeremonyRequest,
	tabId: number,
	{ existingLogin, candidates, passkeyChoices }: Parameters<CeremonyHost["showCard"]>[0],
): Promise<SavePasskeyPrompt> {
	const labels = await listedVaultLabels();
	const inVault = (rowId: string): { vault?: VaultLabel } => {
		const vault = labels.size > 1 ? labels.get(splitRowId(rowId).vaultId ?? "") : undefined;
		return vault ? { vault } : {};
	};
	const extra: Partial<SavePasskeyPrompt> = {};
	if (existingLogin) {
		extra.existingLoginName = existingLogin.name;
		extra.existingLoginVault = inVault(existingLogin.id).vault;
	} else if (req.kind === "create" && labels.size > 1) {
		const holding = (candidates ?? []).map((c) => refOf(c.id).vaultId);
		Object.assign(extra, vaultChoice(labels, await vaultForNew(labels, tabId, holding)));
	}
	if (candidates) extra.candidates = candidates.map((c) => ({ ...c, ...inVault(c.id) }));
	if (passkeyChoices) {
		extra.passkeyChoices = passkeyChoices.map(({ entryId, ...choice }) => ({
			...choice,
			...inVault(entryId),
		}));
	}
	return {
		kind: "save-passkey",
		promptId: globalThis.crypto.randomUUID(),
		hostname: req.rpId,
		locked: !isUnlocked(),
		intent: req.kind,
		rpId: req.rpId,
		rpName: req.kind === "create" ? req.rpName : undefined,
		// The whole origin: a scheme or port is part of who is asking.
		requester: req.origin,
		userName: req.kind === "create" ? req.userName : undefined,
		...extra,
	};
}

type VerifyOutcome = { verified: boolean; keepWindow: boolean };
// Confirm-it's-you windows awaiting an answer, keyed by a per-request id; PASSKEY_VERIFY_RESULT
// settles them.
const pendingVerifications = new Map<
	string,
	{ vaultId: string; settle: (outcome: VerifyOutcome) => void; requestGone: () => boolean }
>();

// A key tap detaches Chrome's proxy, ending the site's request (docs/passkey-provider.md). The tap
// still verified the user, so that site's next try uses it: once, and only briefly.
const RETRY_GRANT_MS = 60_000;
let retryGrant: { origin: string; rpId: string; vaultId: string; until: number } | null = null;

function takeRetryGrant(req: CeremonyRequest, vaultId: string): boolean {
	if (
		!retryGrant ||
		retryGrant.origin !== req.origin ||
		retryGrant.rpId !== req.rpId ||
		retryGrant.vaultId !== vaultId ||
		Date.now() >= retryGrant.until
	) {
		return false;
	}
	retryGrant = null;
	return true;
}

// Ask the user to confirm it's them in a detached window (that vault's master password or a key), for
// a request that needs verification while the vault is already unlocked. Timeout counts as no.
async function verifyUser(
	req: CeremonyRequest,
	vaultId: string,
	timeoutMs: number,
	requestGone: () => boolean,
): Promise<boolean> {
	if (takeRetryGrant(req, vaultId)) return true;
	const id = globalThis.crypto.randomUUID();
	const answer = new Promise<VerifyOutcome>((resolve) => {
		pendingVerifications.set(id, { vaultId, settle: resolve, requestGone });
		setTimeout(() => {
			if (pendingVerifications.delete(id)) resolve({ verified: false, keepWindow: false });
		}, timeoutMs);
	});
	const windowId = await openPopoutAt(
		`/passkey-verify?${new URLSearchParams({ id, rp: req.rpId, from: req.origin })}`,
		vaultId,
	);
	const { verified, keepWindow } = await answer;
	if (windowId !== undefined && !keepWindow) await api.windows.remove(windowId).catch(() => {});
	return verified;
}

// Only an extension page may answer: content scripts run inside pages we don't control. A yes counts
// for the vault asked about, so one from a window that has moved to another is a no.
on(
	"PASSKEY_VERIFY_RESULT",
	extensionOnly(async (message) => {
		const { id, vaultId, ...answer } = (message.payload ?? {}) as {
			id?: string;
			verified?: boolean;
			vaultId?: string;
		};
		const pending = id ? pendingVerifications.get(id) : undefined;
		let signInAgain = false;
		if (id && pending) {
			pendingVerifications.delete(id);
			const verified = answer.verified === true && vaultId === pending.vaultId;
			signInAgain = verified && pending.requestGone();
			pending.settle({ verified, keepWindow: signInAgain });
		}
		return { ok: true, data: { signInAgain } };
	}),
);

// Open the popup so a user gesture can unlock the vault (or any, when none is named), then wait
// until it is unlocked.
async function ensureUnlocked(timeoutMs: number, vaultId?: string): Promise<boolean> {
	if (isUnlocked(vaultId)) return true;
	const unlockWindowId = await openUnlockView(vaultId);
	const ok = await waitForUnlock(timeoutMs, vaultId);
	// Close the unlock window once we're in, so it doesn't sit on top of the page's corner
	// prompt (the passkey picker / confirmation that runs next).
	if (ok && unlockWindowId !== undefined) {
		await api.windows.remove(unlockWindowId).catch(() => {});
	}
	return ok;
}

// The corner card has one slot, so a second concurrent ceremony is declined rather than allowed
// to replace the first's card (which then could only auto-decline at its deadline).
let ceremonyInProgress = false;

/** The corner-card ceremony, shown in `tabId`: the tab its transport bound the request to. */
function cornerCeremonyForTab(tabId: number, requestGone: () => boolean): CeremonyFn {
	return async (req) => {
		if (ceremonyInProgress) return { approved: false };
		ceremonyInProgress = true;
		// The site's request ends with the worker, and so would the answer to its card.
		const settled = keepAwake();
		try {
			const deadline = Date.now() + CEREMONY_DEADLINE_MS;
			const remaining = () => Math.max(0, deadline - Date.now());
			// Snapshot the lock state up front so the ceremony's locked-branch UX (confirm card
			// then unlock) is decided once, not re-read mid-flow.
			const startedLocked = !isUnlocked();
			let dismissed = false;
			let verifiedIn: string | undefined;
			/** The vault an entry or new login is in; the open one when neither is named. */
			const vaultAt: (where: { entryId?: string; vaultId?: string }) => string | undefined = ({
				entryId,
				vaultId,
			}) => (entryId === undefined ? vaultId : refOf(entryId).vaultId) ?? openVaultIds()[0];
			const host: CeremonyHost = {
				isLocked: () => startedLocked,
				isOpen: vaultIsOpen,
				severalOpen: () => openVaultIds().length > 1,
				ensureUnlocked: async (vaultId) => {
					const opened = await ensureUnlocked(remaining(), vaultId);
					if (opened) verifiedIn = vaultId ?? openVaultIds()[0];
					return opened;
				},
				unlockVerifies: (where) => getPasskeyConfirmOncePerUnlock(vaultAt(where)),
				verifyUser: (where) => {
					verifiedIn = vaultAt(where);
					if (verifiedIn === undefined) throw new Error("vault locked");
					return verifyUser(req, verifiedIn, remaining(), requestGone);
				},
				loadEntries,
				showCard: async (opts) => {
					const reply = await showCard(tabId, await cardPayload(req, tabId, opts), remaining());
					dismissed = !!reply.dismissed;
					return reply;
				},
			};
			const decision = await (req.kind === "create"
				? runCreateCeremony(req, host)
				: runGetCeremony(req, host));
			if (!decision.approved && dismissed) return { approved: false, passthrough: true };
			if (decision.approved && decision.userVerified && verifiedIn && requestGone()) {
				retryGrant = {
					origin: req.origin,
					rpId: req.rpId,
					vaultId: verifiedIn,
					until: Date.now() + RETRY_GRANT_MS,
				};
			}
			return decision;
		} finally {
			settled();
			ceremonyInProgress = false;
		}
	};
}

async function sha256Base64(bytes: Uint8Array): Promise<string> {
	// Copy into a fresh ArrayBuffer-backed view so the type is a plain BufferSource.
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
	return bytesToBase64(new Uint8Array(digest));
}

/** Deps for the pure handlers, with the ceremony's card bound to `tabId`. `requestGone`: the site's request has already ended. */
export function depsForTab(
	tabId: number,
	requestGone: () => boolean = () => false,
): PasskeyProxyDeps {
	return {
		crypto: { passkeyMakeCredential, passkeyGetAssertion, passkeyPrfEval },
		loadEntries,
		savePlacement: savePlacementIn,
		ceremony: cornerCeremonyForTab(tabId, requestGone),
		sha256: sha256Base64,
		now: () => Date.now(),
		// Confirm the save in any open extension page (the popup is open during Unlock & Save).
		onSaved: (info) => {
			void api.runtime.sendMessage({ type: "PASSKEY_SAVED", payload: info }).catch(() => {});
		},
	};
}

// ---- enabled flag (shared by both deliveries) ----

// Off by default: on Chrome attaching the proxy intercepts ALL browser WebAuthn; on
// Firefox the MAIN-world override is always injected, so this flag is what makes it
// pass through to the native authenticator when the user hasn't opted in.
let providerEnabled = false;
export function isProviderEnabled(): boolean {
	return providerEnabled;
}

// Set once the user has toggled explicitly, so a slower startup read cannot overwrite the newer
// choice. Belt and braces alongside folding the load into `hydrated`: this holds even if some
// future caller reads the pref off the hydration path.
let flagSetExplicitly = false;

/** Load the persisted pref into the in-memory flag (called once at startup). */
export async function loadProviderEnabled(): Promise<void> {
	const stored = await getPasskeyProviderEnabled();
	if (!flagSetExplicitly) providerEnabled = stored;
}

// The delivery-specific side effect of toggling (Chrome: attach/detach; Firefox: none).
type ApplyHook = (enabled: boolean) => Promise<void>;
let applyHook: ApplyHook = async () => {};
export function setProviderApplyHook(fn: ApplyHook): void {
	applyHook = fn;
}

on("PASSKEY_PROMPT_RESPONSE", async (message) => {
	const { promptId, approved, choice, vaultId } = (message.payload ?? {}) as PasskeyPromptResponse;
	const resolve = pendingPrompts.get(promptId);
	if (resolve) {
		pendingPrompts.delete(promptId);
		// The answer comes from a page: the vault has to be one the card could have shown.
		const listed = vaultId === undefined || (await listedVaultLabels()).has(vaultId);
		if (listed) resolve({ approved: !!approved, choice, vaultId, dismissed: !approved });
		else resolve({ approved: false });
	}
	return { ok: true, data: null };
});

// Settings toggle: persist happens in usePrefs; this applies it live. The flag gates
// both deliveries; the hook does the Chrome-only attach/detach.
on(
	"PASSKEY_PROVIDER_SET_ENABLED",
	extensionOnly(async (message) => {
		const { enabled } = (message.payload ?? {}) as { enabled?: boolean };
		const previous = providerEnabled;
		providerEnabled = !!enabled;
		flagSetExplicitly = true;
		try {
			await applyHook(!!enabled);
		} catch (e) {
			// Chrome's attach() can fail outright when another extension holds the proxy. Restore the
			// old value rather than reordering the assignment, because Firefox's hook is a no-op and
			// the flag alone is what gates its transport there.
			providerEnabled = previous;
			throw e;
		}
		return { ok: true, data: null };
	}),
);
