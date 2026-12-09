// The short pairing code: a room number, a secret and a check digit, typed on the new device to
// fetch the full code over a CPace-checked session. Only CPace ever sees the secret. See
// docs/short-pairing-code.md.

import { bytesToBase64 } from "../util/bytes";
import { DEFAULT_RELAY, isRelayUrl } from "./transport/relay-url";

export interface ShortCode {
	/** 4 digits. Public: picks the relay room. */
	room: string;
	/** 11 digits. Goes into CPace and nowhere else. */
	secret: string;
	/** Null for the default relay. */
	relayUrl: string | null;
}

export const SHORT_CODE_ROOM_LABEL = "bramble/short-code/v1";

// The user's messages, in English: the app translates them where they surface (useVault).
export const SHORT_CODE_LENGTH = "A short code has 16 digits.";
export const SHORT_CODE_TYPO = "That code has a typo. Check it against your other device.";
export const SHORT_CODE_BAD_RELAY = "That relay address after @ isn't valid.";
export const SHORT_CODE_MISMATCH = "That code didn't work. Check it and try again.";
export const SHORT_CODE_UNREACHABLE =
	"Couldn't reach your other device. Check the code, including anything after @, and that Add a device is still open there.";

export class ShortCodeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ShortCodeError";
	}
}

const DAMM = [
	[0, 3, 1, 7, 5, 9, 8, 6, 4, 2],
	[7, 0, 9, 2, 1, 5, 4, 8, 6, 3],
	[4, 2, 0, 6, 8, 7, 1, 3, 5, 9],
	[1, 7, 5, 0, 9, 8, 3, 4, 2, 6],
	[6, 1, 2, 3, 0, 4, 5, 9, 7, 8],
	[3, 6, 7, 4, 2, 0, 9, 5, 8, 1],
	[5, 8, 6, 9, 7, 2, 0, 1, 3, 4],
	[8, 9, 4, 5, 3, 6, 2, 0, 1, 7],
	[9, 4, 3, 8, 6, 1, 7, 2, 0, 5],
	[2, 5, 8, 1, 4, 3, 6, 7, 9, 0],
];

export function dammDigit(digits: string): string {
	let interim = 0;
	for (const d of digits) interim = DAMM[interim]![Number(d)]!;
	return String(interim);
}

function randomDigits(n: number): string {
	let out = "";
	while (out.length < n) {
		for (const b of crypto.getRandomValues(new Uint8Array(n))) {
			// 250 is the largest multiple of 10 a byte can hold, so every digit is equally likely.
			if (b < 250 && out.length < n) out += String(b % 10);
		}
	}
	return out;
}

/** A relay URL in one canonical form, or null when it can't be one. */
function normalizeRelay(url: string): string | null {
	if (!isRelayUrl(url)) return null;
	const u = new URL(url);
	const bare = (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash;
	return bare ? `${u.protocol}//${u.host}` : u.href.replace(/\/$/, "");
}

export function mintShortCode(relayUrl: string): ShortCode {
	const relay = normalizeRelay(relayUrl.trim()) ?? relayUrl.trim();
	return {
		room: randomDigits(4),
		secret: randomDigits(11),
		relayUrl: relay === DEFAULT_RELAY ? null : relay,
	};
}

export function formatShortCode(code: ShortCode): string {
	const digits = code.room + code.secret;
	const all = digits + dammDigit(digits);
	const grouped = all.match(/\d{4}/g)!.join("-");
	if (code.relayUrl === null) return grouped;
	const u = new URL(code.relayUrl);
	const bareWss = u.protocol === "wss:" && code.relayUrl === `wss://${u.host}`;
	return `${grouped} @ ${bareWss ? u.host : code.relayUrl}`;
}

/** Null when the text isn't shaped like a short code (a full code, say). Throws a message for the
 * user when it is, but is wrong. */
export function parseShortCode(text: string): ShortCode | null {
	const at = text.indexOf("@");
	const head = at === -1 ? text : text.slice(0, at);
	if (!/^[\d\s-]+$/.test(head) || !/\d/.test(head)) return null;
	const digits = head.replace(/[\s-]/g, "");
	if (digits.length !== 16) throw new ShortCodeError(SHORT_CODE_LENGTH);
	if (dammDigit(digits) !== "0") throw new ShortCodeError(SHORT_CODE_TYPO);
	let relayUrl: string | null = null;
	if (at !== -1) {
		const suffix = text.slice(at + 1).trim();
		const relay = normalizeRelay(suffix.includes("://") ? suffix : `wss://${suffix}`);
		if (relay === null) throw new ShortCodeError(SHORT_CODE_BAD_RELAY);
		relayUrl = relay === DEFAULT_RELAY ? null : relay;
	}
	return { room: digits.slice(0, 4), secret: digits.slice(4, 15), relayUrl };
}

export function shortCodeRelay(code: ShortCode): string {
	return code.relayUrl ?? DEFAULT_RELAY;
}

async function derive(label: string, room: string): Promise<Uint8Array> {
	const bytes = new TextEncoder().encode(label + room);
	return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function shortCodeRoomKey(room: string): Promise<string> {
	return bytesToBase64(await derive("bramble/short-code/room/v1", room));
}

export async function shortCodeNoisePsk(room: string): Promise<string> {
	return bytesToBase64(await derive("bramble/short-code/noise/v1", room));
}

export async function shortCodeSalt(room: string): Promise<string> {
	return bytesToBase64((await derive("bramble/short-code/salt/v1", room)).slice(0, 16));
}
