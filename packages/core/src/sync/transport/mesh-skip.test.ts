import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSignalEvent, decryptSignal, encryptSignal } from "..";
import { joinMesh, type PeerSession } from "./mesh";
import { chunkMessage, padMessage } from "./relay-channel";

// A peer the sync layer skips because it is on the local link (the desktop app and its browser)
// must stay skipped. Closing it like any other peer cleared `known`, so its next hello set the
// connection up again, through the relay, every few seconds for as long as both ran.

const GROUP_KEY = new Uint8Array(32).fill(7);
const SELF = "ab".repeat(32);
const REMOTE = "ff".repeat(32);
const A = "f1".repeat(32);
const B = "f2".repeat(32);
const C = "f3".repeat(32);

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
	send(data: string) {
		this.sent.push(data);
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
}

const realSetTimeout = globalThis.setTimeout;
const hop = () => new Promise((r) => realSetTimeout(r, 0));
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await hop();
};
const settleUntil = async (ok: () => boolean): Promise<void> => {
	for (let i = 0; i < 500 && !ok(); i++) await hop();
};

async function tick(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	await settle();
}

const peers: PeerSession[] = [];
const started: { stop: () => void }[] = [];

async function mesh() {
	const m = await joinMesh({
		relayUrl: "wss://relay.invalid",
		groupKey: GROUP_KEY,
		roomLabel: "bramble/sync",
		signer: {
			pubkeyHex: "ab".repeat(32),
			signer: { pubkeyHex: "ab".repeat(32), sign: async () => "cd".repeat(32) },
			verifier: { verify: async () => true },
		},
		onStatus: () => {},
		onPeer: (p) => peers.push(p),
	});
	started.push(m);
	return m;
}

async function deliver(socket: FakeSocket, from: string, payload: object): Promise<void> {
	const content = await encryptSignal(GROUP_KEY, JSON.stringify(payload));
	const event = await buildSignalEvent(
		{ pubkeyHex: from, sign: async () => "ee".repeat(32) },
		"room",
		content,
		Math.floor(Date.now() / 1000),
	);
	socket.onmessage?.({ data: JSON.stringify(["EVENT", socket.subId(), event]) });
	await settle();
}

/** The remote's hello, with no WebRTC, so the mesh opens a relay channel at once. */
const deliverHello = (socket: FakeSocket, from = REMOTE): Promise<void> =>
	deliver(socket, from, { kind: "hello", rtc: false });

async function deliverData(socket: FakeSocket, from: string, text: string): Promise<void> {
	for (const frame of chunkMessage(0, padMessage(text))) {
		await deliver(socket, from, { kind: "data", to: SELF, ...frame });
	}
}

/** Everything the mesh published, decrypted. */
async function published(): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	for (const frame of sockets[0]?.sent ?? []) {
		if (!frame.startsWith("[")) continue;
		const msg = JSON.parse(frame);
		if (msg[0] === "EVENT") out.push(JSON.parse(await decryptSignal(GROUP_KEY, msg[1].content)));
	}
	return out;
}

/** Events the mesh has sent so far, sealed or not decrypted yet. */
const sentEvents = () => (sockets[0]?.sent ?? []).filter((f) => f.startsWith('["EVENT"')).length;

/** Runs `step`, then waits for `n` more events: sealing one takes real time, more than settle on
 * a busy runner, so the last hello published might otherwise still be an older one. */
async function sending(n: number, step: () => Promise<void>): Promise<void> {
	const before = sentEvents();
	await step();
	await settleUntil(() => sentEvents() >= before + n);
}

/** Joined, with a relay peer for each remote that said hello. */
async function meshWith(...remotes: string[]) {
	const m = await mesh();
	sockets[0]?.open();
	await tick(0);
	for (const remote of remotes) {
		await deliverHello(sockets[0]!, remote);
		await settleUntil(() => peers.some((p) => p.remotePubkey === remote));
	}
	const peer = (remote: string) => peers.find((p) => p.remotePubkey === remote)!;
	return { m, peer };
}

beforeEach(() => {
	sockets.length = 0;
	peers.length = 0;
	vi.stubGlobal("WebSocket", FakeSocket as unknown as typeof WebSocket);
	vi.useFakeTimers();
});

afterEach(async () => {
	for (const m of started.splice(0)) m.stop();
	await tick(0);
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("a peer skipped for the local link", () => {
	it("is not connected again on its next hello, even after an announce tick", async () => {
		await mesh();
		sockets[0]?.open();
		await tick(0);

		await deliverHello(sockets[0]!);
		await settleUntil(() => peers.length === 1);
		expect(peers).toHaveLength(1);
		// As peer-auth does: skip where the session can, close where it cannot.
		const peer = peers[0]!;
		if (peer.skip) peer.skip();
		else peer.close();

		await deliverHello(sockets[0]!);
		await tick(31_000);
		await deliverHello(sockets[0]!);

		expect(peers).toHaveLength(1);
	});

	it("is connected again after an ordinary close, as before", async () => {
		await mesh();
		sockets[0]?.open();
		await tick(0);

		await deliverHello(sockets[0]!);
		await settleUntil(() => peers.length === 1);
		peers[0]!.close();

		await tick(31_000);
		await deliverHello(sockets[0]!);
		await settleUntil(() => peers.length === 2);

		expect(peers).toHaveLength(2);
	});
});

describe("a peer turned away for a time", () => {
	it("ignores a turned-away peer's relay data meanwhile", async () => {
		const { peer } = await meshWith(REMOTE);
		peer(REMOTE).skip?.(60_000, 1);

		await deliverData(sockets[0]!, REMOTE, "still knocking");
		await tick(30_000);
		await deliverData(sockets[0]!, REMOTE, "still knocking");
		expect(peers).toHaveLength(1);

		await tick(31_000);
		await deliverData(sockets[0]!, REMOTE, "after the time");
		await settleUntil(() => peers.length === 2);
		expect(peers).toHaveLength(2);
	});

	it("lets back on a roster change only the skips made against another roster", async () => {
		const { m, peer } = await meshWith(A, B, C);
		peer(A).skip?.(3_600_000, 1);
		peer(B).skip?.(3_600_000, 2);
		peer(C).skip?.();

		m.letBack(2);
		for (const remote of [A, B, C]) await deliverHello(sockets[0]!, remote);
		await settleUntil(() => peers.length > 3);
		await settle();

		expect(peers.slice(3).map((p) => p.remotePubkey)).toEqual([A]);
	});

	it("says it is turning away only while a timed skip runs", async () => {
		const { m, peer } = await meshWith(A, B);
		expect(m.turningAway()).toBe(false);

		peer(A).skip?.(60_000, 1);
		expect(m.turningAway()).toBe(true);
		await tick(61_000);
		expect(m.turningAway()).toBe(false);

		peer(B).skip?.();
		expect(m.turningAway()).toBe(false);
	});

	it("letBack names each device let back in one hello, and publishes nothing else", async () => {
		// Nothing an older build could take for a WebRTC signal: it reads only a hello's rtc and relayTo.
		const { m, peer } = await meshWith(A, B);
		peer(A).skip?.(3_600_000, 1);
		peer(B).skip?.(3_600_000, 1);
		await settle();
		const before = (await published()).length;

		m.letBack(2);
		await settle();

		const out = (await published()).slice(before);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({ kind: "hello", back: [A, B] });

		m.letBack(3);
		await settle();
		expect((await published()).slice(before)).toHaveLength(1);
	});

	it("names a device let back in every hello until its data arrives", async () => {
		const { m, peer } = await meshWith(A);
		peer(A).skip?.(3_600_000, 1);
		m.letBack(2);
		await sending(2, () => tick(30_000));
		const hellos = () => published().then((out) => out.filter((p) => p.kind === "hello"));
		expect((await hellos()).at(-1)?.back).toEqual([A]);

		await deliverHello(sockets[0]!, A);
		await deliverData(sockets[0]!, A, "back again");
		await sending(1, () => tick(30_000));
		expect((await hellos()).at(-1)).not.toHaveProperty("back");
	});

	it("stops naming a device let back once its skip would have ended", async () => {
		const { m, peer } = await meshWith(A);
		peer(A).skip?.(60_000, 1);
		await sending(1, async () => m.letBack(2));
		const hellos = () => published().then((out) => out.filter((p) => p.kind === "hello"));
		expect((await hellos()).at(-1)?.back).toEqual([A]);

		await sending(2, () => tick(61_000));
		expect((await hellos()).at(-1)).not.toHaveProperty("back");
	});

	it("stops naming a device let back that is turned away again", async () => {
		const { m, peer } = await meshWith(A);
		peer(A).skip?.(3_600_000, 1);
		m.letBack(2);
		await deliverHello(sockets[0]!, A);
		await settleUntil(() => peers.length === 2);
		const hellos = () => published().then((out) => out.filter((p) => p.kind === "hello"));
		expect((await hellos()).at(-1)?.back).toEqual([A]);

		peers[1]?.skip?.(3_600_000, 2);
		await sending(1, () => tick(30_000));
		expect((await hellos()).at(-1)).not.toHaveProperty("back");
	});

	it("a relay device told away comes back on a hello that lets it back", async () => {
		const { m } = await meshWith();
		await deliver(sockets[0]!, REMOTE, { kind: "away", to: SELF, ms: 3_600_000 });
		await deliverHello(sockets[0]!);
		await settle();
		expect(peers).toHaveLength(0);

		await deliver(sockets[0]!, REMOTE, { kind: "hello", rtc: false, back: [SELF] });
		await settleUntil(() => peers.length === 1);
		expect(peers.map((p) => p.remotePubkey)).toEqual([REMOTE]);
		expect(m.turningAway()).toBe(false);
	});

	it("forgets skips that ran out", async () => {
		const { m, peer } = await meshWith(REMOTE);
		const skippedAt = Date.now();
		peer(REMOTE).skip?.(60_000, 1);
		await tick(61_000);
		expect(m.turningAway()).toBe(false);

		// Gone, not merely past: with the clock back inside the old minute, nothing is left to find.
		vi.setSystemTime(skippedAt + 30_000);
		expect(m.turningAway()).toBe(false);
		await deliverHello(sockets[0]!);
		await settleUntil(() => peers.length === 2);
		expect(peers).toHaveLength(2);
	});
});
