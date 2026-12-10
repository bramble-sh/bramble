// This device's stable sync identity and its clock. The node id is persisted
// once (via the storage adapter's meta kv) so stamps stay attributable across
// sessions; the clock itself is fine to recreate per session because wall time
// gives cross-restart monotonicity. See docs/p2p-sync.md.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "../util/bytes";
import { HybridClock } from "./hlc";

export const DEVICE_ID_KEY = "sync.deviceId";

type MetaGet = (key: string) => Promise<string | undefined>;
type MetaSet = (key: string, value: string) => Promise<void>;

/** Load this device's node id, generating and persisting one on first use. */
export async function ensureDeviceId(get: MetaGet, set: MetaSet): Promise<string> {
	const existing = await get(DEVICE_ID_KEY);
	if (existing) return existing;
	const id = globalThis.crypto.randomUUID();
	await set(DEVICE_ID_KEY, id);
	return id;
}

// Shaped so an older version can still hear the device introduce itself: at most 64 characters of
// letters, digits, "-" and "_" (roster-judge, INTRO_ID).
const BOUND_ID = /^k1-([0-9a-f]{24})-([0-9a-f]{32})$/;

/** The first 16 bytes of SHA-256 over the nonce and the key, as the key's string is sent. */
function bindingTag(nonce: Uint8Array, publicKeyB64: string): string {
	const key = new TextEncoder().encode(publicKeyB64);
	const domain = new TextEncoder().encode("bramble/device-id/1\0");
	const input = new Uint8Array(domain.length + nonce.length + key.length);
	input.set(domain);
	input.set(nonce, domain.length);
	input.set(key, domain.length + nonce.length);
	return bytesToHex(sha256(input).slice(0, 16));
}

/** A fresh device id only the holder of `publicKeyB64` can present: a joiner takes one, so it can't
 * take the id of a member the device letting it in hasn't heard of. */
export function keyBoundId(publicKeyB64: string): string {
	const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
	return `k1-${bytesToHex(nonce)}-${bindingTag(nonce, publicKeyB64)}`;
}

/** Whether `id` is in `keyBoundId`'s form, for some key. An older version's ids aren't. */
export const claimsKeyBinding = (id: string): boolean => id.startsWith("k1-");

/** Whether `id` was made by `keyBoundId` for this key. */
export function isKeyBoundId(id: string, publicKeyB64: string): boolean {
	const parts = BOUND_ID.exec(id);
	if (!parts?.[1] || !parts[2]) return false;
	return bindingTag(hexToBytes(parts[1]), publicKeyB64) === parts[2];
}

/** A clock for this device. */
export function makeClock(deviceId: string): HybridClock {
	return new HybridClock(deviceId);
}
