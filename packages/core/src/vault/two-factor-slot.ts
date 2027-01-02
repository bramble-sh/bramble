// What a two-factor slot (kind 0x04) asks for. The Rust core is given the whole payload and is what
// opens it (core-rust/src/two_factor.rs); this only says which second factor to prompt for, and
// refuses exactly the payloads the core does.
//
//   layout(1) kdf(1) factor(1) slotId(16) salt(16) n(2, BE) params(n) then 152 sealed bytes
//
// Where more than one person's password opens the file, each person's slots sit together in one, so
// that nobody's is taken for a leftover of somebody else's:
//
//   layout(1) = 2, personId(16) count(1) then count times: length(2, BE) and a whole slot as above

import { base64ToBytes, bytesToBase64, bytesToHex } from "../util/bytes";
import {
	findPasswordSlots,
	type OpaqueSlot,
	SLOT_KIND_TWO_FACTOR,
	type Slot,
	type VaultBlob,
} from "../vault-format";

const LAYOUT = 1;
const LAYOUT_PERSON = 2;
const PERSON_ID_LEN = 16;
const PERSON_HEAD_LEN = 1 + PERSON_ID_LEN + 1;
const KDF_ARGON2ID = 1;
export const FACTOR_SECURITY_KEY = 1;
const FACTOR_DEVICE = 2;
export const FACTOR_KEY_FILE = 3;

const SALT_AT = 19;
const PARAMS_LEN_AT = 35;
const PARAMS_AT = 37;
/** verifier(32) wrapIv(12) wrappedVek(48) sealedIv(12) sealed(48) */
const TAIL_LEN = 152;

const PRF_SALT_LEN = 32;
const MAX_CREDENTIAL_ID = 1023;
const FLAG_PIN = 1;
const FLAG_ONLY_HERE = 2;
const KEY_ID = /^[0-9A-HJKMNP-TV-Z]{4}$/;

export type Factor =
	| {
			kind: "security-key";
			credentialId: Uint8Array;
			prfSalt: Uint8Array;
			/** The key's PIN or a fingerprint was given when it was added. It answers with another secret
			 * without one, so an unlock asks the same way. */
			pin: boolean;
			/** It answers only on the device or account that made it (Touch ID, Windows Hello). */
			onlyHere: boolean;
			/** The rpID it was added under; "" for the browser's own. */
			rpId: string;
	  }
	| { kind: "this-device"; deviceKeyId: string }
	| { kind: "key-file"; keyId: string };

export interface TwoFactorSlot {
	/** The slot as the file holds it. */
	payload: Uint8Array;
	/** For the password: every slot of one password shares it. */
	salt: Uint8Array;
	factor: Factor;
}

function parseFactor(factor: number, params: Uint8Array): Factor | null {
	switch (factor) {
		case FACTOR_DEVICE:
			return params.length === 16 ? { kind: "this-device", deviceKeyId: bytesToHex(params) } : null;
		case FACTOR_KEY_FILE: {
			const keyId = String.fromCharCode(...params);
			return KEY_ID.test(keyId) ? { kind: "key-file", keyId } : null;
		}
		case FACTOR_SECURITY_KEY: {
			// flags(1) prfSalt(32) rpIdLen(1) rpId credentialId(1 to 1023)
			const flags = params[0] ?? 0;
			const rpIdAt = 1 + PRF_SALT_LEN + 1;
			const credentialAt = rpIdAt + (params[rpIdAt - 1] ?? 0);
			const credentialLen = params.length - credentialAt;
			if (credentialLen < 1 || credentialLen > MAX_CREDENTIAL_ID) return null;
			if ((flags & ~(FLAG_PIN | FLAG_ONLY_HERE)) !== 0) return null;
			const rpId = params.slice(rpIdAt, credentialAt);
			if (rpId.some((c) => c < 0x21 || c > 0x7e)) return null;
			return {
				kind: "security-key",
				credentialId: params.slice(credentialAt),
				prfSalt: params.slice(1, 1 + PRF_SALT_LEN),
				pin: (flags & FLAG_PIN) !== 0,
				onlyHere: (flags & FLAG_ONLY_HERE) !== 0,
				rpId: String.fromCharCode(...rpId),
			};
		}
		default:
			return null;
	}
}

/** The params of a security key's slot, as `parseFactor` reads them back. */
export function securityKeyParams(
	key: Omit<Extract<Factor, { kind: "security-key" }>, "kind">,
): Uint8Array {
	const rpId = new TextEncoder().encode(key.rpId);
	return Uint8Array.from([
		(key.pin ? FLAG_PIN : 0) | (key.onlyHere ? FLAG_ONLY_HERE : 0),
		...key.prfSalt,
		rpId.length,
		...rpId,
		...key.credentialId,
	]);
}

/** What a factor to make a slot with is. Null where no slot could be used. */
export function factorOf(factor: number, paramsB64: string): Factor | null {
	return parseFactor(factor, base64ToBytes(paramsB64));
}

/** Names a slot's factor: two slots with the same one ask for the same key or file. */
export function factorIdOf(payload: Uint8Array): string {
	const n = (payload[PARAMS_LEN_AT]! << 8) | payload[PARAMS_LEN_AT + 1]!;
	return factorId(payload[2]!, bytesToBase64(payload.slice(PARAMS_AT, PARAMS_AT + n)));
}

export const factorId = (factor: number, paramsB64: string): string => `${factor}:${paramsB64}`;

/** Null for a slot this build can't use, which stays in the file as it is. */
export function parseTwoFactorSlot(payload: Uint8Array): TwoFactorSlot | null {
	if (payload.length < PARAMS_AT + TAIL_LEN) return null;
	if (payload[0] !== LAYOUT || payload[1] !== KDF_ARGON2ID) return null;
	const n = (payload[PARAMS_LEN_AT]! << 8) | payload[PARAMS_LEN_AT + 1]!;
	if (payload.length !== PARAMS_AT + n + TAIL_LEN) return null;
	const factor = parseFactor(payload[2]!, payload.slice(PARAMS_AT, PARAMS_AT + n));
	return factor && { payload, salt: payload.slice(SALT_AT, PARAMS_LEN_AT), factor };
}

/** One person's two-factor slots, in a file more than one person's password opens. */
export interface PersonSlot {
	personId: Uint8Array;
	/** Each as it would be in a slot of its own. */
	payloads: Uint8Array[];
}

const isPersonSlot = (payload: Uint8Array): boolean => payload[0] === LAYOUT_PERSON;

/** Null for one this build can't take apart, which stays in the file as it is. */
function readPersonSlot(payload: Uint8Array): PersonSlot | null {
	if (!isPersonSlot(payload) || payload.length < PERSON_HEAD_LEN) return null;
	const payloads: Uint8Array[] = [];
	let at = PERSON_HEAD_LEN;
	for (let left = payload[PERSON_HEAD_LEN - 1]!; left > 0; left--) {
		if (at + 2 > payload.length) return null;
		const end = at + 2 + ((payload[at]! << 8) | payload[at + 1]!);
		if (end > payload.length) return null;
		payloads.push(payload.slice(at + 2, end));
		at = end;
	}
	if (at !== payload.length || payloads.length === 0) return null;
	return { personId: payload.slice(1, 1 + PERSON_ID_LEN), payloads };
}

export function personSlotPayload({ personId, payloads }: PersonSlot): Uint8Array {
	return Uint8Array.from([
		LAYOUT_PERSON,
		...personId,
		payloads.length,
		...payloads.flatMap((p) => [p.length >> 8, p.length & 0xff, ...p]),
	]);
}

export const isTwoFactor = (slot: Slot): slot is OpaqueSlot => slot.kind === SLOT_KIND_TWO_FACTOR;

/** The two-factor slots in one slot of the file. */
const payloadsIn = (payload: Uint8Array): Uint8Array[] =>
	readPersonSlot(payload)?.payloads ?? [payload];

/** `payload` with each two-factor slot in it as `change` returns it, or left out where that's null.
 * Null when none is left. */
export function changeTwoFactorSlots(
	payload: Uint8Array,
	change: (payload: Uint8Array) => Uint8Array | null,
): Uint8Array | null {
	const person = readPersonSlot(payload);
	if (!person) return change(payload);
	const payloads = person.payloads.flatMap((p) => change(p) ?? []);
	return payloads.length > 0 ? personSlotPayload({ ...person, payloads }) : null;
}

/** Whether more than one person's master password may open this file. Then no slot says whose
 * password was just typed until it opens, and one that doesn't open is no leftover. */
export function isShared(blob: VaultBlob): boolean {
	return (
		findPasswordSlots(blob).length > 1 ||
		blob.slots.some((slot) => isTwoFactor(slot) && isPersonSlot(slot.payload))
	);
}

export const isUsableTwoFactor = (slot: Slot): boolean =>
	isTwoFactor(slot) && payloadsIn(slot.payload).some((p) => parseTwoFactorSlot(p) !== null);

/** Every two-factor slot's payload, whether or not this build can use it. */
export function twoFactorPayloads(blob: VaultBlob): Uint8Array[] {
	return blob.slots.filter(isTwoFactor).flatMap((slot) => payloadsIn(slot.payload));
}

/** The two-factor slots this build can use. */
export function findTwoFactorSlots(blob: VaultBlob): TwoFactorSlot[] {
	return twoFactorPayloads(blob).flatMap((payload) => parseTwoFactorSlot(payload) ?? []);
}
