/// <reference types="chrome" />

import type {
	CornerPromptPayload,
	CornerPromptResponse,
	LoginIndexEntry,
	PromptLogin,
	VaultLabel,
} from "@core/adapters/autofill";
import { queueIconFetch, savedWantsIcon } from "@core/entry-icons/fetch-queue";
import type { Entry, EntryData, LoginEntryData } from "@core/hooks/useVault";
import { heldVersions, nextCausal, nextVersion } from "@core/sync";
import { loginUriProjection, pinPortedLogin } from "@core/vault/autofill-index";
import { loginIdOf } from "@core/vault/custom-fields";
import { normalizeEntryData } from "@core/vault/entry-normalize";
import { stampedPlaintext } from "@core/vault/parts";
import { withPasswordChangelog } from "@core/vault/password-changelog";
import type { EncryptedEntry } from "@core/vault-format";
import { type DedupeOutcome, effectivePort, hostnameMatches, registrableDomain } from "../dedupe";
import { api } from "../platform-api";
import { isExtensionDocument } from "../sender";
import { CORNER_HANDOFF_KEY } from "../session-keys";
import { extensionStorage } from "../storage";
import {
	addLoginEntry,
	dedupeCapture,
	getIndexEntry,
	hydrateAutofillIndexFromDisk,
	hydrateOpenIndexes,
	sameSiteAsTop,
	updateLoginCredentials,
	vaultsWithLoginFor,
} from "./autofill-index";
import { sendToOffscreen } from "./offscreen-client";
import { openUnlockView } from "./popout";
import { appendNeverSaveSite, getNeverSaveSites, getOfferToSavePref, isMutedSite } from "./prefs";
import { extensionOnly, type MessageEnvelope, on } from "./router";
import { vaultChoice, vaultForNew } from "./save-vault";
import { scheduleAutoLock, vaultIsOpen } from "./session";
import { nextStamp } from "./sync-clock";
import { broadcastVaultChanged, changeVaultEntries } from "./vault-io";
import { type EntryRef, listedVaultLabels, splitRowId, vaultsForPages } from "./vault-rows";

// Session stash for an in-flight capture, keyed one per eTLD+1.
export const CAPTURE_KEY_PREFIX = "capture.pending.";

interface PendingCapture {
	promptId: string;
	etld1: string;
	/** The tab that captured it: only that tab's top frame is ever offered it. */
	tabId: number;
	hostname: string;
	/** The page's scheme, host and port: the website a new login is saved with. */
	origin: string;
	/** The page's effective port, for the "exact" policy's port pin. */
	port?: string;
	pageUrl?: string;
	username: string;
	password: string;
	capturedAt: number;
	// Set by a signup capture: a brand-new login, so never fold it into an existing entry even if
	// one is saved for the site (dedupe matches on hostname alone). A `generated` one is the
	// exception: its password already identifies the login it was saved to.
	newLogin?: boolean;
	// Set when the password is the picker's suggestion, which is unique enough to identify a login.
	generated?: boolean;
}

/** An answered card: what to write, and the vault it goes in. Parked while that vault is locked. */
interface CornerHandoff {
	capture: PendingCapture;
	vaultId: string;
	/** The login picked to update. */
	entryId?: string;
	/** "Save as new": the user overruled dedupe. */
	asNew?: boolean;
}

// A parked capture is for the tab that made it, on the same registrable domain (a sign-in on
// login.example.com landing on www.example.com), and only for a few minutes. Any other tab, any
// frame inside the page, or the same tab much later gets nothing.
const CAPTURE_TTL_MS = 5 * 60 * 1000;

function captureStashKey(tabId: number, etld1: string): string {
	return `${CAPTURE_KEY_PREFIX}${tabId}.${etld1}`;
}

async function readPendingCapture(tabId: number, etld1: string): Promise<PendingCapture | null> {
	try {
		const key = captureStashKey(tabId, etld1);
		const r = await api.storage.session.get(key);
		const v = r[key] as PendingCapture | undefined;
		if (!v) return null;
		if (!(Date.now() - v.capturedAt < CAPTURE_TTL_MS)) {
			await api.storage.session.remove(key);
			return null;
		}
		return v;
	} catch {
		return null;
	}
}

/** The tab and registrable domain a top-frame sender's parked capture is under, or null for any
 *  other sender: a sub-frame, or anything outside a tab. Read from the verified sender only. */
function stashScope(
	sender: chrome.runtime.MessageSender,
): { tabId: number; etld1: string; hostname: string } | null {
	const tabId = sender.tab?.id;
	if (tabId === undefined || sender.frameId !== 0) return null;
	try {
		const src = sender.origin ?? sender.url ?? sender.tab?.url ?? "";
		const hostname = src ? new URL(src).hostname : "";
		return hostname ? { tabId, etld1: registrableDomain(hostname), hostname } : null;
	} catch {
		return null;
	}
}

async function writePendingCapture(capture: PendingCapture): Promise<void> {
	await api.storage.session.set({ [captureStashKey(capture.tabId, capture.etld1)]: capture });
}

async function clearPendingCapture(tabId: number, etld1: string): Promise<void> {
	await api.storage.session.remove(captureStashKey(tabId, etld1));
}

/** Dedupe outcome for a capture against these vaults. A signup forces a fresh save unless its
 * suggestion is already saved. */
function captureOutcome(capture: PendingCapture, vaultIds: readonly string[]): DedupeOutcome {
	if (capture.newLogin && !capture.generated) return { kind: "save" };
	const outcome = dedupeCapture(
		vaultIds,
		capture.hostname,
		capture.username,
		capture.password,
		capture.port,
		capture.pageUrl,
	);
	if (!capture.generated) return outcome;
	if (outcome.kind === "exact") return outcome;
	if (outcome.kind === "update") {
		const saved = outcome.candidates.find((c) => c.password === capture.password);
		// Already saved when the suggestion was taken; only a username typed since can differ.
		if (saved) {
			return capture.username ? { kind: "update", candidates: [saved] } : { kind: "exact" };
		}
	}
	return capture.newLogin ? { kind: "save" } : outcome;
}

/** The card for a capture, or null when an open vault has it already. */
async function cornerPayload(capture: PendingCapture): Promise<CornerPromptPayload | null> {
	await hydrateOpenIndexes();
	const labels = await listedVaultLabels();
	const open = vaultsForPages(labels);
	const outcome = captureOutcome(capture, open);
	if (outcome.kind === "exact") return null;
	const several = labels.size > 1;
	const choices = (logins: LoginIndexEntry[]): PromptLogin[] =>
		logins.map((login) => {
			const { vaultId, entryId } = splitRowId(login.id, open);
			const vault = several && vaultId !== null ? labels.get(vaultId) : undefined;
			return {
				id: several ? login.id : entryId,
				name: login.name,
				username: login.username,
				...(vault ? { vault } : {}),
			};
		});
	if (outcome.kind === "update") {
		return {
			kind: "update-login",
			promptId: capture.promptId,
			hostname: capture.hostname,
			// Its logins were read from open vaults.
			locked: false,
			candidates: choices(outcome.candidates),
			newPassword: capture.password,
			newUsername: capture.username,
		};
	}
	const vaultId = await vaultForCapture(capture, labels);
	return {
		kind: "save-login",
		promptId: capture.promptId,
		hostname: capture.hostname,
		locked: vaultId === null || !vaultIsOpen(vaultId),
		username: capture.username,
		password: capture.password,
		...vaultChoice(labels, vaultId),
		...(outcome.others?.length ? { others: choices(outcome.others) } : {}),
	};
}

/** The vault a capture's new login is suggested for. */
function vaultForCapture(
	capture: PendingCapture,
	labels: ReadonlyMap<string, VaultLabel>,
): Promise<string | null> {
	const holding = vaultsWithLoginFor(
		vaultsForPages(labels),
		capture.hostname,
		capture.port,
		capture.pageUrl,
	);
	return vaultForNew(labels, capture.tabId, holding);
}

function newLoginData(capture: PendingCapture): LoginEntryData {
	return pinPortedLogin({
		type: "login",
		name: capture.hostname,
		urls: [capture.origin],
		username: capture.username,
		password: capture.password,
	});
}

/** Encrypt and append a new login from a corner-prompt capture, updating index and disk. */
async function commitCornerSave(capture: PendingCapture, vaultId: string): Promise<void> {
	// Read/write THIS vault's blob and tag every crypto op with it, so an entry is never sealed under
	// one vault's key into another's file. See docs/multiple-vaults.md "Latent cross-vault callers".
	const id = globalThis.crypto.randomUUID();
	const hlc = await nextStamp();
	const login = newLoginData(capture);
	const plaintext = stampedPlaintext(id, login, undefined, hlc);
	// Sealed inside the write lock, under the key the vault has when it is written: sealed before it,
	// a key change landing meanwhile (Rotate secret, Pair again) would leave the login unreadable.
	await changeVaultEntries(vaultId, async (entries) => {
		const encryptedEntryResp = await sendToOffscreen({
			type: "CRYPTO_ENCRYPT",
			vaultId,
			payload: { plaintextJson: plaintext },
		});
		if (!encryptedEntryResp.ok || !encryptedEntryResp.data) {
			throw new Error(`encrypt new entry failed: ${encryptedEntryResp.error ?? "no data"}`);
		}
		const encEntry = encryptedEntryResp.data as Omit<EncryptedEntry, "id" | "hlc">;
		return [...entries, { id, ...encEntry, hlc, ...nextCausal({ hlc, bases: [], held: [] }) }];
	});

	addLoginEntry(vaultId, {
		type: "login",
		id,
		...loginUriProjection(login),
		name: login.name,
		username: login.username,
		password: login.password,
		subdomainMatch: login.subdomainMatch,
	} satisfies LoginIndexEntry);
	// The vault fetches its icon the next time it is open, where fetching is on.
	if (savedWantsIcon(login)) await queueIconFetch(extensionStorage, [id]).catch(() => {});
	await broadcastVaultChanged(vaultId);
}

/** Overwrite an existing login's password (and username, when the capture has one) with a captured credential. */
async function commitCornerUpdate(
	capture: PendingCapture,
	{ vaultId, entryId }: EntryRef,
	indexEntry: LoginIndexEntry,
): Promise<void> {
	// A password-change form has no username field, so the capture's username is empty; keep the
	// entry's existing username in that case rather than blanking it (only the password rotates).
	const username = capture.username || indexEntry.username;
	// Parity with authorizeFill: only overwrite a login the captured hostname matches, so a
	// capture on site A can never be written into site B's entry. See docs/sec-audit-7726.md (A4).
	if (!hostnameMatches(indexEntry, capture.hostname, capture.port, capture.pageUrl)) {
		throw new Error("update target is not offered on this origin");
	}
	await changeVaultEntries(vaultId, async (entries, payload) => {
		const next: EncryptedEntry[] = [];
		for (const enc of entries) {
			if (enc.id !== entryId) {
				next.push(enc);
				continue;
			}
			const dec = await sendToOffscreen({
				type: "CRYPTO_DECRYPT",
				vaultId,
				payload: {
					ciphertext: enc.ciphertext,
					iv: enc.iv,
					wrappedDek: enc.wrappedDek,
					dekIv: enc.dekIv,
				},
			});
			if (!dec.ok || typeof dec.data !== "string") {
				throw new Error(`decrypt entry failed: ${dec.error ?? "no data"}`);
			}
			const prev = normalizeEntryData(JSON.parse(dec.data));
			const hlc = await nextStamp();
			const held = heldVersions(payload, enc.id);
			const v = nextVersion({ hlc, bases: [enc], held });
			// As an edit in the app: the replaced password goes into the history.
			const updated: EntryData = withPasswordChangelog(
				{
					...prev,
					id: enc.id,
					// A login filled from its Login ID keeps its Username (docs/custom-fields.md).
					username:
						prev.type === "login" && loginIdOf(prev.customFields) === username
							? prev.username
							: username,
					password: capture.password,
					// The old password's result; the detail view re-checks the new one when opened.
					breach: undefined,
					updatedAt: v.hlc.wall,
				} as Entry,
				{ ...prev, id: enc.id } as Entry,
				v.hlc.wall,
			);
			const reenc = await sendToOffscreen({
				type: "CRYPTO_ENCRYPT",
				vaultId,
				payload: {
					plaintextJson: stampedPlaintext(enc.id, updated, { data: prev, version: enc }, v.hlc),
				},
			});
			if (!reenc.ok || !reenc.data) {
				throw new Error(`reencrypt entry failed: ${reenc.error ?? "no data"}`);
			}
			const fresh = reenc.data as Omit<EncryptedEntry, "id" | "hlc">;
			next.push({ id: enc.id, ...fresh, hlc: v.hlc, ...v.causal });
		}
		return next;
	});
	updateLoginCredentials({ vaultId, entryId }, username, capture.password);
	await broadcastVaultChanged(vaultId);
}

/** Write an answered card into its vault, which is open. Says what it did, if anything. */
async function commitCapture({
	capture,
	vaultId,
	entryId,
	asNew,
}: CornerHandoff): Promise<"save" | "update" | null> {
	await hydrateAutofillIndexFromDisk(vaultId);
	let target = entryId;
	if (target === undefined && !asNew) {
		// Again now: the username may have been edited, or the vault just unlocked.
		const outcome = captureOutcome(capture, [vaultId]);
		if (outcome.kind === "exact") return null;
		// Several logins and none picked: guessing one overwrites another account's password.
		if (outcome.kind === "update" && outcome.candidates.length === 1) {
			target = splitRowId(outcome.candidates[0]!.id, [vaultId]).entryId;
		}
	}
	const login = target === undefined ? undefined : getIndexEntry({ vaultId, entryId: target });
	// A login picked and gone since is saved as a new one, over losing the password.
	const update = target !== undefined && login?.type === "login";
	if (update) await commitCornerUpdate(capture, { vaultId, entryId: target! }, login);
	else await commitCornerSave(capture, vaultId);
	await scheduleAutoLock(vaultId);
	return update ? "update" : "save";
}

/** Dedupe a capture and, if it warrants a prompt, stash it and show the corner card. The card is
 *  drawn only when the tab's top page is on the capture's site (`topIsSameSite`): a page that
 *  frames another site's sign-in must not get that sign-in's card, values and all, in its own
 *  document. The stash still waits for the tab to reach the site. */
async function dispatchCornerPromptForCapture(
	capture: PendingCapture,
	topIsSameSite = true,
): Promise<CornerPromptPayload | null> {
	const offerToSave = await getOfferToSavePref();
	if (!offerToSave) return null;
	if (isMutedSite(capture.hostname, await getNeverSaveSites())) return null;

	const payload = await cornerPayload(capture);
	if (!payload) {
		await clearPendingCapture(capture.tabId, capture.etld1);
		return null;
	}
	await writePendingCapture(capture);
	if (!topIsSameSite) return null;
	// SPA path: if the page navigated away, the next load's CORNER_PROMPT_QUERY picks up the stash.
	// Target the top frame (where the corner card renders) so the captured password never
	// reaches a sub-frame's content script.
	await api.tabs
		.sendMessage(capture.tabId, { type: "CORNER_PROMPT_SHOW", payload }, { frameId: 0 })
		.catch(() => {});
	return payload;
}

// --- Handlers ---

async function cornerPromptCapture(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	// Hostname is derived from the verified sender, never the message body.
	let hostname = "";
	let origin = "";
	let port = "";
	let pageUrl: string | undefined;
	try {
		const src = sender.origin ?? sender.url ?? sender.tab?.url ?? "";
		if (src) {
			const url = new URL(src);
			hostname = url.hostname;
			origin = url.origin;
			port = effectivePort(url);
			const rawPage = sender.frameId === 0 ? (sender.tab?.url ?? sender.url) : sender.url;
			if (rawPage) {
				const parsedPage = new URL(rawPage);
				if (parsedPage.origin === url.origin) pageUrl = parsedPage.href;
			}
		}
	} catch {}
	if (!hostname) return { ok: false, error: "no verifiable origin on sender" };
	const tabId = sender.tab?.id;
	if (tabId === undefined) return { ok: true, data: null };
	const { username, password, newLogin, generated } = message.payload as {
		username: string;
		password: string;
		newLogin?: boolean;
		generated?: boolean;
	};
	if (!password) return { ok: true, data: null };
	const etld1 = registrableDomain(hostname);
	const capture: PendingCapture = {
		promptId: globalThis.crypto.randomUUID(),
		etld1,
		tabId,
		hostname,
		origin,
		port,
		pageUrl,
		username,
		password,
		capturedAt: Date.now(),
		newLogin: newLogin === true,
		generated: generated === true,
	};
	const dispatched = await dispatchCornerPromptForCapture(capture, sameSiteAsTop(sender));
	return { ok: true, data: dispatched };
}

async function cornerPromptQuery(
	_message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	// Page-load poll: surface a capture stashed by a previous page in this tab that navigated away.
	const scope = stashScope(sender);
	if (!scope) return { ok: true, data: null };
	const offerToSave = await getOfferToSavePref();
	if (!offerToSave) return { ok: true, data: null };
	const { tabId, etld1 } = scope;
	const capture = await readPendingCapture(tabId, etld1);
	if (!capture) return { ok: true, data: null };
	const payload = await cornerPayload(capture);
	if (!payload) {
		await clearPendingCapture(tabId, etld1);
		return { ok: true, data: null };
	}
	return { ok: true, data: payload };
}

const COMMITS = new Set<string>(["save", "save-new", "update", "save-unlock-first"]);

/** What an answered card asks for: the login it picked in its own vault, or a new one in the vault
 * picked for it. */
async function answeredCard(
	capture: PendingCapture,
	response: CornerPromptResponse,
): Promise<CornerHandoff> {
	const labels = await listedVaultLabels();
	const picked = response.chosenEntryId
		? splitRowId(response.chosenEntryId, [...labels.keys()])
		: null;
	if (response.vaultId !== undefined && !labels.has(response.vaultId)) {
		throw new Error("no such vault");
	}
	const vaultId = picked?.vaultId ?? response.vaultId ?? (await vaultForCapture(capture, labels));
	if (vaultId === null) throw new Error("no vault to save to");
	const asNew = response.action === "save-new";
	return {
		// The username stays editable on the card, so honor an edit on every path.
		capture: response.editedUsername ? { ...capture, username: response.editedUsername } : capture,
		vaultId,
		...(picked && !asNew && response.action !== "save" ? { entryId: picked.entryId } : {}),
		...(asNew ? { asNew } : {}),
	};
}

async function cornerPromptResponse(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	try {
		const response = message.payload as CornerPromptResponse;
		// Tab, hostname and stash key from the verified sender (the card is drawn in the top frame
		// only); promptId guards against a stale prompt committing across an unlock cycle.
		const scope = stashScope(sender);
		if (!scope) return { ok: true, data: null };
		const { tabId, etld1, hostname } = scope;
		const capture = await readPendingCapture(tabId, etld1);
		if (!capture || capture.promptId !== response.promptId) {
			// Stale or missing prompt: honor dismiss/never but commit nothing.
			if (response.action === "never") await appendNeverSaveSite(hostname);
			await clearPendingCapture(tabId, etld1);
			return { ok: true, data: null };
		}

		if (response.action === "dismiss") {
			await clearPendingCapture(tabId, etld1);
			return { ok: true, data: null };
		}
		if (response.action === "never") {
			await appendNeverSaveSite(hostname);
			await clearPendingCapture(tabId, etld1);
			return { ok: true, data: null };
		}
		if (!COMMITS.has(response.action)) {
			return { ok: false, error: `unknown action: ${response.action}` };
		}
		if (response.action === "update" && !response.chosenEntryId) {
			return { ok: false, error: "update missing chosenEntryId" };
		}
		const answer = await answeredCard(capture, response);
		if (vaultIsOpen(answer.vaultId)) {
			try {
				await commitCapture(answer);
			} finally {
				// Always clear, else a lingering stash re-surfaces the card on every reload.
				await clearPendingCapture(tabId, etld1);
			}
		} else {
			// Locked, or it has locked since the card came up. Unlocking it picks this up again.
			await api.storage.session.set({ [CORNER_HANDOFF_KEY]: answer });
			await openUnlockView(answer.vaultId);
		}
		return { ok: true, data: null };
	} catch (err) {
		console.error("[bramble:bg] CORNER_PROMPT_RESPONSE failed", err);
		return { ok: false, error: String(err) };
	}
}

async function cornerFlushHandoff(): Promise<MessageEnvelope> {
	// Popup signals a post-unlock flush of a parked corner-prompt handoff;
	// commit here so unlocked and unlock-first flows share one encrypt path.
	try {
		const r = await api.storage.session.get(CORNER_HANDOFF_KEY);
		const handoff = r[CORNER_HANDOFF_KEY] as CornerHandoff | undefined;
		if (!handoff) {
			return { ok: true, data: false };
		}
		// Check BEFORE consuming: a flush for another vault's unlock must leave the handoff parked for
		// its own, never destroy the only copy of the capture.
		if (!vaultIsOpen(handoff.vaultId)) {
			return { ok: false, error: "vault still locked" };
		}
		// Committing now: clear first so a racing duplicate flush cannot double-write.
		await api.storage.session.remove(CORNER_HANDOFF_KEY);
		let saved: "save" | "update" | null = null;
		try {
			saved = await commitCapture(handoff);
		} finally {
			await clearPendingCapture(handoff.capture.tabId, handoff.capture.etld1);
		}
		// The corner card is long gone by the time this lands, so tell the UI that just unlocked
		// to confirm it. Best-effort: no receiver is fine.
		if (saved) {
			void api.runtime
				.sendMessage({
					type: "CORNER_SAVED",
					payload: { kind: saved, hostname: handoff.capture.hostname },
				})
				.catch(() => {});
		}
		return { ok: true, data: true };
	} catch (err) {
		console.error("[bramble:bg] CORNER_FLUSH_HANDOFF failed", err);
		return { ok: false, error: String(err) };
	}
}

/** True for the save card's Username frame: our corner-field.html, framed in a tab. */
function isCornerFieldFrame(sender: chrome.runtime.MessageSender): boolean {
	if (!isExtensionDocument(sender) || sender.tab?.id === undefined || !sender.frameId) return false;
	try {
		return new URL(sender.url ?? "").pathname === "/corner-field.html";
	} catch {
		return false;
	}
}

// The Username frame can't reach its card directly: Firefox gives an embedded extension frame
// no tabs API. Only the payload goes on, and only to the tab's top frame, where the card is.
async function cornerFieldRelay(
	message: any,
	sender: chrome.runtime.MessageSender,
): Promise<MessageEnvelope> {
	const tabId = sender.tab?.id;
	if (tabId === undefined || !isCornerFieldFrame(sender)) return { ok: false, error: "forbidden" };
	const reply = await api.tabs
		.sendMessage(tabId, { type: "CORNER_FIELD", payload: message.payload }, { frameId: 0 })
		.catch(() => undefined);
	return (reply as MessageEnvelope | undefined) ?? { ok: false, error: "no card" };
}

on("CORNER_PROMPT_CAPTURE", cornerPromptCapture);
on("CORNER_PROMPT_QUERY", cornerPromptQuery);
on("CORNER_PROMPT_RESPONSE", cornerPromptResponse);
on("CORNER_FLUSH_HANDOFF", extensionOnly(cornerFlushHandoff));
on("CORNER_FIELD", cornerFieldRelay);
