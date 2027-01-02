// The WebAuthn PRF dance, shared by adding a key (registerWebauthnKey) and joining a group
// with one (enrollment). Chromium honours only the `prf` extension (not raw hmacGetSecret),
// so the option objects are cast. See docs/security-keys.md, docs/p2p-sync.md.

import { SecurityKeyError } from "../adapters/security-key";
import { flagValue } from "../dev-flags";
import { bytesToBase64Url } from "../util/bytes";
import { LEN_HMAC_SECRET_SALT } from "../vault-format";
import { OLD_UNLOCK_RP_ID } from "./reserved-rp";
import { isHeldByBramble, type StoredKeyLabel } from "./slot-policy";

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

// Search, a WebKit browser that runs Chrome extensions, handles passkeys itself in its tabs and
// refuses any page that isn't a website, with these words. A pop-out window is one of its tabs;
// the toolbar popup is not, and works (#364). As a bare NotAllowedError it would read as a dismissed
// prompt or a key from another browser.
const HOST_REFUSED = "Passkeys need a secure page.";

/** How soon after one request the next counts as following it. */
const FOLLOW_UP_MS = 2_000;
/** How long a following request waits for focus. The system hands it back in about 0.3 s, unless
 * another app is in front. */
const FOCUS_BACK_MS = 10_000;
let lastRequestEnded = Number.NEGATIVE_INFINITY;

/**
 * A browser refuses a page that isn't in the focused window, and its system's key dialog hands the
 * focus back only after it has answered. A request that follows at once (a new key's second tap, the
 * next rpID) would be refused with no prompt, which reads as a cancel.
 */
async function focusBack(): Promise<void> {
	if (typeof document === "undefined" || document.hasFocus()) return;
	await new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			window.removeEventListener("focus", done);
			resolve();
		};
		const timer = setTimeout(done, FOCUS_BACK_MS);
		window.addEventListener("focus", done);
	});
}

/** One navigator.credentials call, with the host's interception paused around it. */
async function ceremony<T>(call: () => Promise<T>): Promise<T> {
	if (Date.now() - lastRequestEnded < FOLLOW_UP_MS) await focusBack();
	try {
		return await pauseHostInterception(call);
	} catch (e) {
		const { name, message } = (e ?? {}) as { name?: string; message?: string };
		if (name === "NotAllowedError" && message === HOST_REFUSED) {
			throw new Error("This browser only allows Tap to unlock from the Bramble icon.", {
				cause: e,
			});
		}
		throw e;
	} finally {
		lastRequestEnded = Date.now();
	}
}

// Every key registers under one SHARED explicit rpID, on every target, so a key made in one place
// unlocks in another: Apple Passwords syncs a platform credential, Windows Hello is an OS store both
// browsers reach, and a security key's slot travels with the vault (docs/security-key-sync.md).
// Chrome M122+ and Firefox 150+ both let an extension claim an rpID that a host_permissions origin
// could claim, so this is supported on both, not a trick.
//
// Chromium's security keys use the implicit extension-id rpID until the securityKeySync flag is on.
// Those already added stay registered under it, so unlock still tries it there (`implicitUsable`).
// The platform installs the value, the same way it installs the pauser above.
let platformRpId: string | undefined;
// Whether the implicit rpID (the extension's own origin) can be used at all. Firefox rejects a
// moz-extension:// origin as an RP outright - it does not miss, it throws SecurityError - so
// offering it there is not a cheap wrong guess but a hard failure. Chromium's security keys added
// before 2026-12 are registered under it, so unlock keeps trying it there.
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

/** The rpID a new key registers under; undefined means the implicit extension origin. Both kinds
 * share the explicit one, except Chromium's security keys while `securityKeySync` is off, which
 * keep the implicit one as before (docs/security-key-sync.md). */
export function rpIdFor(kind: WebauthnKeyKind): string | undefined {
	if (kind === "platform" || flagValue("securityKeySync")) return platformRpId;
	return implicitRpIdUsable ? undefined : platformRpId;
}

/**
 * The rpID a slot was added under, from its label: an explicit rpID, undefined for the implicit
 * one, or null when nothing says. Labels from before rpIDs were recorded give only the kind:
 * platform keys always used the shared rpID of that time, and security keys the implicit one
 * wherever it was usable (Chromium) and the shared one everywhere else.
 */
export function slotRpId(label: { kind?: WebauthnKeyKind; rpId?: string } | undefined) {
	if (!label) return null;
	if (label.rpId) return label.rpId;
	if (label.kind !== "platform" && implicitRpIdUsable) return undefined;
	return platformRpId && OLD_UNLOCK_RP_ID;
}

/**
 * The rpID to ask under for a key that a vault file says was added under `rpId`, "" being the
 * browser's own. Undefined where this app has no such rpID: a file never picks another one.
 */
export function askableRpId(rpId: string): { rpId: string | undefined } | undefined {
	if (rpId === "") return implicitRpIdUsable ? { rpId: undefined } : undefined;
	const ours = platformRpId !== undefined && [platformRpId, OLD_UNLOCK_RP_ID].includes(rpId);
	return ours ? { rpId } : undefined;
}

/**
 * The rpIDs an unlock asks under, in order, from each slot's (`slotRpId`). The vault file does not
 * record them, so a slot with no label may be under any, and each wrong guess costs a prompt: what
 * the labels name goes first, newest first, then the guesses, the older shared rpID ahead because
 * most such keys have it. See docs/security-keys.md.
 */
export function unlockRpIdOrder(slotRpIds: (string | undefined | null)[]): (string | undefined)[] {
	const named = new Set(slotRpIds.filter((rpId) => rpId !== null));
	const shared = platformRpId ? [OLD_UNLOCK_RP_ID, platformRpId] : [];
	const guesses = slotRpIds.includes(null) ? [...shared, undefined] : [];
	const order = [platformRpId, OLD_UNLOCK_RP_ID, undefined, ...named].filter((v) => named.has(v));
	const usable = [...new Set([...order, ...guesses])].filter(
		(v) => v !== undefined || implicitRpIdUsable,
	);
	// Never return nothing: a platform with no explicit rpID installed has only the implicit one,
	// whatever we think of it.
	return usable.length > 0 ? usable : [platformRpId];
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
	 * Explicit rpID, overriding the one the platform installed (`rpIdFor`). Absent means the
	 * installed one, the shared rpID everywhere that has one. See docs/security-keys.md.
	 */
	rpId?: string;
	/** The key's PIN, typed into Bramble where the platform has no dialog of its own (desktop).
	 * Browsers ask for it themselves and never see it. */
	pin?: string;
	/** A first PIN for a key that has none, set before the key is added with it. */
	newPin?: string;
	/** Credential ids this vault already holds: a key that has one refuses to be added again. */
	exclude?: Uint8Array[];
	/** The PRF salt its other keys use, so that one request can ask for all of them. */
	salt?: Uint8Array;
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
	/** A roaming authenticator answered (a security key, not this machine's own) and nothing backs
	 * the credential up: what lets a slot travel to the vault's other devices. */
	roaming: boolean;
}

/** A roaming authenticator answered, and nothing backs the credential up. A browser that says
 * nothing about the attachment (an older one) is not taken at its word. */
function isRoaming(attachment: string | null | undefined, synced: boolean): boolean {
	return attachment === "cross-platform" && !synced;
}

/** As `isRoaming`, or undefined when the response doesn't say what answered: an unlock records
 * only what it learned, so a later one that does say can still fill it in. */
function roamingIfSaid(
	attachment: string | null | undefined,
	synced: boolean,
): boolean | undefined {
	return attachment == null ? undefined : isRoaming(attachment, synced);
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
			// docs/security-keys-desktop-firefox.md. "cross-platform", or a browser lets Windows Hello or
			// the Mac's own authenticator answer, and that credential could not travel with the vault
			// (docs/security-key-sync.md).
			{
				authenticatorAttachment: "cross-platform",
				residentKey: "discouraged",
				userVerification: "required",
			};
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
	/** The response's `authenticatorAttachment`, where the backend reports one. */
	attachment?: string | null;
}

export interface BackendGetResult {
	rawId: Uint8Array;
	prfFirst?: Uint8Array;
	uv: boolean;
	attachment?: string | null;
	synced?: boolean;
}

/**
 * Who actually talks to the authenticator. The browsers use navigator.credentials; the desktop
 * app, whose webview has no usable WebAuthn, installs one that reaches the key natively. Errors
 * follow WebAuthn's: a cancel or timeout is a DOMException named NotAllowedError, so the copy
 * above the seam applies to every backend alike. See docs/security-keys-desktop-firefox.md.
 */
export interface WebauthnBackend {
	/** It can reach nothing but security keys (the native ones), so every key it added roams. */
	reachesOnlySecurityKeys?: boolean;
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
		const created = (await ceremony(() =>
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
			attachment: created.authenticatorAttachment,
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
				...(s.transports ? { transports: s.transports } : {}),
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
		const credential = (await ceremony(() =>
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
			attachment: credential.authenticatorAttachment,
			synced: (flags & FLAG_BS) !== 0,
		};
	},
};

let backend: WebauthnBackend = browserBackend;
export function setWebauthnBackend(b: WebauthnBackend): void {
	backend = b;
}

/** Every key this device's backend added is a security key, whatever its label says. */
export function backendReachesOnlySecurityKeys(): boolean {
	return backend.reachesOnlySecurityKeys === true;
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

function firefox(): boolean {
	return /Firefox\//.test(globalThis.navigator?.userAgent ?? "");
}

function firefoxOnMac(): boolean {
	return firefox() && /Macintosh/.test(globalThis.navigator?.userAgent ?? "");
}

// Claiming an rpID needs Chrome M122+ or Firefox 150+, and access to that domain right now.
// Firefox before 150 never gets this far: the shell installs no rpID there and the section hides.
// So on Firefox a refusal is about access. Firefox checks the host permissions the user has
// granted, not the manifest, and about:addons can switch them off; an enterprise policy can also
// restrict the domain (#361). Chrome 116-121, which the manifest still allows, is too old, and
// Chrome's site access may be cut back the same way, so its message names both.
const RP_ID_REFUSED_FIREFOX =
	"Firefox didn't let Bramble register a key. In about:addons, choose Bramble, open Permissions, and turn on “Access your data for all websites”. If your organization manages Firefox, its policy may block this.";
const RP_ID_REFUSED =
	"This browser didn't let Bramble add a key. It needs Chrome 122 or later, with Bramble allowed on all sites.";

/**
 * A key reaches a device's file only once the device has synced while open, and Chrome's keys
 * from before 2026-12 work only in Chrome (they use its implicit rpID). Either way the key the
 * user tapped is not among this file's slots, which WebAuthn reports exactly like a dismissed
 * prompt. See docs/security-key-sync.md.
 *
 * WebAuthn also refuses to distinguish "user cancelled" from "nothing matched" (both are a
 * bare NotAllowedError, deliberately, so a site cannot probe which credentials you hold). So
 * the honest message names both possibilities rather than guessing.
 */
const UNLOCK_FAILED =
	"No key was used to unlock. If you dismissed the prompt, try again. A key added on another device works here once this device has synced while unlocked, so use your master password this time.";

// The same, while keys don't travel (`securityKeySync` off).
const UNLOCK_FAILED_PER_BROWSER =
	"No key was used to unlock. If you dismissed the prompt, try again. Keys are registered per browser, so one added in a different browser won't work here - add a key in this browser, or use your master password.";

// The secret came from a read that skipped the PIN, which a later unlock asking for the PIN could
// not reproduce. "required" should prevent it; this is the guard for an authenticator that ignores it.
const NO_PIN =
	"This key didn't ask for its PIN, so it can't unlock your vault. Try again and enter its PIN.";

// A key Bramble Desktop holds also fails this way once it is removed there.
const UNLOCK_FAILED_HELD =
	"No key was used to unlock. If you dismissed the prompt, try again. If you removed this browser's key in Bramble Desktop, remove it here too, under Additional unlock methods, after unlocking with your master password.";

/** A credential get() may answer with; its own `salt`, when known, overrides the shared one. */
export interface PrfAllow {
	credentialId: Uint8Array;
	salt?: Uint8Array;
	/** What `allowKey` knows of the key: where it was added (`slotRpId`), whether it is this machine's
	 * own, and how to reach it. */
	rpId?: string | null;
	platform?: boolean;
	transports?: AuthenticatorTransport[];
}

const SECURITY_KEY_TRANSPORTS: AuthenticatorTransport[] = ["usb", "nfc", "ble"];

/**
 * How to reach a key, only where that is certain, so the browser doesn't offer every way it knows (a
 * QR code for a YubiKey). Firefox on a Mac offers the QR code unless each key says otherwise, and
 * does nothing else with this, so this machine's own keys say so there alone: another browser could
 * stop looking for one that a different app holds.
 */
function transportsOf(
	credentialId: Uint8Array,
	label: StoredKeyLabel | undefined,
): AuthenticatorTransport[] | undefined {
	if (label?.kind === "securityKey" && label.roaming) return SECURITY_KEY_TRANSPORTS;
	if (!firefoxOnMac()) return undefined;
	const onlyHere = label?.kind === "platform" && label.synced === false;
	return onlyHere || isHeldByBramble(credentialId) ? ["internal"] : undefined;
}

/** A slot as get() is to ask for it, with what its label says. */
export function allowKey(
	slot: { credentialId: Uint8Array; salt: Uint8Array },
	label: StoredKeyLabel | undefined,
): PrfAllow & { salt: Uint8Array } {
	return {
		credentialId: slot.credentialId,
		salt: slot.salt,
		rpId: slotRpId(label),
		platform: label?.kind === "platform" || isHeldByBramble(slot.credentialId),
		transports: transportsOf(slot.credentialId, label),
	};
}

/**
 * The order to name keys in under one rpID: those added under it, then those nothing describes, and
 * a security key before this machine's own. Apple's code (iOS, and Firefox on a Mac) gives whichever
 * security key answers the salt of the first key named, so with another first, unlock asks twice.
 */
function askOrder(allow: PrfAllow[], rpId: string | undefined): PrfAllow[] {
	const rank = (key: PrfAllow) =>
		(key.rpId === rpId ? 0 : key.rpId === null ? 2 : 4) + (key.platform ? 1 : 0);
	return [...allow].sort((a, b) => rank(a) - rank(b));
}

function unlockFailed(allow: PrfAllow[]): string {
	if (allow.some((a) => isHeldByBramble(a.credentialId))) return UNLOCK_FAILED_HELD;
	return flagValue("securityKeySync") ? UNLOCK_FAILED : UNLOCK_FAILED_PER_BROWSER;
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
): Promise<{ rawId: Uint8Array; hmacSecret: Uint8Array; uv: boolean; roaming?: boolean }> {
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
	return {
		rawId: got.rawId,
		hmacSecret: got.prfFirst,
		uv: got.uv,
		...(() => {
			const roaming = roamingIfSaid(got.attachment, got.synced ?? false);
			return roaming === undefined ? {} : { roaming };
		})(),
	};
}

/** How many key requests the app itself has called off. */
let calledOff = 0;
/** For whatever ends a key request from inside the app (a lock, the screen's Cancel). The key answers
 * that as it does "nothing matched", which would send an unlock on to ask under its next rpID. */
export function stopAskingForKeys(): void {
	calledOff++;
}

/**
 * Unlock across the rpIDs. A vault can hold slots under the shared rpID, the shared one before it
 * and, in Chromium, the implicit one at once, and a slot with no label may be under any, so the
 * wrong guess has to be survivable rather than fatal.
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
): Promise<{
	rawId: Uint8Array;
	hmacSecret: Uint8Array;
	uv: boolean;
	roaming?: boolean;
	rpId: string | undefined;
}> {
	let lastError: unknown;
	const before = calledOff;
	for (let i = 0; i < candidates.length; i++) {
		const rpId = candidates[i];
		const isLast = i === candidates.length - 1;
		try {
			const keys = askOrder(allow, rpId);
			const got = await getPrfSecret(keys, keys[0]?.salt ?? salt, {
				rpId,
				forUnlock: isLast,
				userVerification,
				pin,
			});
			return { ...got, rpId };
		} catch (e) {
			if (isLast || calledOff !== before) throw e;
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
	const salt = opts.salt ?? randomBytes(LEN_HMAC_SECRET_SALT);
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
		// What answered the create: the second read only confirms the same credential.
		const roaming = isRoaming(created.attachment, created.synced);
		const read = created.prfFirst
			? { hmacSecret: created.prfFirst, uv: created.uv }
			: await getPrfSecret(
					[
						{
							credentialId: created.rawId,
							...(roaming ? { transports: SECURITY_KEY_TRANSPORTS } : {}),
						},
					],
					salt,
					{
						rpId,
						kind: opts.kind,
						userVerification: selection.userVerification,
						pin: opts.newPin ?? opts.pin,
					},
				);
		if (opts.kind === "securityKey" && !read.uv) throw new Error(NO_PIN);
		return {
			credentialId: created.rawId,
			salt,
			hmacSecret: read.hmacSecret,
			synced: created.synced,
			uv: read.uv,
			roaming,
		};
	} catch (e) {
		// The browser would not let this origin claim the rpID; see RP_ID_REFUSED_FIREFOX.
		if (rpId && (e as { name?: string })?.name === "SecurityError") {
			throw new Error(firefox() ? RP_ID_REFUSED_FIREFOX : RP_ID_REFUSED, { cause: e });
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
