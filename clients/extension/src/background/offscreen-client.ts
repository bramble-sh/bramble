/// <reference types="chrome" />

import { CRYPTO_SESSION_CHANGED } from "@core/adapters/crypto";
import type { HostResponse, SyncBridge } from "../offscreen-core";
import { api } from "../platform-api";
import * as vekStore from "./vek-store";

const OFFSCREEN_URL = "offscreen.html";

// Chrome's MV3 background is a service worker with no DOM, so the crypto + sync host
// runs in a separate offscreen document reached via runtime messaging. Firefox has
// no chrome.offscreen; its background is an event page with a DOM, so the same host
// (./offscreen-core) runs in-process here instead.
export const useOffscreenDoc = typeof api.offscreen !== "undefined";

// Register synchronously, but do not load the host until a message needs it.
let inProcessSyncBridge: SyncBridge | null = null;
export function setInProcessSyncBridge(bridge: SyncBridge): void {
	inProcessSyncBridge = bridge;
}

// A single in-flight createDocument, so concurrent callers (e.g. the mount probe and
// the first crypto op) don't both call createDocument and race the "Only a single
// offscreen document may be created" error.
let creating: Promise<void> | null = null;

/** Create the offscreen crypto document if absent (Chrome only); no-op on Firefox. */
export async function ensureOffscreen(): Promise<void> {
	if (!useOffscreenDoc) return;
	if (await api.offscreen.hasDocument?.()) return;
	if (!creating) {
		// WebKit browsers that run Chrome extensions can ship chrome.offscreen without its Reason
		// enum (#255). Chrome's values are the names themselves, so those stand in.
		const reasons = (["WORKERS", "CLIPBOARD", "WEB_RTC"] as const).map(
			(r) => api.offscreen.Reason?.[r] ?? r,
		) as chrome.offscreen.Reason[];
		creating = api.offscreen
			.createDocument({
				url: OFFSCREEN_URL,
				reasons,
				justification:
					"Hosts the Vault WASM crypto module, clears the clipboard after a copy, and runs the WebRTC sync transport.",
			})
			.then(() => {})
			.catch((e: unknown) => {
				// A concurrent caller already created it: treat as success, not a hang.
				if (!String(e).includes("Only a single offscreen document")) throw e;
			})
			.finally(() => {
				creating = null;
			});
	}
	await creating;
}

// Firefox's background module graph currently evaluates synchronously before any event can
// reach deliver (there is no top-level await under src). Keep that invariant: it guarantees
// sync.ts registers the bridge before this lazy import's first continuation runs.
let loadingInProcessHost: Promise<typeof import("../offscreen-core")> | null = null;
function loadInProcessHost(): Promise<typeof import("../offscreen-core")> {
	if (!loadingInProcessHost) {
		loadingInProcessHost = import("../offscreen-core")
			.then((host) => {
				if (!inProcessSyncBridge) throw new Error("sync bridge not registered");
				host.setSyncBridge(inProcessSyncBridge);
				return host;
			})
			.catch((e) => {
				// Don't cache the failure. A transient chunk-load error, or an op that reached
				// here before sync.ts registered the bridge, must stay retryable rather than
				// reject every later CRYPTO_*/SYNC_* op for the life of the event page.
				loadingInProcessHost = null;
				throw e;
			});
	}
	return loadingInProcessHost;
}

// Deliver one message to the host: the offscreen document on Chrome (via runtime
// messaging), in-process on Firefox.
//
// offscreen-core (WASM loader, roster-sync, peer sessions) is imported lazily so
// the Chromium service worker never parses it: on Chrome this function always
// takes the sendMessage branch. The dynamic import becomes a separate chunk that
// only the Firefox event-page build loads. Static import here would put ~all of
// the sync transport into every SW cold wake (each AUTOFILL_QUERY wakes the SW).
async function deliver(message: Record<string, unknown>): Promise<HostResponse> {
	if (useOffscreenDoc) {
		const response = (await api.runtime.sendMessage({ ...message, target: "offscreen" })) as
			| HostResponse
			| undefined;
		return response ?? { ok: false, error: "no response from offscreen" };
	}
	const { handleHostMessage } = await loadInProcessHost();
	return handleHostMessage(message.type as string, message.payload);
}

/** Installs a vault's VEK by calling `setVek`, with whatever has to happen around it
 * (background.ts wires it). `previous` is the VEK loaded now, if any. Throwing before setVek
 * refuses the install; what setVek answers or throws passes through. */
export type VekInstaller = (
	vaultId: string,
	previous: string | null,
	next: string,
	setVek: () => Promise<boolean>,
) => Promise<boolean>;

let vekInstaller: VekInstaller = (_vaultId, _previous, _next, setVek) => setVek();
export function setVekInstaller(installer: VekInstaller): void {
	vekInstaller = installer;
}

/** Cache a vault's VEK. A refusal is the reply to send, else null. `replaces`: the op swaps the
 * loaded VEK for another, so it can't go ahead with none loaded. */
async function installVek(
	vaultId: string,
	vekB64: string,
	expectedVekEpoch: number,
	replaces = false,
): Promise<HostResponse | null> {
	const previous = vekStore.getVek(vaultId);
	// Locked since the op began: what only the old key opens would be lost with it.
	if (replaces && previous === null) return { ok: false, error: CRYPTO_SESSION_CHANGED };
	let setting = false;
	try {
		const installed = await vekInstaller(vaultId, previous, vekB64, () => {
			setting = true;
			return vekStore.setVek(vaultId, vekB64, expectedVekEpoch);
		});
		return installed ? null : { ok: false, error: CRYPTO_SESSION_CHANGED };
	} catch (e) {
		// The key store's own failure stays a rejection, which no later session check can mask.
		if (setting) throw e;
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

// The VEK-scoped ops that consume an injected vek. Everything else a CRYPTO_* op might be
// (verify, salt, slot id, passkey, kdbx) needs no vek and passes straight through.
const USE_VEK = new Set([
	"CRYPTO_WRAP_PASSWORD_SLOT",
	"CRYPTO_WRAP_WEBAUTHN_SLOT",
	"CRYPTO_VERIFY_TWO_FACTOR_PASSWORD",
	"CRYPTO_REWRAP_TWO_FACTOR_SLOTS",
	"CRYPTO_MAKE_TWO_FACTOR_SLOTS",
	"CRYPTO_ENCRYPT",
	"CRYPTO_ENCRYPT_BATCH",
	"CRYPTO_DECRYPT",
	"CRYPTO_DECRYPT_BATCH",
	"CRYPTO_CHECK_ENTRIES",
	"CRYPTO_DECRYPT_INDEX",
	"CRYPTO_ENCRYPT_OUTER",
	"CRYPTO_DECRYPT_OUTER",
	"CRYPTO_MAILBOX_ID",
	"CRYPTO_MAILBOX_SEAL",
	"CRYPTO_MAILBOX_OPEN",
	"CRYPTO_FILE_SEAL",
	"CRYPTO_FILE_OPEN",
	"CRYPTO_FILE_META",
	"CRYPTO_FILE_RESEAL_META",
	"CRYPTO_SAVE_KDBX",
	"CRYPTO_OPEN_VAULT_BACKUP",
]);

// The file ops that touch a vault's attachment store. They get the vault id injected beside the
// vek, from the same resolution, so a file is always stored under the vault whose key sealed it.
const SCOPED_TO_STORE = new Set(["CRYPTO_FILE_SEAL", "CRYPTO_FILE_OPEN", "CRYPTO_SAVE_KDBX"]);

/**
 * The single seam between the background and the crypto host, and the one place per-vault key
 * state is applied. Every crypto op reaches the offscreen only through here (views via the
 * router's cryptoHandler, background modules directly), so all of them are keyed the same way.
 * For a CRYPTO_* op it resolves the target vault (`message.vaultId`, else the active vault for
 * un-tagged legacy callers, removed in increment 6) and:
 *  - USE-VEK: injects that vault's vek as `payload.vekB64`; fails fast when the vault is locked.
 *  - SET-VEK (generate/rotate/unwrap): forwards, then caches the returned vek under the id. The
 *    caller never gets it: generate/rotate answer null, the unwraps a plain boolean.
 *  - Map-only (is-locked / unlock-with-vek): answered from the store, no offscreen trip.
 *  - Lock: forwarded once to zeroize the scratch slot; the map entry is dropped by session.ts's
 *    lock taxonomy. Non-CRYPTO_* messages (SYNC_*, clipboard, qr) pass through untouched.
 * The offscreen retains no key state, so there is no re-injection on document recreation.
 */
export async function sendToOffscreen(
	message: Record<string, unknown>,
	expectedVekEpoch: number = vekStore.vekMutationSnapshot(),
): Promise<HostResponse> {
	await ensureOffscreen();
	const type = message.type as string | undefined;
	if (typeof type !== "string" || !type.startsWith("CRYPTO_")) return deliver(message);

	const vaultId =
		(typeof message.vaultId === "string" ? message.vaultId : null) ??
		(await vekStore.resolveActiveVaultId());

	// Map-only ops: answered from the store, no offscreen round-trip.
	if (type === "CRYPTO_IS_LOCKED") {
		return { ok: true, data: !(vaultId !== null && vekStore.hasVek(vaultId)) };
	}
	if (type === "CRYPTO_UNLOCK_WITH_VEK") {
		const vekB64 = (message.payload as { vekB64?: string } | undefined)?.vekB64;
		if (vaultId === null || typeof vekB64 !== "string") {
			return { ok: false, error: "unlock needs a vault id and vek" };
		}
		return (await installVek(vaultId, vekB64, expectedVekEpoch)) ?? { ok: true, data: null };
	}

	// USE-VEK ops: inject the target vault's vek; fail fast (no offscreen trip) when locked.
	if (USE_VEK.has(type)) {
		if (vaultId === null) return { ok: false, error: "vault locked" };
		const vek = vekStore.getVek(vaultId);
		if (vek === null) return { ok: false, error: "vault locked" };
		const payload = {
			...(message.payload as Record<string, unknown>),
			vekB64: vek,
			...(SCOPED_TO_STORE.has(type) ? { vaultId } : {}),
		};
		return deliver({ ...message, payload });
	}

	// SET-VEK: generate/rotate reply with the vek, the unwraps with {ok, vekB64}. Cache it and
	// strip it: the caller is an extension page, which has no use for the key.
	if (type === "CRYPTO_GENERATE_VEK" || type === "CRYPTO_ROTATE_VEK") {
		const res = await deliver(message);
		if (!res.ok) return res;
		if (typeof res.data === "string" && vaultId !== null) {
			const rotates = type === "CRYPTO_ROTATE_VEK";
			const refused = await installVek(vaultId, res.data, expectedVekEpoch, rotates);
			if (refused) return refused;
		}
		return { ok: true, data: null };
	}
	if (vekStore.unwrapsSlot(type)) {
		const res = await deliver(message);
		if (!res.ok) return res;
		const data = res.data as { ok: boolean; vekB64?: string };
		if (data.ok && typeof data.vekB64 === "string" && vaultId !== null) {
			const replaces = (message.payload as { replacesKey?: unknown } | undefined)?.replacesKey;
			const refused = await installVek(vaultId, data.vekB64, expectedVekEpoch, replaces === true);
			if (refused) return refused;
		}
		return { ok: true, data: data.ok };
	}

	// CRYPTO_LOCK (zeroize the scratch slot) and the VEK-independent ops need no key handling.
	return deliver(message);
}

// Firefox's action icon is an SVG that picks its mark by the browser theme itself (see
// the firefox-themed-icon step in vite.config.ts), which prefers-color-scheme in the event
// page does not reliably track. No JS reporter here: calling action.setIcon would replace
// that SVG. Chrome renders no SVG action icon, so its offscreen document reports the scheme
// (see offscreen.ts) and theme.ts calls setIcon.
