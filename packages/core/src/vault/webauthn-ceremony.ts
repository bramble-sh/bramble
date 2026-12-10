// The WebAuthn PRF dance, shared by adding a key (registerWebauthnKey) and joining a group
// with one (enrollment). Chromium honours only the `prf` extension (not raw hmacGetSecret),
// so the option objects are cast. See docs/security-keys.md, docs/p2p-sync.md.

import { SecurityKeyError } from "../adapters/security-key";
import { bytesToBase64Url } from "../util/bytes";
import { LEN_HMAC_SECRET_SALT } from "../vault-format";
import { isHeldByBramble } from "./slot-policy";

/** True where the platform can do WebAuthn at all (false in mobile webviews, etc.). */
export function isWebauthnAvailable(): boolean {
	return typeof window !== "undefined" && typeof window.PublicKeyCredential !== "undefined";
}

// A platform may intercept all browser WebAuthn while active (the Chromium extension's
// passkey provider via chrome.webAuthenticationProxy), which would hijack our own PRF
// ceremony and fail unlock. The platform installs a pauser that detaches that
// interception around the navigator.credentials call; the default runs it unchanged.
// See docs/passkey-provider.md.
type WebauthnPauser = <T>(run: () => Promise<T>) => Promise<T>;
let pauseHostInterception: WebauthnPauser = (run) => run();
export function setWebauthnInterceptionPauser(pauser: WebauthnPauser): void {
	pauseHostInterception = pauser;
}

// Platform authenticators register under a SHARED explicit rpID on both browsers, so a key made
// in Chrome unlocks in Firefox: Apple Passwords syncs the credential and Windows Hello is an OS
// store both browsers reach, so a matching rpID is all that is missing. Chrome M122+ and Firefox
// 150+ both let an extension claim an rpID that a host_permissions origin could claim, so this
// is supported on both, not a trick.
//
// Chromium's security keys deliberately do NOT move: they keep the implicit extension-id rpID,
// because changing it would invalidate every already-registered key, and slots never travel
// between browsers, so there is no roaming to win. Where the implicit rpID is unusable (Firefox,
// the desktop app) security keys take the shared one too. The platform installs the value, the
// same way it installs the pauser above. See docs/security-keys-desktop-firefox.md.
let platformRpId: string | undefined;
// Whether the implicit rpID (the extension's own origin) can be used at all. Firefox rejects a
// moz-extension:// origin as an RP outright - it does not miss, it throws SecurityError - so
// offering it there is not a cheap wrong guess but a hard failure. Chromium's implicit rpID is
// what every existing security key is registered under, so it stays.
let implicitRpIdUsable = true;
export function setWebauthnRpId(
	rpId: string | undefined,
	opts: { implicitUsable?: boolean } = {},
): void {
	platformRpId = rpId;
	implicitRpIdUsable = opts.implicitUsable ?? true;
}

/**
 * Whether ANY rpID is usable here. False leaves nothing to register against, so the UI must hide
 * rather than offer a button that always throws.
 *
 * The case that matters is Firefox before 150: it refuses its own moz-extension:// origin as an
 * RP, and only gained the ability to claim an rpID from `host_permissions` in 150. The manifest
 * supports 128+, so those users exist and would otherwise see a section that fails every time
 * with "The operation is insecure". The shell installs no rpID for them.
 */
export function webauthnUnlockPossible(): boolean {
	return platformRpId !== undefined || implicitRpIdUsable;
}

/** The rpID a given kind registers under; undefined means the implicit extension origin. */
export function rpIdFor(kind: WebauthnKeyKind): string | undefined {
	if (kind === "platform") return platformRpId;
	return implicitRpIdUsable ? undefined : platformRpId;
}

/**
 * Unlock cannot tell which rpID a slot belongs to (the vault file does not record it), so it may
 * have to try both. Ordered by what this device knows it registered, so the common single-kind
 * vault still costs one prompt; a vault holding both kinds costs two when the first guess is
 * wrong. See docs/security-keys.md.
 */
export function unlockRpIdOrder(hasPlatformKey: boolean): (string | undefined)[] {
	const order = hasPlatformKey ? [platformRpId, undefined] : [undefined, platformRpId];
	const deduped = order.filter((v, i) => order.indexOf(v) === i);
	const usable = deduped.filter((v) => v !== undefined || implicitRpIdUsable);
	// Never return nothing: a platform with no explicit rpID installed has only the implicit one,
	// whatever we think of it.
	return usable.length > 0 ? usable : [undefined];
}

/**
 * Which authenticator mints the slot. Both produce the same webauthn slot; only the
 * ceremony options differ, and incompatibly so, which is why the caller has to choose up
 * front rather than letting the OS dialog decide:
 *
 * - `platform` (Touch ID / Windows Hello) REQUIRES a discoverable credential; Apple
 *   Passwords will not answer otherwise. UV is required because a secret released without
 *   the biometric defeats the point.
 * - `securityKey` (YubiKey) must stay non-discoverable: the unlock handle lives in the
 *   vault file, and resident slots on a key are few, need a PIN, and cannot be deleted
 *   from here.
 *
 * `residentKey: "preferred"` is not a middle ground - a YubiKey would happily burn a
 * resident slot. See docs/security-keys.md.
 */
export type WebauthnKeyKind = "securityKey" | "platform";

export interface CeremonyOptions {
	kind: WebauthnKeyKind;
	/**
	 * Explicit rpID. Chromium leaves this undefined and uses the implicit extension origin,
	 * which must never change or every registered key stops unlocking. Firefox rejects its
	 * own `moz-extension://` origin as an RP and needs a domain from `host_permissions`
	 * instead. See docs/firefox-port.md.
	 */
	rpId?: string;
	/** The key's PIN, typed into Bramble where the platform has no dialog of its own (desktop).
	 * Browsers ask for it themselves and never see it. */
	pin?: string;
	/** A first PIN for a key that has none, set before the key is added with it. */
	newPin?: string;
	/** Credential ids this vault already holds: a key that has one refuses to be added again. */
	exclude?: Uint8Array[];
}

/** A registered credential: its id, the PRF salt, and the derived hmac-secret (KEK material). */
export interface WebauthnCredential {
	credentialId: Uint8Array;
	salt: Uint8Array;
	hmacSecret: Uint8Array;
	/**
	 * The credential is backed up by its provider, so it is NOT bound to this machine.
	 * Apple Passwords syncs across the account (every Mac unlocks); Windows Hello does not.
	 * Read off authData rather than guessed from the OS, and only used for UI copy.
	 */
	synced: boolean;
	/** The read that produced `hmacSecret` verified the user (a PIN or biometric). A key returns a
	 * different secret without verification, so unlock has to ask the same way. */
	uv: boolean;
}

function selectionFor(kind: WebauthnKeyKind): AuthenticatorSelectionCriteria {
	return kind === "platform"
		? {
				authenticatorAttachment: "platform",
				residentKey: "required",
				userVerification: "required",
			}
		: // "required": a key returns a different secret with and without its PIN, so a key added
			// without one would stop unlocking once a PIN is set. See "Keys use their PIN" in
			// docs/security-keys-desktop-firefox.md.
			{ residentKey: "discouraged", userVerification: "required" };
}

/** authData's flags byte (after the 32-byte rpIdHash); 0 when the response has none. */
function authFlags(authData: ArrayBuffer | undefined): number {
	if (!authData) return 0;
	const bytes = new Uint8Array(authData);
	return bytes.length > 32 ? bytes[32]! : 0;
}
const FLAG_UV = 0x04;
/** Backup state: set when the provider syncs this credential. */
const FLAG_BS = 0x10;

/** What a backend's create() learned. `prfFirst` is set only by a key that can evaluate PRF at
 * create; the rest need a second ceremony. */
export interface BackendCreateResult {
	rawId: Uint8Array;
	prfEnabled?: boolean;
	prfFirst?: Uint8Array;
	uv: boolean;
	synced: boolean;
}

export interface BackendGetResult {
	rawId: Uint8Array;
	prfFirst?: Uint8Array;
	uv: boolean;
}

/**
 * Who actually talks to the authenticator. The browsers use navigator.credentials; the desktop
 * app, whose webview has no usable WebAuthn, installs one that reaches the key natively. Errors
 * follow WebAuthn's: a cancel or timeout is a DOMException named NotAllowedError, so the copy
 * above the seam applies to every backend alike. See docs/security-keys-desktop-firefox.md.
 */
export interface WebauthnBackend {
	create(o: {
		rpId?: string;
		userName: string;
		userId: Uint8Array;
		salt: Uint8Array;
		selection: AuthenticatorSelectionCriteria;
		/** Only where the platform takes the PIN in Bramble (desktop); see CeremonyOptions. */
		pin?: string;
		newPin?: string;
		exclude?: Uint8Array[];
	}): Promise<BackendCreateResult>;
	get(o: {
		rpId?: string;
		allow: PrfAllow[];
		salt: Uint8Array;
		userVerification: UserVerificationRequirement;
		pin?: string;
	}): Promise<BackendGetResult>;
}

function randomBytes(n: number): Uint8Array {
	const bytes = new Uint8Array(n);
	globalThis.crypto.getRandomValues(bytes);
	return bytes;
}

export const browserBackend: WebauthnBackend = {
	async create({ rpId, userName, userId, salt, selection, exclude = [] }) {
		const created = (await pauseHostInterception(() =>
			navigator.credentials.create({
				publicKey: {
					challenge: randomBytes(32) as BufferSource,
					rp: rpId ? { name: "Vault", id: rpId } : { name: "Vault" },
					// The name is what the passkey sheet and Bramble Desktop show for this key.
					user: { id: userId as BufferSource, name: userName, displayName: userName },
					pubKeyCredParams: [
						{ type: "public-key", alg: -7 }, // ES256
						{ type: "public-key", alg: -257 }, // RS256
					],
					authenticatorSelection: selection,
					// A key that holds one of these refuses, so the same key is never added twice.
					excludeCredentials: exclude.map((id) => ({
						type: "public-key",
						id: id as BufferSource,
					})),
					attestation: "none",
					extensions: {
						prf: { eval: { first: salt as BufferSource } },
					} as unknown as AuthenticationExtensionsClientInputs,
				},
			}),
		)) as PublicKeyCredential | null;
		if (!created) throw new Error("Authenticator returned no credential.");
		const ext = created.getClientExtensionResults() as {
			prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
		};
		const first = ext.prf?.results?.first;
		const flags = authFlags(
			(created.response as AuthenticatorAttestationResponse).getAuthenticatorData?.(),
		);
		return {
			rawId: new Uint8Array(created.rawId),
			prfEnabled: ext.prf?.enabled,
			...(first ? { prfFirst: new Uint8Array(first) } : {}),
			uv: (flags & FLAG_UV) !== 0,
			synced: (flags & FLAG_BS) !== 0,
		};
	},

	async get({ rpId, allow, salt, userVerification }) {
		const perCredential = allow.filter((s) => s.salt);
		const publicKey = {
			challenge: randomBytes(32) as BufferSource,
			...(rpId ? { rpId } : {}),
			allowCredentials: allow.map((s) => ({
				type: "public-key",
				id: s.credentialId as BufferSource,
			})),
			userVerification,
			extensions: {
				prf: {
					eval: { first: salt as BufferSource },
					...(perCredential.length > 0
						? {
								evalByCredential: Object.fromEntries(
									perCredential.map((s) => [
										bytesToBase64Url(s.credentialId),
										{ first: s.salt as BufferSource },
									]),
								),
							}
						: {}),
				},
			},
		} as unknown as PublicKeyCredentialRequestOptions;
		const credential = (await pauseHostInterception(() =>
			navigator.credentials.get({ publicKey }),
		)) as PublicKeyCredential | null;
		// With an allow list a browser rejects rather than resolving null, so a null is the same
		// "nothing answered".
		if (!credential) throw new DOMException("No credential was returned.", "NotAllowedError");
		const ext = credential.getClientExtensionResults() as {
			prf?: { results?: { first?: ArrayBuffer } };
		};
		const first = ext.prf?.results?.first;
		const flags = authFlags(
			(credential.response as AuthenticatorAssertionResponse | undefined)?.authenticatorData,
		);
		return {
			rawId: new Uint8Array(credential.rawId),
			...(first ? { prfFirst: new Uint8Array(first) } : {}),
			uv: (flags & FLAG_UV) !== 0,
		};
	},
};

let backend: WebauthnBackend = browserBackend;
export function setWebauthnBackend(b: WebauthnBackend): void {
	backend = b;
}

/**
 * A ceremony completed but the authenticator gave us nothing to derive a KEK from, so the
 * slot cannot be minted. On the platform path this is the common failure and it is a user
 * choice, not a hardware limit: the browsers' own passkey stores create a perfectly good
 * user-verified credential and then decline PRF.
 */
function noPrfError(kind: WebauthnKeyKind): Error {
	// Windows Hello itself has no PRF before Windows 11 25H2 with KB5077181 (#336).
	if (kind === "platform" && /Windows/.test(globalThis.navigator?.userAgent ?? "")) {
		return new Error(
			"Windows Hello on this PC can't unlock your vault. It needs Windows 11 version 25H2 with the latest updates. If you saved the passkey somewhere else, try again and choose Windows Hello.",
		);
	}
	if (kind === "platform") {
		return new Error(
			"That passkey provider can't unlock your vault. Try again and choose iCloud Keychain or Windows Hello rather than saving the passkey to your browser.",
		);
	}
	// Firefox on a Mac reaches a key through Apple's API, which hands over its secret only from
	// macOS 26.4 (Mozilla bug 2036607). Its UA freezes the macOS version, so say what it needs.
	return new Error(
		firefoxOnMac()
			? "Firefox on a Mac needs macOS 26.4 or later to unlock with a security key."
			: "This authenticator didn't return a PRF secret. Try a YubiKey 5+ or Windows Hello.",
	);
}

function firefoxOnMac(): boolean {
	const ua = globalThis.navigator?.userAgent ?? "";
	return /Firefox\//.test(ua) && /Macintosh/.test(ua);
}

/**
 * A key registered in one browser cannot unlock in the other, because the two use different
 * rpIDs: Chromium the implicit extension id, Firefox an explicit domain. Both browsers can
 * therefore hold slots the local authenticator will not match, and nothing in the vault file
 * says which is which. Local labels do not help either - they live in per-browser extension
 * storage, so a foreign slot is simply absent rather than marked, and a filter would never
 * fire.
 *
 * WebAuthn also refuses to distinguish "user cancelled" from "nothing matched" (both are a
 * bare NotAllowedError, deliberately, so a site cannot probe which credentials you hold). So
 * the honest message names both possibilities rather than guessing.
 */
const UNLOCK_FAILED =
	"No key was used to unlock. If you dismissed the prompt, try again. Keys are registered per browser, so one added in a different browser won't work here - add a key in this browser, or use your master password.";

// The secret came from a read that skipped the PIN, which a later unlock asking for the PIN could
// not reproduce. "required" should prevent it; this is the guard for an authenticator that ignores it.
const NO_PIN =
	"This key didn't ask for its PIN, so it can't unlock your vault. Try again and enter its PIN.";

// A key Bramble Desktop holds also fails this way once it is removed there.
const UNLOCK_FAILED_HELD =
	"No key was used to unlock. If you dismissed the prompt, try again. If you removed this browser's key in Bramble Desktop, remove it here too, under Tap to unlock, after unlocking with your master password.";

/** A credential get() may answer with; its own `salt`, when known, overrides the shared one. */
export interface PrfAllow {
	credentialId: Uint8Array;
	salt?: Uint8Array;
}

function unlockFailed(allow: PrfAllow[]): string {
	return allow.some((a) => isHeldByBramble(a.credentialId)) ? UNLOCK_FAILED_HELD : UNLOCK_FAILED;
}

/**
 * get() against the allowed credentials; returns the tapped rawId + PRF secret. Each key has its
 * own salt, so they go per credential (`evalByCredential`): whichever key the user picks answers
 * with its own salt, and a vault with several keys still costs one prompt.
 */
export async function getPrfSecret(
	allow: PrfAllow[],
	salt: Uint8Array,
	opts: {
		rpId?: string;
		forUnlock?: boolean;
		userVerification?: UserVerificationRequirement;
		pin?: string;
		kind?: WebauthnKeyKind;
	} = {},
): Promise<{ rawId: Uint8Array; hmacSecret: Uint8Array; uv: boolean }> {
	let got: BackendGetResult;
	try {
		got = await backend.get({
			rpId: opts.rpId,
			allow,
			salt,
			userVerification: opts.userVerification ?? "preferred",
			...(opts.pin ? { pin: opts.pin } : {}),
		});
	} catch (e) {
		// Only on the unlock path: during registration the credential was just created, so a
		// refusal there means something else and should surface as itself.
		if (opts.forUnlock && (e as { name?: string })?.name === "NotAllowedError") {
			// The WebAuthn error stays behind the message: the desktop words its own.
			throw new Error(unlockFailed(allow), { cause: e });
		}
		throw e;
	}
	if (!got.prfFirst) throw noPrfError(opts.kind ?? "securityKey");
	return { rawId: got.rawId, hmacSecret: got.prfFirst, uv: got.uv };
}

/**
 * Unlock across both rpIDs. A vault can hold platform slots (shared rpID) and security-key slots
 * (implicit rpID) at once, and the vault file does not record which is which, so the wrong guess
 * has to be survivable rather than fatal.
 *
 * Only the LAST candidate may report failure. An earlier one failing means "no credential for
 * this rpID", which is not something to tell the user about when another prompt is coming. Any
 * error that is not NotAllowedError is a real fault (the passkey proxy, a dead authenticator) and
 * is rethrown immediately rather than burning the user's second prompt on it.
 */
export async function getPrfSecretAcrossRpIds(
	allow: PrfAllow[],
	salt: Uint8Array,
	candidates: (string | undefined)[],
	userVerification: UserVerificationRequirement = "preferred",
	pin?: string,
): Promise<{ rawId: Uint8Array; hmacSecret: Uint8Array; uv: boolean; rpId: string | undefined }> {
	let lastError: unknown;
	for (let i = 0; i < candidates.length; i++) {
		const rpId = candidates[i];
		const isLast = i === candidates.length - 1;
		try {
			const got = await getPrfSecret(allow, salt, {
				rpId,
				forUnlock: isLast,
				userVerification,
				pin,
			});
			return { ...got, rpId };
		} catch (e) {
			if (isLast) throw e;
			// NotAllowedError is "nothing matched"; SecurityError is "this origin may not claim
			// that rpID at all". Both mean try the next one. Anything else is a real fault worth
			// surfacing now rather than after a second doomed prompt.
			const name = (e as { name?: string })?.name;
			if (name !== "NotAllowedError" && name !== "SecurityError") throw e;
			lastError = e;
		}
	}
	throw lastError ?? new Error("No rpID to try.");
}

/**
 * create() a fresh PRF credential and obtain its secret. Platform authenticators evaluate
 * PRF during create, so registering Touch ID / Windows Hello is one tap. Most security keys
 * lack that capability (`hmac-secret-mc`) and need a second get() to read the secret; PRF is
 * deterministic, so the value matches and the persisted slot unlocks identically.
 */
export async function createPrfCredential(
	label: string,
	opts: CeremonyOptions = { kind: "securityKey" },
): Promise<WebauthnCredential> {
	const salt = randomBytes(LEN_HMAC_SECRET_SALT);
	const rpId = opts.rpId ?? rpIdFor(opts.kind);
	const selection = selectionFor(opts.kind);
	try {
		const created = await backend.create({
			rpId,
			userName: label || "Vault",
			userId: randomBytes(16),
			salt,
			selection,
			...(opts.pin ? { pin: opts.pin } : {}),
			...(opts.newPin ? { newPin: opts.newPin } : {}),
			...(opts.exclude?.length ? { exclude: opts.exclude } : {}),
		});
		// `enabled: false` is the provider saying it has no PRF for this credential, so a
		// second tap would only fail. Bail now rather than asking for one.
		if (!created.prfFirst && created.prfEnabled === false) throw noPrfError(opts.kind);
		const read = created.prfFirst
			? { hmacSecret: created.prfFirst, uv: created.uv }
			: await getPrfSecret([{ credentialId: created.rawId }], salt, {
					rpId,
					kind: opts.kind,
					userVerification: selection.userVerification,
					pin: opts.newPin ?? opts.pin,
				});
		if (opts.kind === "securityKey" && !read.uv) throw new Error(NO_PIN);
		return {
			credentialId: created.rawId,
			salt,
			hmacSecret: read.hmacSecret,
			synced: created.synced,
			uv: read.uv,
		};
	} catch (e) {
		// Claiming an rpID from a host_permissions domain needs Chrome M122+ or Firefox 150+.
		// Older builds refuse the ceremony outright, as does any browser where the domain is not
		// in host_permissions. Now that BOTH browsers use the shared rpID for platform keys, this
		// message cannot name just one of them.
		if (rpId && (e as { name?: string })?.name === "SecurityError") {
			throw new Error(
				"This browser is too old to register a key for Bramble. Chrome 122 or Firefox 150 and newer are supported.",
				{ cause: e },
			);
		}
		// The key holds a credential from excludeCredentials: it already unlocks this vault.
		if ((e as { name?: string })?.name === "InvalidStateError") {
			throw new SecurityKeyError("already-added", "This key is already added to this vault.");
		}
		if ((e as { name?: string })?.name === "NotAllowedError") {
			// A key with no PIN yet is refused by a browser that cannot set one (Firefox on Linux),
			// and that refusal looks just like a cancel, so the copy names the PIN.
			throw new Error(
				opts.kind === "platform"
					? "Registration was cancelled or timed out. Please try again."
					: "Registration was cancelled or timed out. Adding a security key takes two taps: one to create the key, then a second to unlock its secret. A key also needs a PIN: if yours has none, set one first. Please try again and complete both prompts.",
				{ cause: e },
			);
		}
		throw e;
	}
}
