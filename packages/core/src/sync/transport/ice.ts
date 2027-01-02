// STUN/TURN servers for the WebRTC data channel, so peers across networks/VPNs can
// relay (DTLS + Noise ciphertext only). Empty list = direct-only. See docs/p2p-sync.md.

import { DEFAULT_RELAY, LEGACY_HOSTED_RELAY } from "./relay-url";

/** Map the relay URL to its /ice-servers endpoint (the default Worker serves both). */
export function deriveIceUrl(relayUrl: string): string {
	try {
		const u = new URL(relayUrl);
		if (u.protocol === "ws:") u.protocol = "http:";
		else if (u.protocol === "wss:") u.protocol = "https:";
		u.pathname = "/ice-servers";
		// The query stays: a private relay's token rides in it (services/nostr-relay/README.md).
		u.hash = "";
		return u.toString();
	} catch {
		return "";
	}
}

/** The ICE URL once the relay moves from `prevRelay` to `nextRelay`: one still derived from the old
 * relay follows it, one set by hand stays. */
export function iceUrlForRelay(iceUrl: string, prevRelay: string, nextRelay: string): string {
	return iceUrl === deriveIceUrl(prevRelay) ? deriveIceUrl(nextRelay) : iceUrl;
}

/** The ICE endpoint to ask: blank is the relay's own, and the hosted relay's old one, which pairing
 * saved on earlier versions, is its new one (as relayOrDefault). */
export function iceOrDefault(saved: string | undefined, relayUrl: string): string {
	return iceUrlForRelay(saved || deriveIceUrl(relayUrl), LEGACY_HOSTED_RELAY, DEFAULT_RELAY);
}

/** Whether `iceUrl` is served by the relay at `relayUrl`, so it can check that relay's tickets. */
export function sameHost(iceUrl: string, relayUrl: string): boolean {
	try {
		return new URL(iceUrl).origin === new URL(deriveIceUrl(relayUrl)).origin;
	} catch {
		return false;
	}
}

/** What the relay answered, and how long its credentials live (`ttl`, seconds) when it also says
 * they can be used again (`reuse: true`). Older relays send a ttl on every answer. */
export interface IceAnswer {
	servers: RTCIceServer[];
	ttlSeconds: number | null;
}

export const ICE_FETCH_TIMEOUT_MS = 10_000;

const noAnswer = (): IceAnswer => ({ servers: [], ttlSeconds: null });

/**
 * Fetch ICE servers from the minting endpoint; none on any failure or after ICE_FETCH_TIMEOUT_MS
 * (→ host-only). A relay ticket goes in a text/plain body, which keeps the request simple: a
 * preflight is one more thing an older relay would fail.
 */
export async function fetchIceServers(iceUrl: string, ticket?: string | null): Promise<IceAnswer> {
	if (!iceUrl) return noAnswer();
	// A timer rather than AbortSignal.timeout, which iOS 15 WebViews lack, and a race, so a fetch
	// that ignores the signal can't hold a connection either.
	const abort = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<IceAnswer>((resolve) => {
		timer = setTimeout(() => {
			abort.abort();
			resolve(noAnswer());
		}, ICE_FETCH_TIMEOUT_MS);
	});
	try {
		return await Promise.race([ask(iceUrl, ticket, abort.signal), late]);
	} finally {
		clearTimeout(timer);
	}
}

async function ask(
	iceUrl: string,
	ticket: string | null | undefined,
	signal: AbortSignal,
): Promise<IceAnswer> {
	try {
		const res = await fetch(
			iceUrl,
			ticket
				? {
						method: "POST",
						headers: { "Content-Type": "text/plain" },
						body: JSON.stringify({ ticket }),
						signal,
					}
				: { method: "POST", signal },
		);
		if (!res.ok) return noAnswer();
		const data: unknown = await res.json();
		return { servers: normalizeIceServers(data), ttlSeconds: lifetime(data) };
	} catch {
		return noAnswer();
	}
}

/** Whether `servers` hold a TURN server and the credentials to use it. */
export function hasTurn(servers: RTCIceServer[]): boolean {
	return servers.some(
		(s) =>
			!!s.username &&
			!!s.credential &&
			[s.urls].flat().some((u) => typeof u === "string" && /^turns?:/i.test(u)),
	);
}

function lifetime(data: unknown): number | null {
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const { ttl, reuse } = data as { ttl?: unknown; reuse?: unknown };
	return reuse === true && typeof ttl === "number" && Number.isFinite(ttl) && ttl > 0 ? ttl : null;
}

const hasUrls = (s: { urls?: unknown }): boolean =>
	typeof s.urls === "string" || Array.isArray(s.urls);

// Accept the WebRTC-native shapes: { iceServers: [...] } (Cloudflare/standard), a bare
// array, or a single { iceServers: {...} } object. Entries must already be RTCIceServer
// ({ urls, username?, credential? }); provider-specific schemas (Twilio ice_servers/url,
// coturn-rest uris/password) aren't remapped — wrap those server-side.
function normalizeIceServers(data: unknown): RTCIceServer[] {
	const unwrapped =
		data && typeof data === "object" && !Array.isArray(data)
			? (data as { iceServers?: unknown }).iceServers
			: data;
	const list = Array.isArray(unwrapped) ? unwrapped : unwrapped ? [unwrapped] : [];
	return list.filter(
		(s): s is RTCIceServer => !!s && typeof s === "object" && hasUrls(s as { urls?: unknown }),
	);
}
