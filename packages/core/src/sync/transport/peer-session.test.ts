import { describe, expect, it, vi } from "vitest";
import { hexToBase64, hexToBytes } from "../../util/bytes";
import { sha256Hex } from "../../util/hash";
import type { Channel } from "./channel";
import type { MeshOptions, PeerSession } from "./mesh";
import type { NostrWasm } from "./nostr-signer";
import { type Stoppable, setDeviceRelayOnly, startMeshSession } from "./peer-session";
import { LEGACY_HOSTED_RELAY } from "./relay-url";

// makeNostr only touches these three; the values are placeholder base64.
const fakeWasm: NostrWasm = {
	nostr_generate_key: () => ({ secretKey: "AA==", publicKey: "AA==" }),
	nostr_sign: () => "AA==",
	nostr_verify: () => true,
};

const fakePeer: PeerSession = {
	remotePubkey: "peer",
	initiator: true,
	channel: {} as Channel,
	close: () => {},
};

/** A fake mesh joiner: captures the MeshOptions and counts stop() calls. */
function fakeJoin() {
	let captured: MeshOptions | undefined;
	let stops = 0;
	const join = (opts: MeshOptions): Promise<Stoppable> => {
		captured = opts;
		return Promise.resolve({ stop: () => void stops++ });
	};
	return { join, opts: () => captured, stops: () => stops };
}

const base = {
	relayUrl: "wss://r",
	groupKeyB64: "AAAA",
	roomLabel: "test/room",
	wasm: fakeWasm,
	report: () => {},
	onPeer: async () => {},
	fetchIce: async () => ({ servers: [], ttlSeconds: null }), // stay offline in tests
};

describe("startMeshSession", () => {
	it("signs the way the relay it joins expects", async () => {
		const signed: string[] = [];
		const j = fakeJoin();
		await startMeshSession({
			...base,
			relayUrl: "wss://relay.bramble.sh",
			wasm: {
				...fakeWasm,
				nostr_sign: (_secret, hash) => {
					signed.push(hash);
					return "AA==";
				},
			},
			join: j.join,
		});
		const id = "ab".repeat(32);
		await j.opts()?.signer.signer.sign(id);
		expect(signed).toEqual([hexToBase64(await sha256Hex(hexToBytes(id)))]);
	});

	it("joins with the decoded group key, the room label, and a signer", async () => {
		const j = fakeJoin();
		await startMeshSession({ ...base, join: j.join });
		const opts = j.opts();
		expect(opts?.relayUrl).toBe("wss://r");
		expect(opts?.roomLabel).toBe("test/room");
		expect(opts?.groupKey).toBeInstanceOf(Uint8Array);
		expect(typeof opts?.signer.pubkeyHex).toBe("string");
	});

	// Pairing on an earlier version saved the hosted relay's old addresses. They still work, through
	// a forwarder on Cloudflare; the new ones skip it, and only the relay's own ICE takes its ticket.
	it("takes a device paired on an older version to the hosted relay's new addresses", async () => {
		const j = fakeJoin();
		const asked: [string, string | null | undefined][] = [];
		await startMeshSession({
			...base,
			relayUrl: LEGACY_HOSTED_RELAY,
			iceUrl: "https://bramble-relay.flythenimbus.workers.dev/ice-servers",
			fetchIce: async (url, ticket) => {
				asked.push([url, ticket]);
				return { servers: [], ttlSeconds: null };
			},
			join: j.join,
		});

		expect(j.opts()?.relayUrl).toBe("wss://relay.bramble.sh");
		await j.opts()?.getIceServers?.("ticket", "peer");
		expect(asked).toEqual([["https://relay.bramble.sh/ice-servers", "ticket"]]);
	});

	it("a relay-only session joins relay-only and never fetches ICE", async () => {
		const j = fakeJoin();
		let fetched = 0;
		await startMeshSession({
			...base,
			relayOnly: true,
			fetchIce: async () => {
				fetched++;
				return { servers: [], ttlSeconds: null };
			},
			join: j.join,
		});
		expect(j.opts()?.relayOnly).toBe(true);
		expect(j.opts()?.getIceServers).toBeUndefined();
		expect(fetched).toBe(0);
	});

	it("this device's relay-only switch makes every session relay-only, read at each start", async () => {
		let on = true;
		setDeviceRelayOnly(async () => on);
		try {
			const a = fakeJoin();
			await startMeshSession({ ...base, join: a.join });
			expect(a.opts()?.relayOnly).toBe(true);
			expect(a.opts()?.getIceServers).toBeUndefined();

			on = false;
			const b = fakeJoin();
			await startMeshSession({ ...base, join: b.join });
			expect(b.opts()?.relayOnly).toBeFalsy();
			expect(b.opts()?.getIceServers).toBeTypeOf("function");
		} finally {
			setDeviceRelayOnly(() => false);
		}
	});

	it("forwards each connected peer to onPeer", async () => {
		const j = fakeJoin();
		let got: PeerSession | undefined;
		await startMeshSession({
			...base,
			onPeer: async (p) => {
				got = p;
			},
			join: j.join,
		});
		j.opts()?.onPeer(fakePeer);
		expect(got).toBe(fakePeer);
	});

	it("reports an onPeer rejection instead of letting it escape", async () => {
		const j = fakeJoin();
		const logs: string[] = [];
		await startMeshSession({
			...base,
			report: (s) => void logs.push(s),
			onPeer: async () => {
				throw new Error("boom");
			},
			join: j.join,
		});
		j.opts()?.onPeer(fakePeer);
		await new Promise((r) => setTimeout(r, 0));
		expect(logs.some((l) => l.startsWith("peer error:"))).toBe(true);
	});

	it("hands on the joined mesh's turningAway and letBack", async () => {
		const letBack = vi.fn();
		const session = await startMeshSession({
			...base,
			join: async () => ({ stop: () => {}, turningAway: () => true, letBack }),
		});

		expect(session.turningAway?.()).toBe(true);
		session.letBack?.(42);
		expect(letBack).toHaveBeenCalledTimes(1);
		expect(letBack).toHaveBeenCalledWith(42);
	});

	it("has neither for a local peer source", async () => {
		const session = await startMeshSession({
			...base,
			peerSource: async () => ({ stop: () => {} }),
		});

		expect(session.turningAway).toBeUndefined();
		expect(session.letBack).toBeUndefined();
	});

	it("stops the mesh and runs onStop once, idempotently", async () => {
		const j = fakeJoin();
		let onStops = 0;
		const session = await startMeshSession({ ...base, onStop: () => void onStops++, join: j.join });
		session.stop();
		session.stop();
		expect(j.stops()).toBe(1);
		expect(onStops).toBe(1);
	});
});
