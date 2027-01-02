// Who a request is from, for the limits on it.

/** An address as it's compared: an IPv4 one that came as IPv6 (`::ffff:203.0.113.9`) in its own
 * form, and no zone (`%eth0`). */
export function plainAddress(ip: string): string {
	const plain = ip.toLowerCase().replace(/%.*$/, "");
	const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(plain);
	if (!mapped) return plain;
	const [, dotted, high = "", low = ""] = mapped;
	if (dotted) return dotted;
	return [high, low]
		.map((group) => Number.parseInt(group, 16))
		.flatMap((n) => [n >> 8, n & 255])
		.join(".");
}

/** What a limit counts as one address: an IPv6 one's /64, since one subscriber holds all of it, as
 * the relay does (services/nostr-relay/node/relay.mjs, ipKey). */
export function limitedAddress(ip: string): string {
	const plain = plainAddress(ip);
	if (!plain.includes(":")) return plain;
	const [head = "", tail = ""] = plain.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const zeros = plain.includes("::") ? Math.max(8 - left.length - right.length, 0) : 0;
	const groups = [...left, ...Array<string>(zeros).fill("0"), ...right];
	return `${groups
		.slice(0, 4)
		.map((group) => group.replace(/^0+(?=.)/, ""))
		.join(":")}::/64`;
}
