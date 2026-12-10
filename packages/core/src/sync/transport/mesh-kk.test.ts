import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSignalEvent, decryptSignal, encryptSignal } from "../nostr";
import { joinMesh, type PeerSession } from "./mesh";
import { chunkMessage, padMessage } from "./relay-channel";
import { createPeer } from "./webrtc-peer";

vi.mock("./webrtc-peer", () => ({ createPeer: vi.fn() }));

// Every payload says which sync handshake its build speaks, kk 2 being KKpsk2, and the mesh keeps
// the highest each peer has said so auth knows whether to mix in the group's PSK
// (docs/post-quantum.md). Its own file because webrtcAvailable() caches per module, and this one
// wants WebRTC.

const GROUP_KEY = new Uint8Array(32).fill(7);
/** Offers to HIGH, being the lower key. */
const LOW = "11".repeat(32);
const HIGH = "ee".repeat(32);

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

async function start(self: string, relayOnly = false) {
	const sessions: PeerSession[] = [];
	const mesh = await joinMesh({
		relayUrl: "wss://relay.invalid",
		groupKey: GROUP_KEY,
		roomLabel: "bramble/sync",
		signer: {
			pubkeyHex: self,
			signer: { pubkeyHex: self, sign: async () => "cd".repeat(32) },
			verifier: { verify: async () => true },
		},
		onStatus: () => {},
		onPeer: (p) => sessions.push(p),
		relayOnly,
	});
	meshes.push(mesh);
	const socket = sockets.at(-1)!;
	socket.open();
	return { mesh, sessions, socket };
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

/** Everything `socket`'s mesh published, decrypted. */
async function published(socket: FakeSocket): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	for (const frame of socket.sent) {
		const msg = JSON.parse(frame);
		if (msg[0] === "EVENT") out.push(JSON.parse(await decryptSignal(GROUP_KEY, msg[1].content)));
	}
	return out;
}

const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

/** HIGH's relay session on a relay-only LOW, made by HIGH's `hello`. */
async function relayPeer(hello: object) {
	const side = await start(LOW, true);
	await deliver(HIGH, hello);
	await vi.waitFor(() => expect(side.sessions).toHaveLength(1));
	return { ...side, peer: side.sessions[0]! };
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
	vi.unstubAllGlobals();
});

describe("the sync handshake a peer speaks", () => {
	it("every published payload carries kk 2", async () => {
		const direct = await start(LOW);
		await deliver(HIGH, { kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		const engine = vi.mocked(createPeer).mock.calls[0]![0];
		engine.onSignal({ kind: "offer", sdp: "v=0" });
		engine.onOpen();
		direct.sessions[0]!.skip!(60_000);

		const relayed = await relayPeer({ kind: "hello", rtc: false });
		relayed.peer.channel.send("hi");
		await settle();

		const all = [...(await published(direct.socket)), ...(await published(relayed.socket))];
		expect(new Set(all.map((p) => p.kind))).toEqual(new Set(["hello", "offer", "away", "data"]));
		for (const payload of all) expect(payload.kk).toBe(2);
	});

	it("reads 1 for a peer that never flags", async () => {
		const { peer } = await relayPeer({ kind: "hello", rtc: false });
		expect(peer.peerKk?.()).toBe(1);
	});

	it("can't go down: an unflagged replay, or a lower kk, after kk 2 still reads 2", async () => {
		const { peer } = await relayPeer({ kind: "hello", rtc: false, kk: 2 });
		expect(peer.peerKk?.()).toBe(2);
		await deliver(HIGH, { kind: "hello", rtc: false });
		await deliver(HIGH, { kind: "hello", rtc: false, kk: 1 });
		await settle();
		expect(peer.peerKk?.()).toBe(2);
	});

	it("reads a later build's kk 3 as it is", async () => {
		const { peer } = await relayPeer({ kind: "hello", rtc: false, kk: 3 });
		expect(peer.peerKk?.()).toBe(3);
	});

	it("records the flag on a relayed frame before the frame is delivered", async () => {
		const { peer } = await relayPeer({ kind: "hello", rtc: false });
		const heard = peer.channel.recv().then(() => peer.peerKk?.());
		for (const frame of chunkMessage(0, padMessage("claim"))) {
			await deliver(HIGH, { kind: "data", to: LOW, kk: 2, ...frame });
		}
		expect(await heard).toBe(2);
	});

	it("both kinds of session report it", async () => {
		const direct = await start(LOW);
		await deliver(HIGH, { kind: "hello", rtc: true, kk: 2 });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		vi.mocked(createPeer).mock.calls[0]![0].onOpen();
		expect(direct.sessions[0]!.peerKk?.()).toBe(2);

		const { peer } = await relayPeer({ kind: "hello", rtc: false, kk: 2 });
		expect(peer.peerKk?.()).toBe(2);
	});

	it("a peer's flag outlives stop, so a handshake still under way doesn't read it as older", async () => {
		const { mesh, peer } = await relayPeer({ kind: "hello", rtc: false, kk: 2 });
		mesh.stop();
		expect(peer.peerKk?.()).toBe(2);
	});
});
