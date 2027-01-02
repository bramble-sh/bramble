/// <reference types="chrome" />

// Passkey provider via chrome.webAuthenticationProxy: Bramble acts as the WebAuthn
// authenticator for other sites. The crypto is the shared Rust core (Phase 0); this
// module orchestrates the proxy events around it. The orchestration (handleCreate /
// handleGet) takes injected deps so origin validation, the ES256 check, and response
// assembly are unit-tested; the chrome event/attach wiring stays thin. See
// docs/passkey-provider.md.
//
// This module stays import-safe (no chrome at import) so it is unit-testable; the
// chrome wiring (corner-card ceremony, vault IO, attach) lives in ./webauthn-proxy-init,
// which injects the deps below. The proxy is gated behind a pref (default off) because
// attach() intercepts all browser WebAuthn. End-to-end needs a real Chrome.

import type { CryptoAdapter } from "@core/adapters/crypto";
import type { Entry, PasskeyCredential } from "@core/hooks/useVault";
import { base64ToBase64Url, base64UrlToBase64 } from "@core/util/bytes";
import {
	attachPasskeyTo,
	findPasskeys,
	loginsCoveringRpId,
	newPasskeyLogin,
	type PasskeyPlacement,
	passkeyAttachTarget,
	planPasskeyPlacement,
} from "@core/vault/passkey";
import { isReservedRpId } from "@core/vault/reserved-rp";
import {
	authenticationResponseJSON,
	buildClientData,
	COSE_ES256,
	defaultRpId,
	isRegistrableSuffix,
	originHostname,
	type PrfValues,
	parseCreationOptions,
	parseRequestOptions,
	prfInputsFor,
	type RequestCaller,
	registrationResponseJSON,
} from "./webauthn-json";

/** A WebAuthn-shaped failure; surfaced to the page as a DOMException of this name. */
class WebAuthnError extends Error {
	constructor(
		readonly domName: string,
		message: string,
	) {
		super(message);
		this.name = domName;
	}
}

interface CeremonyRequestBase {
	rpId: string;
	origin: string;
	/** The site requires user verification or asked for PRF: a card click alone isn't enough. */
	needsVerification?: boolean;
}
export interface CeremonyCreateRequest extends CeremonyRequestBase {
	kind: "create";
	rpName?: string;
	userName?: string;
}
export interface CeremonyGetRequest extends CeremonyRequestBase {
	kind: "get";
	/** allowCredentials ids (STANDARD base64) to narrow matches; empty = any for the rpId. */
	allowCredentials?: string[];
}
export type CeremonyRequest = CeremonyCreateRequest | CeremonyGetRequest;

/**
 * User-facing ceremony: confirm intent, ensure the vault is unlocked, perform user
 * verification when required, and let the user pick (create: which login to attach to,
 * with "create new" as an option; get: which matching passkey). Returns `approved: false`
 * to abort (mapped to NotAllowedError).
 * - `credentialId` (get): the chosen credential, STANDARD base64.
 * - `placement` (create): "new" to force a fresh login, `{ entryId }` to attach to a
 *   specific login, or omitted to let automatic placement decide.
 * - `vaultId` (create): the vault picked for a fresh login, where there is a choice.
 */
export type CeremonyDecision =
	| { approved: false; passthrough?: true }
	| {
			approved: true;
			userVerified: boolean;
			credentialId?: string;
			placement?: "new" | { entryId: string };
			vaultId?: string;
	  };
export type CeremonyFn = (req: CeremonyRequest) => Promise<CeremonyDecision>;

/** A shown card's reply: approved, and (for a create) the chosen login id or "new", and the vault
 *  picked for a new login. */
export interface CardReply {
	approved: boolean;
	choice?: string;
	vaultId?: string;
}

/**
 * The platform side a ceremony drives: show a card (the variant is chosen by which fields
 * are passed), report/await unlock, and read the open vaults. An entry's id says which one it
 * is in. Injected so the create/get ceremony flow below is unit-tested without chrome. `webauthn-proxy-init` supplies the
 * real one (corner card + popup unlock + offscreen decrypt).
 */
export interface CeremonyHost {
	showCard: (opts: {
		existingLogin?: { id: string; name: string };
		candidates?: { id: string; name: string; username: string }[];
		passkeyChoices?: { credentialId: string; label: string; entryId: string }[];
	}) => Promise<CardReply>;
	/** No vault was open when the ceremony began. */
	isLocked: () => boolean;
	isOpen: (vaultId: string) => boolean;
	/** Whether `loadEntries()` draws on more than one vault. */
	severalOpen: () => boolean;
	/** Have the user unlock this vault, or any one. */
	ensureUnlocked: (vaultId?: string) => Promise<boolean>;
	/** "Confirm passkeys once per unlock", for the vault that entry or new login is in: the unlock
	 *  that opened it is the verification. */
	unlockVerifies: (where: { entryId?: string; vaultId?: string }) => Promise<boolean>;
	/** Ask the user to confirm it's them, with the master password or security key of the open vault
	 *  that entry or new login is in. */
	verifyUser: (where: { entryId?: string; vaultId?: string }) => Promise<boolean>;
	/** The entries of every open vault, or of one. */
	loadEntries: (vaultId?: string) => Promise<Entry[]>;
}

/** Label a passkey for the get picker: its account name, else display name, else generic. */
function passkeyLabel(p: { userName?: string; userDisplayName?: string }): string {
	return p.userName?.trim() || p.userDisplayName?.trim() || "Passkey";
}

type Approved = Extract<CeremonyDecision, { approved: true }>;

/** A request that needs more than a card click: UV "required", or PRF, whose key rests on UV. */
function needsVerification(opts: { userVerification?: string; prf?: unknown }): boolean {
	return opts.userVerification === "required" || opts.prf !== undefined;
}

/** The vaults a ceremony draws on. `unlocked`: the user unlocked one of them in it. */
interface Opened {
	unlocked: boolean;
	entries: Entry[];
	/** The one the user picked for a new login. */
	vaultId?: string;
}

/** An unreadable vault reads as empty. */
const readEntries = (host: CeremonyHost, vaultId?: string): Promise<Entry[]> =>
	host.loadEntries(vaultId).catch(() => []);

/**
 * With none open, confirm and unlock one; then read what is open. Null when the user declined
 * either step.
 */
async function unlockAndLoad(host: CeremonyHost): Promise<Opened | null> {
	if (!host.isLocked()) return { unlocked: false, entries: await readEntries(host) };
	const { approved, vaultId } = await host.showCard({});
	if (!approved || !(await host.ensureUnlocked(vaultId))) return null;
	return { unlocked: true, vaultId, entries: await readEntries(host, vaultId) };
}

/**
 * Approve, claiming user verification only when it happened: the unlock this ceremony just did,
 * an earlier unlock when the user chose once per unlock, or a confirm-it's-you for a request that
 * needs one. A card click alone is consent, so an already-unlocked vault otherwise reports UV=0
 * unless the site needs verification (docs/passkey-prf.md).
 */
async function approve(
	req: CeremonyRequest,
	host: CeremonyHost,
	unlocked: boolean,
	choice: Omit<Approved, "approved" | "userVerified">,
	where: { entryId?: string; vaultId?: string },
): Promise<CeremonyDecision> {
	if (unlocked || (await host.unlockVerifies(where)))
		return { approved: true, userVerified: true, ...choice };
	if (!req.needsVerification) return { approved: true, userVerified: false, ...choice };
	if (!(await host.verifyUser(where))) return { approved: false };
	return { approved: true, userVerified: true, ...choice };
}

/**
 * get(): confirm + unlock, then pick which stored passkey to sign in with. One match
 * signs in directly; several (multiple accounts on the site) show a picker. Returns the
 * chosen credentialId.
 */
export async function runGetCeremony(
	req: CeremonyGetRequest,
	host: CeremonyHost,
): Promise<CeremonyDecision> {
	const opened = await unlockAndLoad(host);
	if (!opened) return { approved: false };
	const { unlocked, entries } = opened;
	// Once each: a copy of a vault holds the same passkeys.
	const seen = new Set<string>();
	const matches = findPasskeys(entries, req.rpId, req.allowCredentials).filter(
		({ passkey }) => !seen.has(passkey.credentialId) && seen.add(passkey.credentialId),
	);
	const signIn = (credentialId: string | undefined) => {
		const match = matches.find((m) => m.passkey.credentialId === credentialId);
		return approve(req, host, unlocked, { credentialId }, { entryId: match?.entryId });
	};

	// Still ask first, so the answer can't tell a page what the vault holds.
	if (matches.length === 0) {
		if (!unlocked && !(await host.showCard({})).approved) return { approved: false };
		return { approved: false, passthrough: true };
	}

	// The locked path already confirmed via the unlock card, so a single match just proceeds.
	if (unlocked && matches.length === 1) return signIn(matches[0]?.passkey.credentialId);

	// Otherwise always show which account(s): one so the user sees who they're signing in as,
	// several so they can choose. A one-item list preselects it; reply.choice is the pick.
	const reply = await host.showCard({
		passkeyChoices: matches.map((m) => ({
			credentialId: m.passkey.credentialId,
			label: passkeyLabel(m.passkey),
			entryId: m.entryId,
		})),
	});
	if (!reply.approved) return { approved: false };
	return signIn(reply.choice ?? matches[0]?.passkey.credentialId);
}

/**
 * create(): confirm + unlock, then resolve which login the passkey attaches to. When
 * locked we confirm generically first (the vault can't be read yet); once unlocked we
 * attach to the unambiguous account, create a new login when the domain has none, or
 * show a picker (candidates + "create new") when several accounts are ambiguous. A new login
 * goes in the vault picked on the card, which is unlocked first if it has to be.
 */
export async function runCreateCeremony(
	req: CeremonyCreateRequest,
	host: CeremonyHost,
): Promise<CeremonyDecision> {
	const opened = await unlockAndLoad(host);
	if (!opened) return { approved: false };
	return place(req, host, opened);
}

const sameName = (a = "", b = "") => a.trim().toLowerCase() === b.trim().toLowerCase();

async function place(
	req: CeremonyCreateRequest,
	host: CeremonyHost,
	{ unlocked, entries, vaultId }: Opened,
): Promise<CeremonyDecision> {
	const attach = (entryId: string) =>
		approve(req, host, unlocked, { placement: { entryId } }, { entryId });
	const saveNew = (into: string | undefined) =>
		approve(req, host, unlocked, { placement: "new", vaultId: into }, { vaultId: into });

	const target = passkeyAttachTarget(entries, req.rpId, req.userName);
	// A vault's only login for the site takes the passkey whatever it is called. Among several vaults
	// it may be someone else's, in a vault they share: ask.
	const sure =
		vaultId !== undefined || !host.severalOpen() || sameName(target?.username, req.userName);
	if (target && sure) {
		// Confident account. The locked path already confirmed; otherwise confirm "Add to X".
		const { id, name } = target;
		if (!unlocked && !(await host.showCard({ existingLogin: { id, name } })).approved) {
			return { approved: false };
		}
		return attach(id);
	}

	const candidates = loginsCoveringRpId(entries, req.rpId);
	if (candidates.length === 0 && unlocked) return saveNew(vaultId);

	// Several accounts on this domain and no clear match: let the user pick one or create new.
	const reply = await host.showCard(
		candidates.length === 0
			? {}
			: { candidates: candidates.map((c) => ({ id: c.id, name: c.name, username: c.username })) },
	);
	if (!reply.approved) return { approved: false };
	if (reply.choice && reply.choice !== "new") return attach(reply.choice);
	const into = reply.vaultId ?? vaultId;
	if (into === undefined || host.isOpen(into)) return saveNew(into);
	if (!(await host.ensureUnlocked(into))) return { approved: false };
	// It may hold a login for the site, which couldn't be seen until now.
	return place(req, host, {
		unlocked: true,
		vaultId: into,
		entries: await readEntries(host, into),
	});
}

export interface PasskeyProxyDeps {
	crypto: Pick<CryptoAdapter, "passkeyMakeCredential" | "passkeyGetAssertion" | "passkeyPrfEval">;
	/** Decrypt and return the entries of every open vault. Throws when none is open. */
	loadEntries: () => Promise<Entry[]>;
	/** Persist a freshly minted passkey (attach to / create a login). `vaultId`: where a new login goes. */
	savePlacement: (plan: PasskeyPlacement, vaultId?: string) => Promise<void>;
	ceremony: CeremonyFn;
	/** SHA-256(bytes) -> STANDARD base64. WebCrypto in the service worker. */
	sha256: (bytes: Uint8Array) => Promise<string>;
	/** Wall clock; injected for deterministic tests. */
	now: () => number;
	/** Fired after a create persists, for a UI confirmation toast. */
	onSaved?: (info: { rpId: string; loginName: string; created: boolean }) => void;
}

/** Resolve the effective rpId and reject cross-origin / public-suffix rpIds. */
function resolveRpId(
	origin: string,
	requested: string | undefined,
): { rpId: string; host: string } {
	if (!origin) throw new WebAuthnError("NotAllowedError", "request has no origin");
	const host = originHostname(origin);
	const rpId = requested ?? defaultRpId(host);
	if (!isRegistrableSuffix(host, rpId)) {
		throw new WebAuthnError("SecurityError", `rpId ${rpId} is not valid for origin ${origin}`);
	}
	return { rpId, host };
}

/**
 * PRF output for the site's raw `inputs` (base64url), or undefined when evaluation fails: a PRF
 * failure answers without results instead of failing the ceremony. See docs/passkey-prf.md.
 */
async function evalPrf(
	deps: PasskeyProxyDeps,
	secretB64: string,
	inputs: PrfValues,
): Promise<PrfValues | undefined> {
	try {
		const out = await deps.crypto.passkeyPrfEval(
			secretB64,
			base64UrlToBase64(inputs.first),
			inputs.second === undefined ? undefined : base64UrlToBase64(inputs.second),
		);
		const first = base64ToBase64Url(out.first);
		return out.second === undefined ? { first } : { first, second: base64ToBase64Url(out.second) };
	} catch {
		return undefined;
	}
}

/** Apply the ceremony's create placement choice ("new" / a chosen login), else auto. */
function resolveCreatePlan(
	decision: Approved,
	entries: Entry[],
	rpId: string,
	rpName: string | undefined,
	credential: PasskeyCredential,
): PasskeyPlacement {
	const placement = decision.placement;
	if (placement === "new") return newPasskeyLogin(rpId, rpName, credential);
	if (placement) {
		const target = entries.find(
			(e): e is Extract<Entry, { type: "login" }> =>
				e.type === "login" && e.id === placement.entryId,
		);
		// Gone since it was picked, or its vault has locked: nowhere else was agreed to.
		if (!target) throw new WebAuthnError("NotAllowedError", "the chosen login is gone");
		return attachPasskeyTo(target, credential);
	}
	return planPasskeyPlacement(entries, rpId, rpName, credential);
}

/**
 * Orchestrate navigator.credentials.create() for `caller`, the page that made the request
 * (Chrome's stamp, or Firefox's message sender; see RequestCaller).
 */
export async function handleCreate(
	deps: PasskeyProxyDeps,
	requestId: number,
	requestDetailsJson: string,
	caller: RequestCaller,
): Promise<chrome.webAuthenticationProxy.CreateResponseDetails & { passthrough?: true }> {
	try {
		const opts = parseCreationOptions(requestDetailsJson);
		const { rpId } = resolveRpId(caller.origin, opts.rpId);
		if (isReservedRpId(rpId)) throw new WebAuthnError("NotAllowedError", "reserved relying party");
		if (!opts.algs.includes(COSE_ES256)) {
			throw new WebAuthnError("NotSupportedError", "only ES256 (-7) is supported");
		}

		const decision = await deps.ceremony({
			kind: "create",
			rpId,
			rpName: opts.rpName,
			userName: opts.userName,
			origin: caller.origin,
			needsVerification: needsVerification(opts),
		});
		if (!decision.approved) {
			if (decision.passthrough) return { requestId, passthrough: true };
			throw new WebAuthnError("NotAllowedError", "user declined");
		}

		const entries = await deps.loadEntries();
		// excludeCredentials lists what the RP already holds FOR THE ACCOUNT BEING ENROLLED, so
		// it does not stop a second account on the same site, nor a second device for the same
		// account (whose credential ids this vault has never seen). It stops exactly one thing:
		// minting a twin of a credential we already store, which the sign-in picker cannot tell
		// apart (both label by userName) and only one of which the RP may still honour.
		//
		// After the ceremony, not before: the spec has the authenticator obtain consent first so
		// the error cannot be used as a silent oracle for what the vault holds.
		const excluded = opts.excludeCredentialsB64Url.map(base64UrlToBase64);
		if (excluded.length && findPasskeys(entries, rpId, excluded).length) {
			throw new WebAuthnError("InvalidStateError", "a passkey for this account is already stored");
		}

		const reg = await deps.crypto.passkeyMakeCredential(rpId, decision.userVerified);
		const credential: PasskeyCredential = {
			credentialId: reg.credentialId,
			rpId,
			rpName: opts.rpName,
			userHandle: base64UrlToBase64(opts.userHandleB64Url),
			userName: opts.userName,
			userDisplayName: opts.userDisplayName,
			alg: COSE_ES256,
			publicKeyCose: reg.publicKeyCose,
			privateKey: reg.privateKey,
			signCount: 0,
			createdAt: deps.now(),
			prf: reg.prf,
		};
		const plan = resolveCreatePlan(decision, entries, rpId, opts.rpName, credential);
		await deps.savePlacement(plan, decision.vaultId);
		deps.onSaved?.({
			rpId,
			created: plan.kind === "create",
			loginName:
				plan.kind === "create"
					? plan.data.name
					: (entries.find((e) => e.id === plan.entryId)?.name ?? rpId),
		});

		// PRF output only after user verification, so a site always gets the same key.
		const prfResults =
			opts.prf?.eval && decision.userVerified
				? await evalPrf(deps, reg.prf.credWithUV, opts.prf.eval)
				: undefined;
		const clientData = buildClientData("webauthn.create", opts.challenge, caller);
		return {
			requestId,
			responseJson: registrationResponseJSON({
				credentialIdStdB64: reg.credentialId,
				attestationObjectStdB64: reg.attestationObject,
				authenticatorDataStdB64: reg.authenticatorData,
				publicKeyStdB64: reg.publicKey,
				clientDataB64Url: clientData.b64Url,
				prf: opts.prf ? { enabled: true, results: prfResults } : undefined,
				credProps: opts.credProps,
			}),
		};
	} catch (e) {
		return { requestId, error: toDomException(e) };
	}
}

/**
 * Orchestrate navigator.credentials.get() for `caller`, the page that made the request.
 */
export async function handleGet(
	deps: PasskeyProxyDeps,
	requestId: number,
	requestDetailsJson: string,
	caller: RequestCaller,
): Promise<chrome.webAuthenticationProxy.GetResponseDetails & { passthrough?: true }> {
	try {
		const opts = parseRequestOptions(requestDetailsJson);
		const { rpId } = resolveRpId(caller.origin, opts.rpId);
		if (isReservedRpId(rpId)) throw new WebAuthnError("NotAllowedError", "reserved relying party");
		const allowStd = opts.allowCredentialsB64Url.map(base64UrlToBase64);

		// The ceremony enumerates matching passkeys (for the picker) and returns the chosen
		// credentialId, so it needs the same allow-list narrowing handleGet uses below.
		const decision = await deps.ceremony({
			kind: "get",
			rpId,
			origin: caller.origin,
			needsVerification: needsVerification(opts),
			allowCredentials: allowStd.length ? allowStd : undefined,
		});
		if (!decision.approved) {
			if (decision.passthrough) return { requestId, passthrough: true };
			throw new WebAuthnError("NotAllowedError", "user declined");
		}
		const allow = decision.credentialId
			? [decision.credentialId]
			: allowStd.length
				? allowStd
				: undefined;
		const matches = findPasskeys(await deps.loadEntries(), rpId, allow);
		const chosen =
			matches.find((m) => m.passkey.credentialId === decision.credentialId) ?? matches[0];
		if (!chosen) throw new WebAuthnError("NotAllowedError", "no matching passkey");

		const clientData = buildClientData("webauthn.get", opts.challenge, caller);
		const clientDataHash = await deps.sha256(clientData.bytes);
		// The stored alg travels with the key: 32 bytes alone cannot say whether they are a
		// P-256 scalar or an Ed25519 seed, and the core refuses an alg it can't sign for.
		const assertion = await deps.crypto.passkeyGetAssertion(
			rpId,
			chosen.passkey.privateKey,
			chosen.passkey.alg,
			clientDataHash,
			decision.userVerified,
		);
		// A passkey minted before PRF support has no secret and simply answers without output.
		const prfInputs = prfInputsFor(opts.prf, base64ToBase64Url(chosen.passkey.credentialId));
		const prfResults =
			prfInputs && chosen.passkey.prf && decision.userVerified
				? await evalPrf(deps, chosen.passkey.prf.credWithUV, prfInputs)
				: undefined;
		return {
			requestId,
			responseJson: authenticationResponseJSON({
				credentialIdStdB64: chosen.passkey.credentialId,
				authenticatorDataStdB64: assertion.authenticatorData,
				signatureStdB64: assertion.signature,
				clientDataB64Url: clientData.b64Url,
				userHandleStdB64: chosen.passkey.userHandle || undefined,
				prf: prfResults ? { results: prfResults } : undefined,
			}),
		};
	} catch (e) {
		return { requestId, error: toDomException(e) };
	}
}

/** The spec's catch-all failure, carrying nothing about why: internal errors stay internal. */
export const NOT_ALLOWED: chrome.webAuthenticationProxy.DOMExceptionDetails = {
	name: "NotAllowedError",
	message: "The operation either timed out or was not allowed.",
};

function toDomException(e: unknown): chrome.webAuthenticationProxy.DOMExceptionDetails {
	return e instanceof WebAuthnError ? { name: e.domName, message: e.message } : NOT_ALLOWED;
}
