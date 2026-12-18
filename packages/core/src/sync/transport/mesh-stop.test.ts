import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSignalEvent, decryptSignal, encryptSignal } from "../nostr";
import { SHORT_CODE_ROOM_LABEL } from "../short-code";
import { joinMesh, type PeerSession } from "./mesh";

// A relay channel's send only starts sealing the frame; stop() used to close the socket under it,
// so the last frame before a stop never left (the short-code joiner's "mismatch" and receipt).

const GROUP_KEY = new Uint8Array(32).fill(7);
const REMOTE = "ff".repeat(32);

const sockets: FakeSocket[] = [];

class FakeSocket {
	onopen: (() => void) | null = null;
	onclose: ((ev: unknown) => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	readyState = 0;
	sent: string[] = [];

	constructor(public url: string) {
		sockets.push(this);
	}
	/** A closed socket sends nothing, as a real one. */
	send(data: string) {
		if (this.readyState === 1) this.sent.push(data);
	}
	close() {
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
	subId(): string {
		for (const frame of this.sent) {
			try {
				const m: unknown = JSON.parse(frame);
				if (Array.isArray(m) && m[0] === "REQ") return m[1] as string;
			} catch {
				// a keepalive ping, which isn't JSON
			}
		}
		return "";
	}
	async published(): Promise<{ kind?: string; chunk?: string }[]> {
		const out: { kind?: string; chunk?: string }[] = [];
		for (const frame of this.sent) {
			let m: unknown;
			try {
				m = JSON.parse(frame);
			} catch {
				continue;
			}
			if (!Array.isArray(m) || m[0] !== "EVENT") continue;
			out.push(JSON.parse(await decryptSignal(GROUP_KEY, (m[1] as { content: string }).content)));
		}
		return out;
	}
}

const hop = () => new Promise((r) => setTimeout(r, 0));
const settleUntil = async (ok: () => boolean): Promise<void> => {
	for (let i = 0; i < 500 && !ok(); i++) await hop();
};

const peers: PeerSession[] = [];

beforeEach(() => {
	sockets.length = 0;
	peers.length = 0;
	vi.stubGlobal("WebSocket", FakeSocket as unknown as typeof WebSocket);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

/** A sign that can be held, so a frame stays mid-seal for as long as a test needs. */
function holdableSign() {
	let held: Promise<void> | null = null;
	let release = () => {};
	return {
		sign: async () => {
			if (held) await held;
			return "cd".repeat(32);
		},
		hold() {
			held = new Promise((r) => {
				release = r;
			});
		},
		release: () => release(),
	};
}

async function startMesh(
	sign: () => Promise<string> = async () => "cd".repeat(32),
	onStatus: (line: string) => void = () => {},
) {
	const m = await joinMesh({
		relayUrl: "wss://relay.invalid",
		groupKey: GROUP_KEY,
		roomLabel: SHORT_CODE_ROOM_LABEL,
		relayOnly: true,
		signer: {
			pubkeyHex: "ab".repeat(32),
			signer: { pubkeyHex: "ab".repeat(32), sign },
			verifier: { verify: async () => true },
		},
		onStatus,
		onPeer: (p) => peers.push(p),
	});
	const socket = sockets[0]!;
	socket.open();
	return { m, socket };
}

async function hello(socket: FakeSocket, from: string): Promise<void> {
	const content = await encryptSignal(GROUP_KEY, JSON.stringify({ kind: "hello", rtc: false }));
	const event = await buildSignalEvent(
		{ pubkeyHex: from, sign: async () => "ee".repeat(32) },
		"room",
		content,
		Math.floor(Date.now() / 1000),
	);
	socket.onmessage?.({ data: JSON.stringify(["EVENT", socket.subId(), event]) });
}

describe("stopping a mesh", () => {
	it("lets a frame already sent on a relay channel reach the relay, then closes", async () => {
		const { m, socket } = await startMesh();
		await hello(socket, REMOTE);
		await settleUntil(() => peers.length === 1);

		peers[0]!.channel.send("last words");
		m.stop();
		await settleUntil(() => socket.readyState === 3);
		for (let i = 0; i < 20; i++) await hop();

		const data = (await socket.published()).filter((e) => e.kind === "data");
		expect(data).toHaveLength(1);
		expect(data[0]!.chunk).toContain("last words");
		expect(socket.readyState).toBe(3);
	});

	it("takes no new peer and says no hello while those frames go out", async () => {
		const signer = holdableSign();
		const { m, socket } = await startMesh(signer.sign);
		await hello(socket, REMOTE);
		await settleUntil(() => peers.length === 1);
		await settleUntil(() => socket.sent.filter((f) => f.startsWith('["EVENT"')).length >= 2);

		signer.hold();
		peers[0]!.channel.send("last words");
		m.stop();
		const before = (await socket.published()).filter((e) => e.kind === "hello").length;
		await hello(socket, "ee".repeat(32));
		for (let i = 0; i < 20; i++) await hop();
		signer.release();
		await settleUntil(() => socket.readyState === 3);
		for (let i = 0; i < 20; i++) await hop();

		expect(peers).toHaveLength(1);
		expect((await socket.published()).filter((e) => e.kind === "hello")).toHaveLength(before);
	});
});

// #386: every "Sync now" stops the session and starts another, and each socket it closed itself
// logged "relay disconnected", so a log of taps read like the relay dropping the phone.
describe("the sync log when a mesh closes its own socket", () => {
	it("says nothing about a socket it closed itself", async () => {
		const log: string[] = [];
		const { m, socket } = await startMesh(undefined, (line) => log.push(line));
		m.stop();
		socket.onclose?.({ code: 1000 });
		expect(log).not.toContain("relay disconnected");
	});

	it("still reports the relay dropping a live socket", async () => {
		const log: string[] = [];
		const { m, socket } = await startMesh(undefined, (line) => log.push(line));
		socket.onclose?.({ code: 1006 });
		expect(log).toContain("relay disconnected");
		m.stop();
	});
});
