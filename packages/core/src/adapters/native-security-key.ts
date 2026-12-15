import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import type { WebauthnBackend } from "../vault/webauthn-ceremony";
import { SecurityKeyError, type SecurityKeyTrouble } from "./security-key";

/**
 * The backend for a platform that reaches a security key itself instead of through a browser:
 * the desktop app (Rust, src-tauri/src/security_key) and the mobile apps (the SecurityKey plugin).
 * Bytes cross as base64 and refusals come back as `{ code, message, attemptsLeft? }`, the same on
 * every one of them, so this maps both ways once. See docs/security-keys-desktop-firefox.md and
 * docs/security-keys-mobile.md.
 */

export interface NativeCreateArgs {
	rpId: string;
	userName: string;
	userIdB64: string;
	saltB64: string;
	pin?: string;
	newPin?: string;
	excludeB64?: string[];
}

export interface NativeCreateOut {
	rawIdB64: string;
	prfEnabled: boolean | null;
	prfFirstB64: string | null;
	uv: boolean;
}

export interface NativeGetArgs {
	rpId: string;
	allow: { credentialIdB64: string; saltB64: string }[];
	saltB64: string;
	userVerification: UserVerificationRequirement;
	pin?: string;
}

export interface NativeGetOut {
	rawIdB64: string;
	prfFirstB64: string | null;
	uv: boolean;
}

/** The two native calls. Each rejects with whatever the native side sent; see nativeKeyError. */
export interface NativeKeyCalls {
	create(args: NativeCreateArgs): Promise<NativeCreateOut>;
	get(args: NativeGetArgs): Promise<NativeGetOut>;
}

const PIN_TROUBLE: Record<string, SecurityKeyTrouble> = {
	PinWrong: "wrong",
	PinBlocked: "blocked",
	PinAuthBlocked: "auth-blocked",
	PinNotSet: "not-set",
	PinRequired: "required",
	PinPolicy: "policy",
	NoAccess: "no-access",
	Busy: "busy",
	AlreadyAdded: "already-added",
	NotSecurityKey: "not-security-key",
};

/** A native refusal, as core and the screens read errors: WebAuthn's NotAllowedError for a cancel
 * or timeout, so core's copy applies unchanged; PIN trouble as itself, for the screen to say in
 * place; the refusal's own message otherwise. */
export function nativeKeyError(rejection: unknown): Error {
	const { code, message, attemptsLeft } = (rejection ?? {}) as {
		code?: string;
		message?: string;
		attemptsLeft?: number;
	};
	const text = message ?? String(rejection);
	if (code === "NotAllowedError") return new DOMException(text, "NotAllowedError");
	const trouble = code ? PIN_TROUBLE[code] : undefined;
	return trouble ? new SecurityKeyError(trouble, text, attemptsLeft) : new Error(text);
}

/** Core's ceremonies over `calls`. Security keys only, with their PIN: `refusal` is what a request
 * for anything else (Touch ID as a slot, a key added without its PIN) is told. */
export function nativeWebauthnBackend(calls: NativeKeyCalls, refusal: string): WebauthnBackend {
	return {
		reachesOnlySecurityKeys: true,
		async create({ rpId, userName, userId, salt, selection, pin, newPin, exclude }) {
			if (
				selection.authenticatorAttachment === "platform" ||
				selection.userVerification !== "required"
			) {
				throw new Error(refusal);
			}
			const out = await calls.create({
				rpId: requireRpId(rpId),
				userName,
				userIdB64: bytesToBase64(userId),
				saltB64: bytesToBase64(salt),
				...(pin ? { pin } : {}),
				...(newPin ? { newPin } : {}),
				...(exclude?.length ? { excludeB64: exclude.map(bytesToBase64) } : {}),
			});
			return {
				rawId: base64ToBytes(out.rawIdB64),
				...(out.prfEnabled === null ? {} : { prfEnabled: out.prfEnabled }),
				...(out.prfFirstB64 ? { prfFirst: base64ToBytes(out.prfFirstB64) } : {}),
				uv: out.uv,
				// A security key is never backed up anywhere.
				synced: false,
				attachment: "cross-platform",
			};
		},

		async get({ rpId, allow, salt, userVerification, pin }) {
			const out = await calls.get({
				rpId: requireRpId(rpId),
				allow: allow.map((a) => ({
					credentialIdB64: bytesToBase64(a.credentialId),
					saltB64: bytesToBase64(a.salt ?? salt),
				})),
				saltB64: bytesToBase64(salt),
				userVerification,
				...(pin ? { pin } : {}),
			});
			return {
				rawId: base64ToBytes(out.rawIdB64),
				...(out.prfFirstB64 ? { prfFirst: base64ToBytes(out.prfFirstB64) } : {}),
				uv: out.uv,
				attachment: "cross-platform",
			};
		},
	};
}

/** A native platform has no implicit origin to fall back on; its installer sets the shared one. */
function requireRpId(rpId: string | undefined): string {
	if (!rpId) throw new Error("No rpID is installed for security keys.");
	return rpId;
}
