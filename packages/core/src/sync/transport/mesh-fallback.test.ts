import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSignalEvent, decryptSignal, encryptSignal } from "../nostr";
import { joinMesh, type PeerSession } from "./mesh";
import { chunkMessage, padMessage } from "./relay-channel";
import { createPeer, type Peer } from "./webrtc-peer";

vi.mock("./webrtc-peer", () => ({ createPeer: vi.fn() }));

// Two devices that both have WebRTC but can't connect used to retry it for as long as they ran and
// never synced: the relay only carried a pair where one side had no WebRTC at all. A connection that
// doesn't open in time now moves the pair to the relay for the rest of the session, and the other
// side follows. Its own file because webrtcAvailable() caches per module, and this one wants WebRTC.

const GROUP_KEY = new Uint8Array(32).fill(7);
/** Offers to HIGH, being the lower key. */
const LOW = "11".repeat(32);
const HIGH = "ee".repeat(32);
const OTHER = "ef".repeat(32);

const sockets: FakeSocket[] = [];
const meshes: { stop(): void }[] = [];

class FakeSocket {
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	sent: string[] = [];

	constructor(public url: string) {
		sockets.push(this);
	}
	send(data: string): void {
		this.sent.push(data);
		// As Bramble's relays do, so a connection's credentials don't wait out the ticket request.
		if (data === JSON.stringify(["BRAMBLE_TICKET"])) {
			queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(["BRAMBLE_TICKET", "t"]) }));
		}
	}
	close(): void {}
	open(): void {
		this.onopen?.();
	}
	subId(): string {
		const req = this.sent.map((frame) => JSON.parse(frame)).find((msg) => msg[0] === "REQ");
		return req[1];
	}
}

async function start(
	self: string,
	webrtcOnly = false,
	getIceServers?: () => Promise<RTCIceServer[]>,
	relayOnly = false,
) {
	const sessions: PeerSession[] = [];
	const status: string[] = [];
	const mesh = await joinMesh({
		relayUrl: "wss://relay.invalid",
		groupKey: GROUP_KEY,
		roomLabel: "bramble/sync",
		signer: {
			pubkeyHex: self,
			signer: { pubkeyHex: self, sign: async () => "cd".repeat(32) },
			verifier: { verify: async () => true },
		},
		onStatus: (s) => status.push(s),
		onPeer: (p) => sessions.push(p),
		webrtcOnly,
		getIceServers,
		relayOnly,
	});
	meshes.push(mesh);
	sockets.at(-1)?.open();
	return { mesh, sessions, status };
}

async function deliver(from: string, payload: object): Promise<void> {
	const content = await encryptSignal(GROUP_KEY, JSON.stringify(payload));
	const event = await buildSignalEvent(
		{ pubkeyHex: from, sign: async () => "ee".repeat(32) },
		"room",
		content,
		Math.floor(Date.now() / 1000),
	);
	const socket = sockets.at(-1)!;
	socket.onmessage?.({ data: JSON.stringify(["EVENT", socket.subId(), event]) });
}

/** Everything this side published, decrypted. */
async function published(): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	for (const frame of sockets.at(-1)!.sent) {
		const msg = JSON.parse(frame);
		if (msg[0] === "EVENT") out.push(JSON.parse(await decryptSignal(GROUP_KEY, msg[1].content)));
	}
	return out;
}

const lastHello = async () => (await published()).filter((p) => p.kind === "hello").at(-1);

/** Give the event chain a few turns, to show that something did NOT happen. */
const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

/** The callbacks the mesh gave its nth connection, as the WebRTC engine would call them. */
const engine = (n: number) => vi.mocked(createPeer).mock.calls[n]![0];
const connection = (n: number): Peer => vi.mocked(createPeer).mock.results[n]!.value;

/** Found HIGH and offered: the attempt is on the way. */
async function offering() {
	const side = await start(LOW);
	await deliver(HIGH, { kind: "hello", rtc: true });
	await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
	return side;
}

/** Connected to HIGH over WebRTC, with `ice` minting each connection's credentials. */
async function connected(ice: () => Promise<RTCIceServer[]> = async () => []) {
	const side = await start(LOW, false, ice);
	await deliver(HIGH, { kind: "hello", rtc: true });
	await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
	engine(0).onOpen();
	return side;
}

const sent = async (kind: string) => (await published()).filter((p) => p.kind === kind);

/** HIGH told this side to stay away, ending the attempt that was on its way. */
async function toldAway(ms = 60_000) {
	const side = await offering();
	await deliver(HIGH, { kind: "away", to: LOW, ms });
	await vi.waitFor(() => expect(connection(0).close).toHaveBeenCalledTimes(1));
	return side;
}

beforeEach(() => {
	sockets.length = 0;
	vi.stubGlobal("WebSocket", FakeSocket);
	vi.stubGlobal(
		"RTCPeerConnection",
		class {
			close(): void {}
		},
	);
	vi.mocked(createPeer).mockReset();
	// Like the real one: closing reports the end, once.
	vi.mocked(createPeer).mockImplementation((callbacks) => {
		let ended = false;
		return {
			handleSignal: vi.fn(async () => {}),
			send: vi.fn(),
			close: vi.fn(() => {
				if (ended) return;
				ended = true;
				callbacks.onClose();
			}),
		};
	});
});

afterEach(() => {
	for (const mesh of meshes.splice(0)) mesh.stop();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("a WebRTC connection that doesn't open", () => {
	it("gets 20 s when the relay can carry the pair instead", async () => {
		await offering();
		expect(engine(0).connectDeadlineMs).toBe(20_000);
	});

	it("moves the pair to the relay, and the next hello says so", async () => {
		const { sessions, status } = await offering();

		// Given up: its ICE failed, or the deadline passed.
		engine(0).onClose();

		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({ remotePubkey: HIGH, initiator: true });
		expect(status).toContain(`${HIGH.slice(0, 8)}: no direct connection, using the relay`);
		sessions[0]!.channel.send("over the relay");
		await vi.waitFor(async () =>
			expect(await published()).toContainEqual(expect.objectContaining({ kind: "data", to: HIGH })),
		);
		// For a side that never got the offer, so has no attempt of its own to give up on.
		await vi.waitFor(async () => expect(await lastHello()).toMatchObject({ relayTo: [HIGH] }));
	});

	it("keeps to the relay for that device: no WebRTC on its later hellos or offers", async () => {
		const ice = vi.fn(async (): Promise<RTCIceServer[]> => []);
		const { sessions } = await start(LOW, false, ice);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		engine(0).onClose();

		await deliver(HIGH, { kind: "hello", rtc: true });
		await deliver(HIGH, { kind: "offer", to: LOW, sdp: "a new offer" });
		await settle();
		expect(createPeer).toHaveBeenCalledTimes(1);
		// Not even fresh credentials: TURN is rationed.
		expect(ice).toHaveBeenCalledTimes(1);

		// Found again once its relay channel closed: straight to the relay.
		sessions[0]!.close();
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(sessions).toHaveLength(2));
		expect(createPeer).toHaveBeenCalledTimes(1);
	});

	it("names only the devices it is relaying to now", async () => {
		const { sessions } = await offering();
		engine(0).onClose();
		sessions[0]!.close();

		await deliver(OTHER, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
		engine(1).onClose();

		await vi.waitFor(async () => expect(await lastHello()).toMatchObject({ relayTo: [OTHER] }));
	});
});

describe("the other side of the pair", () => {
	it("follows a device whose relayed data arrives first, ending its own attempt", async () => {
		const { sessions } = await start(HIGH);
		await deliver(LOW, { kind: "hello", rtc: true });
		await deliver(LOW, { kind: "offer", to: HIGH, sdp: "their offer" });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));

		for (const frame of chunkMessage(0, padMessage("their key"))) {
			await deliver(LOW, { kind: "data", to: HIGH, ...frame });
		}

		await vi.waitFor(() => expect(sessions).toHaveLength(1));
		expect(connection(0).close).toHaveBeenCalledTimes(1);
		expect(sessions[0]).toMatchObject({ remotePubkey: LOW, initiator: false });
		expect(await sessions[0]!.channel.recv()).toBe("their key");
	});

	it("follows a device whose hello names it, though no offer ever came", async () => {
		const { sessions } = await start(HIGH);
		await deliver(LOW, { kind: "hello", rtc: true });
		await settle();
		expect(sessions).toHaveLength(0);

		await deliver(LOW, { kind: "hello", rtc: true, relayTo: [HIGH] });

		await vi.waitFor(() => expect(sessions).toHaveLength(1));
		expect(sessions[0]).toMatchObject({ remotePubkey: LOW, initiator: false });
		expect(createPeer).not.toHaveBeenCalled();
	});

	it("starts no WebRTC connection when its credentials arrive after the move", async () => {
		let credentials: ((servers: RTCIceServer[]) => void) | undefined;
		const { sessions } = await start(
			LOW,
			false,
			() => new Promise((resolve) => (credentials = resolve)),
		);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(credentials).toBeDefined());

		await deliver(HIGH, { kind: "hello", rtc: true, relayTo: [LOW] });
		await vi.waitFor(() => expect(sessions).toHaveLength(1));
		credentials?.([]);
		await settle();
		expect(createPeer).not.toHaveBeenCalled();
	});

	it("ignores a hello that names other devices", async () => {
		const { sessions } = await start(HIGH);
		await deliver(LOW, { kind: "hello", rtc: true, relayTo: [OTHER] });
		await settle();
		expect(sessions).toHaveLength(0);
	});
});

describe("a WebRTC connection that ends some other way", () => {
	it("is tried again after one that opened and then dropped", async () => {
		const { sessions } = await offering();
		engine(0).onOpen();
		engine(0).onClose();
		expect(sessions).toHaveLength(1);

		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
		expect(sessions).toHaveLength(1);
	});

	it("isn't a failure when a newer offer replaced it", async () => {
		const { sessions } = await start(HIGH);
		await deliver(LOW, { kind: "offer", to: HIGH, sdp: "first" });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		await deliver(LOW, { kind: "offer", to: HIGH, sdp: "second" });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));

		expect(connection(0).close).toHaveBeenCalledTimes(1);
		await settle();
		expect(sessions).toHaveLength(0);
	});

	it("isn't a failure when the session stops", async () => {
		const { mesh, sessions } = await offering();
		mesh.stop();
		expect(connection(0).close).toHaveBeenCalledTimes(1);
		expect(sessions).toHaveLength(0);
	});
});

describe("a device turned away for a time", () => {
	it("leaves a skipped peer alone until the time runs out", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const ice = vi.fn(async (): Promise<RTCIceServer[]> => []);
		const { sessions } = await connected(ice);
		sessions[0]?.skip?.(60_000, 1);

		await deliver(HIGH, { kind: "hello", rtc: true });
		await deliver(HIGH, { kind: "offer", to: LOW, sdp: "an offer" });
		await deliver(HIGH, { kind: "candidate", to: LOW, candidate: { candidate: "c" } });
		await settle();
		expect(createPeer).toHaveBeenCalledTimes(1);
		expect(ice).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 61_000);
		await deliver(HIGH, { kind: "offer", to: LOW, sdp: "a later offer" });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
		await settle();
		expect(ice).toHaveBeenCalledTimes(2);
		// Only the offer: the candidate sent while it was turned away wasn't kept for later.
		expect(connection(1).handleSignal).toHaveBeenCalledTimes(1);
	});

	it("drops a setup that was waiting on ICE when the skip came", async () => {
		let release: ((servers: RTCIceServer[]) => void) | undefined;
		const ice = vi
			.fn<() => Promise<RTCIceServer[]>>()
			.mockResolvedValueOnce([])
			.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
		const { sessions } = await connected(ice);

		// It started over while this side was still deciding about it.
		await deliver(HIGH, { kind: "offer", to: LOW, sdp: "a new offer" });
		await vi.waitFor(() => expect(release).toBeDefined());
		sessions[0]?.skip?.(60_000, 1);
		release?.([]);
		await settle();

		expect(createPeer).toHaveBeenCalledTimes(1);
	});

	it("lets back at once a device whose setup was dropped for the skip", async () => {
		let release: ((servers: RTCIceServer[]) => void) | undefined;
		const ice = vi
			.fn<() => Promise<RTCIceServer[]>>()
			.mockResolvedValueOnce([])
			.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
			.mockResolvedValue([]);
		const { mesh, sessions } = await connected(ice);
		await deliver(HIGH, { kind: "offer", to: LOW, sdp: "a new offer" });
		await vi.waitFor(() => expect(release).toBeDefined());
		sessions[0]?.skip?.(60_000, 1);
		release?.([]);
		await settle();

		mesh.letBack(2);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
	});
});

describe("away and back", () => {
	it("tells a peer it skips for a time to stay away", async () => {
		const { sessions } = await connected();
		sessions[0]?.skip?.(60_000, 1);
		await vi.waitFor(async () => expect(await sent("away")).toHaveLength(1));
		expect(await sent("away")).toEqual([{ kind: "away", to: HIGH, ms: 60_000, kk: 2 }]);

		await deliver(OTHER, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
		engine(1).onOpen();
		sessions[1]?.skip?.();
		await settle();
		expect(await sent("away")).toHaveLength(1);
	});

	it("answers one later offer from a skipped peer, then stays quiet", async () => {
		const { sessions } = await connected();
		sessions[0]?.skip?.(60_000, 1);
		for (const sdp of ["one", "two", "three"]) {
			await deliver(HIGH, { kind: "offer", to: LOW, sdp });
			await settle();
		}

		const told = await sent("away");
		expect(told).toHaveLength(2);
		expect(told[1]).toMatchObject({ kind: "away", to: HIGH });
		expect(told[1]?.ms).toBeGreaterThan(0);
		expect(told[1]?.ms).toBeLessThanOrEqual(60_000);
		expect(createPeer).toHaveBeenCalledTimes(1);
	});

	it("answers an offer again a minute after its last reminder, for a device that started over", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { sessions } = await connected();
		sessions[0]?.skip?.(3_600_000, 1);
		for (const sdp of ["one", "two"]) await deliver(HIGH, { kind: "offer", to: LOW, sdp });
		await settle();
		expect(await sent("away")).toHaveLength(2);

		vi.setSystemTime(Date.now() + 61_000);
		await deliver(HIGH, { kind: "offer", to: LOW, sdp: "three" });
		await deliver(HIGH, { kind: "offer", to: LOW, sdp: "four" });
		await settle();
		expect(await sent("away")).toHaveLength(3);
		expect(createPeer).toHaveBeenCalledTimes(1);
	});

	it("an offering device told away holds back without the relay fallback", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { sessions, status } = await toldAway();

		await deliver(HIGH, { kind: "hello", rtc: true });
		await settle();
		expect(createPeer).toHaveBeenCalledTimes(1);
		expect(sessions).toHaveLength(0);
		expect(status).not.toContain(`${HIGH.slice(0, 8)}: no direct connection, using the relay`);
		expect(await sent("data")).toHaveLength(0);
		expect(await lastHello()).not.toHaveProperty("relayTo");

		vi.setSystemTime(Date.now() + 61_000);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
	});

	it("drops its own setup that was waiting on ICE when away came", async () => {
		let release: ((servers: RTCIceServer[]) => void) | undefined;
		await start(LOW, false, () => new Promise((resolve) => (release = resolve)));
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(release).toBeDefined());

		await deliver(HIGH, { kind: "away", to: LOW, ms: 60_000 });
		await settle();
		release?.([]);
		await settle();

		expect(createPeer).not.toHaveBeenCalled();
	});

	it("a held-back device doesn't follow a hello that names it", async () => {
		const { sessions } = await toldAway();
		await deliver(HIGH, { kind: "hello", rtc: true, relayTo: [LOW] });
		await settle();
		expect(sessions).toHaveLength(0);
	});

	it("comes straight back on a hello that lets it back", async () => {
		const { status } = await toldAway();
		await deliver(HIGH, { kind: "hello", rtc: true, back: [LOW] });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
		await deliver(HIGH, { kind: "hello", rtc: true, back: [LOW] });
		await settle();
		expect(createPeer).toHaveBeenCalledTimes(2);
		expect(status.filter((s) => s === `${HIGH.slice(0, 8)}: let back`)).toHaveLength(1);
	});

	it("stays away through hellos that let other devices back, and comes back on a later one", async () => {
		// The hello that let it back first was lost: the next one names it again.
		await toldAway();
		await deliver(HIGH, { kind: "hello", rtc: true });
		await deliver(HIGH, { kind: "hello", rtc: true, back: [OTHER] });
		await settle();
		expect(createPeer).toHaveBeenCalledTimes(1);

		await deliver(HIGH, { kind: "hello", rtc: true, back: [OTHER, LOW] });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
	});

	it("comes back at once after its own setup was dropped for the away", async () => {
		let release: ((servers: RTCIceServer[]) => void) | undefined;
		const ice = vi
			.fn<() => Promise<RTCIceServer[]>>()
			.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
			.mockResolvedValue([]);
		await start(LOW, false, ice);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(release).toBeDefined());
		await deliver(HIGH, { kind: "away", to: LOW, ms: 60_000 });
		await settle();
		release?.([]);
		await settle();

		await deliver(HIGH, { kind: "hello", rtc: true, back: [LOW] });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
	});

	it("isn't held by an away addressed to nobody", async () => {
		await start(LOW);
		await deliver(HIGH, { kind: "away", ms: 60_000 });
		await settle();
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
	});

	it("a held-back device still answers an offer from that peer", async () => {
		await start(LOW);
		await deliver(HIGH, { kind: "away", to: LOW, ms: 60_000 });
		await settle();
		await deliver(HIGH, { kind: "hello", rtc: true });
		await settle();
		expect(createPeer).not.toHaveBeenCalled();

		await deliver(HIGH, { kind: "offer", to: LOW, sdp: "come in" });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		expect(engine(0).initiator).toBe(false);

		// The hold is over: once that connection drops, a hello is answered as usual.
		engine(0).onOpen();
		engine(0).onClose();
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
	});

	it("names a device it lets back in each hello until the connection with it opens", async () => {
		const { mesh, sessions } = await connected();
		sessions[0]?.skip?.(3_600_000, 1);
		await settle();

		mesh.letBack(2);
		await settle();
		expect(await lastHello()).toMatchObject({ back: [HIGH] });
		await deliver(OTHER, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
		expect(await lastHello()).toMatchObject({ back: [HIGH] });

		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(3));
		engine(2).onOpen();
		await deliver("f0".repeat(32), { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(4));
		expect(await lastHello()).not.toHaveProperty("back");
	});

	it("honours an away of at most an hour", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		await toldAway(86_400_000);

		vi.setSystemTime(Date.now() + 59 * 60_000);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await settle();
		expect(createPeer).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 2 * 60_000);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
	});
});

describe("a WebRTC-only mesh", () => {
	it("keeps the full deadline and never moves to the relay", async () => {
		const { sessions } = await start(LOW, true);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		expect(engine(0).connectDeadlineMs).toBeUndefined();

		engine(0).onClose();
		await deliver(HIGH, { kind: "hello", rtc: true, relayTo: [LOW] });
		await settle();

		expect(sessions).toHaveLength(0);
		expect(await published()).not.toContainEqual(expect.objectContaining({ kind: "data" }));
	});
});

describe("a relay-only mesh", () => {
	it("announces no WebRTC", async () => {
		await start(LOW, false, undefined, true);
		await vi.waitFor(async () => expect(await lastHello()).toBeDefined());
		expect((await lastHello())?.rtc).toBe(false);
	});

	it("relay-forwards a peer that has WebRTC", async () => {
		const side = await start(LOW, false, undefined, true);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(side.sessions).toHaveLength(1));
		expect(createPeer).not.toHaveBeenCalled();
	});

	it("ignores an offer", async () => {
		const side = await start(HIGH, false, undefined, true);
		await deliver(LOW, { kind: "offer", to: HIGH, sdp: "v=0" });
		await settle();
		expect(createPeer).not.toHaveBeenCalled();
		expect(side.sessions).toHaveLength(0);
	});
});
