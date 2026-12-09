// TURN credentials kept for the next connection to the same device while they're young, so a device
// that reconnects often doesn't ask the relay every time. See docs/turn-credentials.md.

import { hasTurn, type IceAnswer } from "./ice";

/** The share of a credential's lifetime it is reused for, so a connection made with it has the rest. */
export const REUSE_SHARE = 0.2;
export const REUSE_MAX_MS = 30 * 60_000;

/**
 * Ask through `fetch` unless `key` (a remote device) has a young answer with TURN and a lifetime.
 * Keyed per device, so one credential never serves two and the relay's per-credential limits still
 * apply per peer.
 */
export function iceCredentials(
	fetch: (ticket: string | null) => Promise<IceAnswer>,
	now: () => number = () => Date.now(),
): (ticket: string | null, key: string) => Promise<RTCIceServer[]> {
	const kept = new Map<string, { servers: RTCIceServer[]; askedAt: number; keepMs: number }>();
	return async (ticket, key) => {
		const asked = now();
		for (const [k, e] of kept) {
			const age = asked - e.askedAt;
			if (age < 0 || age >= e.keepMs) kept.delete(k);
		}
		const young = kept.get(key);
		if (young) return young.servers;
		const answer = await fetch(ticket);
		if (answer.ttlSeconds !== null && hasTurn(answer.servers)) {
			const keepMs = Math.min(answer.ttlSeconds * 1000 * REUSE_SHARE, REUSE_MAX_MS);
			kept.set(key, { servers: answer.servers, askedAt: asked, keepMs });
		}
		return answer.servers;
	};
}
