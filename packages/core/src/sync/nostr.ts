// Nostr signaling codec: build, sign, and verify the ephemeral events that carry
// WebRTC SDP/ICE between peers via a relay. The relay sees only ciphertext: the
// payload is encrypted under the group key and addressed by a room id derived
// from it. secp256k1 signing is injected (the wasm nostr_* exports), so this
// module is platform-free and testable. See docs/p2p-sync.md.

import { hkdfSubkey, openAesGcm, sealAesGcm } from "../util/aead";
import { base64ToBytes, bytesToBase64, bytesToHex } from "../util/bytes";
import { sha256Hex } from "../util/hash";

const EPHEMERAL_KIND = 20000;
const ROOM_LABEL = "bramble/signal";
const ROOM_TAG = "d";

// Domain-separation contexts so the room-id MAC key, the signaling AES key and the sync
// handshake's PSK are independent subkeys of the group key, never the same raw bytes fed to
// two primitives.
const ROOM_KDF_INFO = "bramble/room-id";
const SIGNAL_KDF_INFO = "bramble/signal-key";
const KK_PSK_KDF_INFO = "bramble/sync/kk-psk/v1";

export interface NostrEvent {
	id: string;
	pubkey: string;
	created_at: number;
	kind: number;
	tags: string[][];
	content: string;
	sig: string;
}

export interface NostrFilter {
	kinds?: number[];
	authors?: string[];
	[tag: `#${string}`]: string[] | undefined;
}

/** Signs the 32-byte event id with the group's Nostr key (schnorr, hex out). */
export interface NostrSigner {
	pubkeyHex: string;
	sign(eventIdHex: string): Promise<string>;
}

/** Verifies a schnorr signature over an event id. */
export interface NostrVerifier {
	verify(pubkeyHex: string, eventIdHex: string, sigHex: string): Promise<boolean>;
}

// crypto.subtle wants BufferSource; our Uint8Arrays are ArrayBufferLike-backed,
// which newer TS lib.dom types reject without a cast.
const buf = (b: Uint8Array): BufferSource => b as BufferSource;

/** The key a sync session mixes into its handshake (KKpsk2), so recording it today and breaking
 * X25519 later doesn't open it: only the group's devices hold the group key. See
 * docs/post-quantum.md. */
export function deriveKkPsk(groupKey: Uint8Array): Promise<Uint8Array> {
	return hkdfSubkey(groupKey, KK_PSK_KDF_INFO);
}

/** The NIP-01 canonical serialization an event id is the sha256 of. */
export function serializeForId(e: Omit<NostrEvent, "id" | "sig">): string {
	return JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]);
}

/** The event id: sha256 of the canonical serialization, lowercase hex. */
export function computeEventId(e: Omit<NostrEvent, "id" | "sig">): Promise<string> {
	return sha256Hex(new TextEncoder().encode(serializeForId(e)));
}

/** Room id = HMAC-SHA256(k_room, label[:epoch]), hex, where k_room is an HKDF subkey of
 * the group key. Unguessable without the group key. Distinct labels give distinct rooms so
 * enrollment and ongoing sync don't collide. Passing an epoch rotates the room over time so
 * a relay can't link a group's activity across epochs (see docs/firefox-port.md). */
export async function deriveRoomId(
	groupKey: Uint8Array,
	label = ROOM_LABEL,
	epoch?: number,
): Promise<string> {
	const macKey = await hkdfSubkey(groupKey, ROOM_KDF_INFO);
	const key = await crypto.subtle.importKey(
		"raw",
		buf(macKey),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const message = epoch === undefined ? label : `${label}:${epoch}`;
	const mac = await crypto.subtle.sign("HMAC", key, buf(new TextEncoder().encode(message)));
	return bytesToHex(new Uint8Array(mac));
}

/** Encrypt a signaling payload under an HKDF signaling subkey of the group key
 * (AES-256-GCM); returns base64 iv||ct. */
export async function encryptSignal(groupKey: Uint8Array, plaintext: string): Promise<string> {
	const key = await hkdfSubkey(groupKey, SIGNAL_KDF_INFO);
	return bytesToBase64(await sealAesGcm(key, new TextEncoder().encode(plaintext)));
}

/** Decrypt a base64 iv||ct signaling payload under the signaling subkey of the group key. */
export async function decryptSignal(groupKey: Uint8Array, b64: string): Promise<string> {
	const key = await hkdfSubkey(groupKey, SIGNAL_KDF_INFO);
	return new TextDecoder().decode(await openAesGcm(key, base64ToBytes(b64)));
}

/** Build a signed ephemeral signaling event carrying `content` to `room`. */
export async function buildSignalEvent(
	signer: NostrSigner,
	room: string,
	content: string,
	createdAt: number,
): Promise<NostrEvent> {
	const base = {
		pubkey: signer.pubkeyHex,
		created_at: createdAt,
		kind: EPHEMERAL_KIND,
		tags: [[ROOM_TAG, room]],
		content,
	};
	const id = await computeEventId(base);
	const sig = await signer.sign(id);
	return { ...base, id, sig };
}

/** Verify an event's id matches its contents and its signature is valid. */
export async function verifyEvent(verifier: NostrVerifier, e: NostrEvent): Promise<boolean> {
	if ((await computeEventId(e)) !== e.id) return false;
	return verifier.verify(e.pubkey, e.id, e.sig);
}

/** The REQ filter that subscribes to one or more rooms' signaling events (the relay
 * matches a multi-value tag filter, so neighbouring epoch rooms ride one REQ). */
export function signalFilter(rooms: string | string[]): NostrFilter {
	return { kinds: [EPHEMERAL_KIND], [`#${ROOM_TAG}`]: Array.isArray(rooms) ? rooms : [rooms] };
}
