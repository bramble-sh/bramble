// The signalling relay a device uses, from Settings > Sync > Advanced.

export const DEFAULT_RELAY = "wss://relay.bramble.sh";

/** The hosted relay's address before 2026-12-24, which released apps still use: a forwarder on to
 * DEFAULT_RELAY, so both reach the same relay. */
export const LEGACY_HOSTED_RELAY = "wss://bramble-relay.flythenimbus.workers.dev";

/** The relay to connect to. Blank means the hosted one, and so does the hosted one's old address.
 * An address that can't work stays as it is, so a typo never quietly moves someone off their own
 * relay. */
export function relayOrDefault(saved: unknown): string {
	const relay = (typeof saved === "string" && saved.trim()) || DEFAULT_RELAY;
	return relay.replace(/\/+$/, "") === LEGACY_HOSTED_RELAY ? DEFAULT_RELAY : relay;
}

/** Whether this can be a relay. A WebSocket resolves anything else against the app's own origin. */
export function isRelayUrl(url: string): boolean {
	try {
		return ["ws:", "wss:", "http:", "https:"].includes(new URL(url).protocol);
	} catch {
		return false;
	}
}
