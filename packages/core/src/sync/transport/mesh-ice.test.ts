import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../../util/bytes";
import { buildSignalEvent, encryptSignal } from "../nostr";
import { type MeshSession, startMeshSession } from "./peer-session";
import { createPeer, type PeerSignal } from "./webrtc-peer";

vi.mock("./webrtc-peer", () => ({ createPeer: vi.fn() }));

const GROUP_KEY = new Uint8Array(32).fill(7);
const REMOTE = "ff".repeat(32);
const OTHER = "ee".repeat(32);
const sockets: FakeSocket[] = [];
const reports: string[] = [];
const sessions: MeshSession[] = [];
/** Whether the fake relay answers a ticket request, as Bramble's relays do. */
let relayTickets = true;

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
		if (relayTickets && data === JSON.stringify(["BRAMBLE_TICKET"])) {
			queueMicrotask(() =>
				this.onmessage?.({ data: JSON.stringify(["BRAMBLE_TICKET", "ticket-1"]) }),
			);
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

const server = (username: string): RTCIceServer => ({
	urls: ["turn:turn.example.com:3478"],
	username,
	credential: "hmac",
});

async function start(
	fetchIce?: () => Promise<RTCIceServer[]>,
	iceUrl?: string,
): Promise<MeshSession> {
	const session = await startMeshSession({
		relayUrl: "wss://relay.example.com",
		iceUrl,
		groupKeyB64: bytesToBase64(GROUP_KEY),
		roomLabel: "bramble/sync",
		wasm: {
			nostr_generate_key: () => ({ secretKey: "AA==", publicKey: "AA==" }),
			nostr_sign: () => "AA==",
			nostr_verify: () => true,
		},
		report: (status) => reports.push(status),
		onPeer: async () => {},
		fetchIce: fetchIce && (async () => ({ servers: await fetchIce(), ttlSeconds: null })),
	});
	sessions.push(session);
	sockets[0]?.open();
	return session;
}

async function deliver(payload: object, from = REMOTE): Promise<void> {
	const content = await encryptSignal(GROUP_KEY, JSON.stringify(payload));
	const event = await buildSignalEvent(
		{ pubkeyHex: from, sign: async () => "ee".repeat(32) },
		"room",
		content,
		Math.floor(Date.now() / 1000),
	);
	const socket = sockets[0]!;
	socket.onmessage?.({ data: JSON.stringify(["EVENT", socket.subId(), event]) });
}

beforeEach(() => {
	sockets.length = 0;
	reports.length = 0;
	relayTickets = true;
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-10-08T10:00:00Z"));
	vi.stubGlobal("WebSocket", FakeSocket);
	vi.stubGlobal(
		"RTCPeerConnection",
		class {
			close(): void {}
		},
	);
	vi.mocked(createPeer).mockReset();
	vi.mocked(createPeer).mockImplementation(() => ({
		handleSignal: vi.fn(async () => {}),
		send: () => {},
		close: () => {},
	}));
});

afterEach(() => {
	for (const session of sessions.splice(0)) session.stop();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("ICE credentials for new peer connections", () => {
	it("mints fresh credentials for a late pairing attempt and again on reconnect", async () => {
		const mint = vi.fn(async () => ({
			ok: true,
			json: async () => ({
				iceServers: [server(`${Math.floor(Date.now() / 1000) + 60}:bramble`)],
				ttl: 60,
			}),
		}));
		vi.stubGlobal("fetch", mint);
		await start();

		// The inviter can wait for a scan longer than the TURN credential's lifetime.
		vi.setSystemTime(new Date("2026-10-08T10:01:01Z"));
		await deliver({ kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		const first = vi.mocked(createPeer).mock.calls[0]![0];
		expect(Number(first.iceServers![0]!.username!.split(":")[0])).toBeGreaterThan(
			Date.now() / 1000,
		);

		// Up, then dropped: one that never opened would move the pair to the relay instead.
		first.onOpen();
		first.onClose();
		vi.setSystemTime(new Date("2026-10-08T10:02:02Z"));
		await deliver({ kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
		const second = vi.mocked(createPeer).mock.calls[1]![0];
		expect(Number(second.iceServers![0]!.username!.split(":")[0])).toBeGreaterThan(
			Date.now() / 1000,
		);
		expect(second.iceServers![0]!.username).not.toBe(first.iceServers![0]!.username);
		expect(mint).toHaveBeenLastCalledWith("https://relay.example.com/ice-servers", {
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: JSON.stringify({ ticket: "ticket-1" }),
			signal: expect.any(AbortSignal),
		});
	});

	it("asks a relay that issues no tickets without one, once it has had its chance", async () => {
		relayTickets = false;
		const mint = vi.fn(async () => ({ ok: true, json: async () => ({ iceServers: [] }) }));
		vi.stubGlobal("fetch", mint);
		await start();

		await deliver({ kind: "hello", rtc: true });
		// Real time: the socket's 2 s for an answer has to run out first.
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1), { timeout: 10_000 });
		expect(mint).toHaveBeenCalledWith("https://relay.example.com/ice-servers", {
			method: "POST",
			signal: expect.any(AbortSignal),
		});
	}, 15_000);

	it("keeps the relay's ticket from an ICE endpoint on another host", async () => {
		const mint = vi.fn(async () => ({ ok: true, json: async () => ({ iceServers: [] }) }));
		vi.stubGlobal("fetch", mint);
		await start(undefined, "https://ice.elsewhere.example/ice-servers");

		await deliver({ kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		expect(mint).toHaveBeenCalledWith("https://ice.elsewhere.example/ice-servers", {
			method: "POST",
			signal: expect.any(AbortSignal),
		});
	});

	it("falls back to host candidates on mint failure and fetches again for the next connection", async () => {
		const mint = vi
			.fn()
			.mockResolvedValueOnce({ ok: false })
			.mockResolvedValueOnce({ ok: true, json: async () => ({ iceServers: [server("fresh")] }) });
		vi.stubGlobal("fetch", mint);
		await start();
		await deliver({ kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		const first = vi.mocked(createPeer).mock.calls[0]![0];
		expect(first.iceServers).toEqual([]);

		first.onOpen();
		first.onClose();
		await deliver({ kind: "hello", rtc: true });
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
		expect(vi.mocked(createPeer).mock.calls[1]![0].iceServers).toEqual([server("fresh")]);
	});

	it("keeps offers and candidates while the responder fetches credentials", async () => {
		let resolveIce!: (servers: RTCIceServer[]) => void;
		const fetchIce = vi.fn(
			() =>
				new Promise<RTCIceServer[]>((resolve) => {
					resolveIce = resolve;
				}),
		);
		await start(fetchIce);
		const offer: PeerSignal = { kind: "offer", sdp: "remote offer" };
		const candidate: PeerSignal = { kind: "candidate", candidate: { candidate: "remote ICE" } };
		await deliver(offer);
		await vi.waitFor(() => expect(fetchIce).toHaveBeenCalledTimes(1));
		await deliver(candidate);
		await deliver(offer);
		expect(createPeer).not.toHaveBeenCalled();

		resolveIce([server("fresh")]);
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		const peer = vi.mocked(createPeer).mock.results[0]!.value;
		await vi.waitFor(() => expect(peer.handleSignal).toHaveBeenCalledTimes(3));
		expect(peer.handleSignal).toHaveBeenCalledWith(offer);
		expect(peer.handleSignal).toHaveBeenCalledWith(candidate);
		expect(createPeer).toHaveBeenCalledWith(
			expect.objectContaining({
				initiator: false,
				iceServers: [server("fresh")],
			}),
		);
		expect(fetchIce).toHaveBeenCalledTimes(1);
	});

	it("keeps a candidate that arrives ahead of its offer", async () => {
		// The native engine (iOS, the Linux desktop) reports a candidate while its setLocalDescription
		// is still returning, so that candidate goes out before the offer. Dropped, ICE fell back on
		// whatever the peers could learn from each other's checks.
		await start(async () => []);
		const candidate: PeerSignal = { kind: "candidate", candidate: { candidate: "early ICE" } };
		const offer: PeerSignal = { kind: "offer", sdp: "remote offer" };
		await deliver(candidate);
		await deliver(offer);

		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
		const peer = vi.mocked(createPeer).mock.results[0]!.value;
		await vi.waitFor(() => expect(peer.handleSignal).toHaveBeenCalledTimes(2));
		expect(peer.handleSignal).toHaveBeenNthCalledWith(1, offer);
		expect(peer.handleSignal).toHaveBeenNthCalledWith(2, candidate);
	});

	describe("an offer from a peer it already holds", () => {
		// An offer only ever comes from a connection the other side has just started, so whatever is
		// held for that peer is over. Issue #205: applying it to a closed one fails, and no answer goes
		// back. These peers report their close, as createPeer does.
		const reportingCloses = () =>
			vi.mocked(createPeer).mockImplementation((callbacks) => ({
				handleSignal: vi.fn(async () => {}),
				send: () => {},
				close: vi.fn(() => callbacks.onClose()),
			}));
		const made = (n: number) => vi.mocked(createPeer).mock.results[n]!.value;
		const offer = (sdp: string): PeerSignal => ({ kind: "offer", sdp });

		it("starts a new connection for it and closes the old one", async () => {
			reportingCloses();
			await start(async () => []);

			await deliver(offer("first"));
			await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(1));
			await vi.waitFor(() => expect(made(0).handleSignal).toHaveBeenCalledWith(offer("first")));

			await deliver(offer("second"));
			await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(2));
			await vi.waitFor(() => expect(made(1).handleSignal).toHaveBeenCalledWith(offer("second")));

			expect(made(0).close).toHaveBeenCalledTimes(1);
			expect(made(0).handleSignal).toHaveBeenCalledTimes(1);
		});

		it("leaves the connection alone for an answer or a candidate", async () => {
			reportingCloses();
			await start(async () => []);
			const candidate: PeerSignal = { kind: "candidate", candidate: { candidate: "remote ICE" } };
			const answer: PeerSignal = { kind: "answer", sdp: "their answer" };

			await deliver(offer("first"));
			await vi.waitFor(() => expect(made(0).handleSignal).toHaveBeenCalledWith(offer("first")));
			await deliver(candidate);
			await deliver(answer);

			await vi.waitFor(() => expect(made(0).handleSignal).toHaveBeenCalledTimes(3));
			expect(createPeer).toHaveBeenCalledTimes(1);
			expect(made(0).close).not.toHaveBeenCalled();
		});
	});

	it("does not create a peer when stopped during an ICE request", async () => {
		let resolveIce!: (servers: RTCIceServer[]) => void;
		const fetchIce = vi.fn(
			() =>
				new Promise<RTCIceServer[]>((resolve) => {
					resolveIce = resolve;
				}),
		);
		const session = await start(fetchIce);
		await deliver({ kind: "hello", rtc: true });
		await vi.waitFor(() => expect(fetchIce).toHaveBeenCalledTimes(1));
		session.stop();
		resolveIce([server("fresh")]);
		// Drain the fetch continuation and peer creation before asserting no side effect.
		for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
		expect(createPeer).not.toHaveBeenCalled();
	});
});

describe("a peer's TURN credentials while they're young", () => {
	let minted = 0;
	/** A relay minting fresh credentials for each request, saying how long they live when given `ttl`,
	 * and that they can be used again unless `reuse` is false. */
	const relayMinting = (ttl?: number, reuse = true) => {
		const mint = vi.fn(async () => ({
			ok: true,
			json: async () => ({
				iceServers: [server(`u${++minted}`)],
				...(ttl === undefined ? {} : { ttl }),
				...(ttl !== undefined && reuse ? { reuse: true } : {}),
			}),
		}));
		vi.stubGlobal("fetch", mint);
		return mint;
	};
	const made = (i: number) => vi.mocked(createPeer).mock.calls[i]![0];
	/** A hello from `from`, and the connection it starts, the `count`th so far. */
	const connect = async (count: number, from = REMOTE) => {
		await deliver({ kind: "hello", rtc: true }, from);
		await vi.waitFor(() => expect(createPeer).toHaveBeenCalledTimes(count));
		return made(count - 1);
	};
	// Up, then dropped: one that never opened would move the pair to the relay instead.
	const drop = (peer: ReturnType<typeof made>) => {
		peer.onOpen();
		peer.onClose();
	};
	const minutesLater = (minutes: number) =>
		vi.setSystemTime(new Date(Date.parse("2026-10-08T10:00:00Z") + minutes * 60_000));

	it("reuses a peer's credentials for its reconnect while they're young", async () => {
		const mint = relayMinting(9000);
		await start();
		const first = await connect(1);
		drop(first);
		minutesLater(10);
		const second = await connect(2);
		expect(second.iceServers).toEqual(first.iceServers);
		expect(mint).toHaveBeenCalledTimes(1);
		expect(reports.filter((r) => r.startsWith("ICE:"))).toEqual(["ICE: relay servers ready"]);
	});

	it("asks again for a reconnect past 30 minutes", async () => {
		const mint = relayMinting(9000);
		await start();
		drop(await connect(1));
		minutesLater(31);
		await connect(2);
		expect(mint).toHaveBeenCalledTimes(2);
		expect(made(1).iceServers).not.toEqual(made(0).iceServers);
	});

	it("asks per connection when the relay sends no ttl", async () => {
		const mint = relayMinting();
		await start();
		drop(await connect(1));
		minutesLater(10);
		await connect(2);
		expect(mint).toHaveBeenCalledTimes(2);
	});

	it("asks per connection from a relay that sends a ttl without saying reuse", async () => {
		const mint = relayMinting(9000, false);
		await start();
		drop(await connect(1));
		minutesLater(10);
		await connect(2);
		expect(mint).toHaveBeenCalledTimes(2);
	});

	it("keeps a credential per peer", async () => {
		const mint = relayMinting(9000);
		await start();
		const first = await connect(1);
		const other = await connect(2, OTHER);
		expect(mint).toHaveBeenCalledTimes(2);
		expect(other.iceServers).not.toEqual(first.iceServers);
		drop(first);
		minutesLater(10);
		expect((await connect(3)).iceServers).toEqual(first.iceServers);
		expect(mint).toHaveBeenCalledTimes(2);
	});
});
