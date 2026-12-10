import { afterEach, describe, expect, it, vi } from "vitest";
import { identityWasm, peerPipe, rosterOf } from "../../test/transport-fakes";
import { AWAY_MS, type PeerSession } from "./mesh";
import {
	authenticateMember,
	authenticateOrHear,
	currentRoster,
	type GateVerdict,
	type HearingGate,
	type PeerAuthOptions,
	readRoster,
	rosterFingerprint,
} from "./peer-auth";

describe("authenticateMember skipPeer", () => {
	it("closes a peer it is told to skip before any handshake", async () => {
		const { a, b, closed } = peerPipe();
		const wasm = identityWasm();
		const init = vi.spyOn(wasm, "handshake_start_initiator");
		const resp = vi.spyOn(wasm, "handshake_start_responder");
		const reports: string[] = [];
		b.channel.send("bbbb");

		const result = await authenticateMember(
			{
				devicePrivB64: "priv-aaaa",
				devicePubB64: "aaaa",
				kkPskB64: "PSK",
				roster: rosterOf(["aaaa", "bbbb"]),
				wasm,
				report: (r) => reports.push(r),
				skipPeer: (pub) => pub === "bbbb",
			},
			a,
		);

		expect(result).toBeNull();
		expect(closed()).toBe(1);
		expect(init).not.toHaveBeenCalled();
		expect(resp).not.toHaveBeenCalled();
		expect(reports).toContain("bbbb is on the local link, not over the relay");
	});

	it("skips it for good where the transport can, so its next hello does not reconnect", async () => {
		const { a, b, closed } = peerPipe();
		const skip = vi.fn();
		b.channel.send("bbbb");

		await authenticateMember(
			{
				devicePrivB64: "priv-aaaa",
				devicePubB64: "aaaa",
				kkPskB64: "PSK",
				roster: rosterOf(["aaaa", "bbbb"]),
				wasm: identityWasm(),
				report: () => {},
				skipPeer: (pub) => pub === "bbbb",
			},
			{ ...a, skip },
		);

		expect(skip).toHaveBeenCalledOnce();
		expect(skip).toHaveBeenCalledWith();
		expect(closed()).toBe(0);
	});

	it("authenticates a peer skipPeer does not name", async () => {
		const { a, b } = peerPipe();
		const side = (pub: string, peer: typeof a) =>
			authenticateMember(
				{
					devicePrivB64: `priv-${pub}`,
					devicePubB64: pub,
					kkPskB64: "PSK",
					roster: rosterOf(["aaaa", "bbbb"]),
					wasm: identityWasm(),
					report: () => {},
					skipPeer: (other) => other === "cccc",
				},
				peer,
			);
		const [fromA, fromB] = await Promise.all([side("aaaa", a), side("bbbb", b)]);
		expect(fromA?.peerPub).toBe("bbbb");
		expect(fromB?.peerPub).toBe("aaaa");
	});
});

describe("a peer the roster doesn't hold", () => {
	const opts = (pub: string, roster: string[]) => ({
		devicePrivB64: `priv-${pub}`,
		devicePubB64: pub,
		kkPskB64: "PSK",
		roster: rosterOf(roster),
		wasm: identityWasm(),
		report: () => {},
	});
	const gate = (verdict: GateVerdict, asked: string[] = []): HearingGate => ({
		verdict: (p) => {
			asked.push(p);
			return verdict;
		},
	});

	it("is closed before any handshake by a member-only session, whatever it is", async () => {
		// File sync authenticates this way: it has nothing that could hear a stranger out.
		const { a, b, closed } = peerPipe();
		const o = opts("aaaa", ["aaaa"]);
		const init = vi.spyOn(o.wasm, "handshake_start_initiator");
		b.channel.send("bbbb");
		expect(await authenticateMember(o, a)).toBeNull();
		expect(closed()).toBe(1);
		expect(init).not.toHaveBeenCalled();
	});

	it("is closed before any handshake unless the gate says to hear it", async () => {
		const { a, b, closed } = peerPipe();
		b.channel.send("bbbb");
		expect(await authenticateOrHear(opts("aaaa", ["aaaa"]), a, gate({ awayMs: 0 }))).toBeNull();
		expect(closed()).toBe(1);
	});

	it("proves who it is with the handshake, and can be read but not written to", async () => {
		const { a, b } = peerPipe();
		const asked: string[] = [];
		const [fromA, fromB] = await Promise.all([
			authenticateOrHear(opts("aaaa", ["aaaa"]), a, gate("hear", asked)),
			authenticateOrHear(opts("bbbb", ["aaaa", "bbbb"]), b, gate("hear")),
		]);
		expect(asked).toEqual(["bbbb"]);
		expect(fromB).toMatchObject({ kind: "member", peerPub: "aaaa" });
		expect(fromA).toMatchObject({ kind: "stranger", peerPub: "bbbb" });
		expect(Object.keys(fromA ?? {}).sort()).toEqual([
			"close",
			"decrypt",
			"forget",
			"kind",
			"peerPub",
			"recv",
		]);
	});

	it("isn't asked about, or shaken hands with, when what it sent isn't shaped like a key", async () => {
		const asked: string[] = [];
		for (const junk of ["bm9pc2UtYmVhdA==", "aaa", "ct1~{}", "aa a"]) {
			const { a, b, closed } = peerPipe();
			const o = opts("aaaa", ["aaaa"]);
			const init = vi.spyOn(o.wasm, "handshake_start_initiator");
			const resp = vi.spyOn(o.wasm, "handshake_start_responder");
			b.channel.send(junk);
			expect(await authenticateOrHear(o, a, gate("hear", asked))).toBeNull();
			expect(closed()).toBe(1);
			expect(init).not.toHaveBeenCalled();
			expect(resp).not.toHaveBeenCalled();
		}
		expect(asked).toEqual([]);
	});

	it("skips a stranger for as long as the gate says, against the roster it judged", async () => {
		const { a, b, closed } = peerPipe();
		const skip = vi.fn();
		b.channel.send("bbbb");
		const result = await authenticateOrHear(
			opts("aaaa", ["aaaa"]),
			{ ...a, skip },
			gate({ awayMs: 120_000 }),
		);
		expect(result).toBeNull();
		expect(skip).toHaveBeenCalledOnce();
		expect(skip).toHaveBeenCalledWith(120_000, rosterFingerprint(rosterOf(["aaaa"])));
		expect(closed()).toBe(0);
	});

	it("closes one waiting in line plainly, without a skip", async () => {
		const { a, b, closed } = peerPipe();
		const skip = vi.fn();
		b.channel.send("bbbb");
		expect(
			await authenticateOrHear(opts("aaaa", ["aaaa"]), { ...a, skip }, gate({ awayMs: 0 })),
		).toBeNull();
		expect(closed()).toBe(1);
		expect(skip).not.toHaveBeenCalled();
	});

	it("skips a stranger for an hour in a member-only session", async () => {
		const { a, b, closed } = peerPipe();
		const skip = vi.fn();
		b.channel.send("bbbb");
		expect(await authenticateMember(opts("aaaa", ["aaaa"]), { ...a, skip })).toBeNull();
		expect(skip).toHaveBeenCalledOnce();
		expect(skip).toHaveBeenCalledWith(AWAY_MS, rosterFingerprint(rosterOf(["aaaa"])));
		expect(closed()).toBe(0);
	});

	it("closes plainly what isn't shaped like a key, even where the session can skip", async () => {
		// Two members on relay-forward: a stray frame read as a claim mustn't make one ignore the other.
		for (const junk of ["bm9pc2UtYmVhdA==", "aaa", "ct1~{}", "aa a"]) {
			for (const authenticate of [
				(o: PeerAuthOptions, p: PeerSession) => authenticateOrHear(o, p, gate("hear")),
				(o: PeerAuthOptions, p: PeerSession) => authenticateMember(o, p),
			]) {
				const { a, b, closed } = peerPipe();
				const skip = vi.fn();
				const reports: string[] = [];
				b.channel.send(junk);
				const o = { ...opts("aaaa", ["aaaa"]), report: (r: string) => void reports.push(r) };
				expect(await authenticate(o, { ...a, skip })).toBeNull();
				expect(closed()).toBe(1);
				expect(skip).not.toHaveBeenCalled();
				expect(reports).toEqual([]);
			}
		}
	});

	it("closes plainly a stray frame as long as a key, which its padding tells apart", async () => {
		// An encrypted {"resend":true} is 31 bytes: 44 characters of base64, like a 32-byte key, but "==".
		const own = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
		const stray = btoa(String.fromCharCode(...new Uint8Array(31).fill(2)));
		expect([own.length, stray.length]).toEqual([44, 44]);
		for (const authenticate of [
			(o: PeerAuthOptions, p: PeerSession) => authenticateOrHear(o, p, gate({ awayMs: 600_000 })),
			(o: PeerAuthOptions, p: PeerSession) => authenticateMember(o, p),
		]) {
			const { a, b, closed } = peerPipe();
			const skip = vi.fn();
			const reports: string[] = [];
			b.channel.send(stray);
			const o = { ...opts(own, [own]), report: (r: string) => void reports.push(r) };
			expect(await authenticate(o, { ...a, skip })).toBeNull();
			expect(closed()).toBe(1);
			expect(skip).not.toHaveBeenCalled();
			expect(reports).toEqual([]);
		}
	});

	it("closes a stranger where the session can't skip", async () => {
		const { a, b, closed } = peerPipe();
		b.channel.send("bbbb");
		expect(
			await authenticateOrHear(opts("aaaa", ["aaaa"]), a, gate({ awayMs: 120_000 })),
		).toBeNull();
		expect(closed()).toBe(1);
	});
});

describe("reading this device's roster", () => {
	it("reads no roster as null, and current falls back to the snapshot", async () => {
		const snapshot = rosterOf(["aaaa"]);
		const unreadable = [
			async () => {
				throw new Error("locked");
			},
			async () => "not a roster",
		];
		expect(await readRoster({})).toBeNull();
		for (const fetchLocalRoster of unreadable) {
			expect(await readRoster({ fetchLocalRoster })).toBeNull();
			expect(await currentRoster({ roster: snapshot, fetchLocalRoster })).toBe(snapshot);
		}
	});
});

describe("a stranger's Noise session", () => {
	it("is dropped with forget, and close wakes a read waiting on it", async () => {
		const { a, b } = peerPipe();
		const wasm = { ...identityWasm(), handshake_close: vi.fn() };
		const [stranger] = await Promise.all([
			authenticateOrHear(
				{
					devicePrivB64: "priv-aaaa",
					devicePubB64: "aaaa",
					kkPskB64: "PSK",
					roster: rosterOf(["aaaa"]),
					wasm,
					report: () => {},
				},
				a,
				{ verdict: () => "hear" },
			),
			authenticateOrHear(
				{
					devicePrivB64: "priv-bbbb",
					devicePubB64: "bbbb",
					kkPskB64: "PSK",
					roster: rosterOf(["aaaa", "bbbb"]),
					wasm: identityWasm(),
					report: () => {},
				},
				b as PeerSession,
				{ verdict: () => ({ awayMs: 0 }) },
			),
		]);
		if (stranger?.kind !== "stranger") throw new Error("expected a stranger");
		const waiting = stranger.recv();
		stranger.close();
		expect(await waiting).toBeNull();
		await stranger.forget();
		expect(wasm.handshake_close).toHaveBeenCalledWith(1);
	});
});

describe("a handshake that doesn't finish", () => {
	afterEach(() => vi.useRealTimers());
	const opts = (wasm: ReturnType<typeof identityWasm>) => ({
		devicePrivB64: "priv-aaaa",
		devicePubB64: "aaaa",
		kkPskB64: "PSK",
		roster: rosterOf(["aaaa"]),
		wasm,
		report: () => {},
	});

	it("drops the Noise session it started when the other side's message doesn't open", async () => {
		const { a, b } = peerPipe();
		const wasm = {
			...identityWasm(),
			handshake_read: () => {
				throw new Error("bad message");
			},
			handshake_close: vi.fn(),
		};
		b.channel.send("bbbb");
		b.channel.send("not noise");
		expect(await authenticateOrHear(opts(wasm), a, { verdict: () => "hear" })).toBeNull();
		expect(wasm.handshake_close).toHaveBeenCalledWith(1);
	});

	it("drops the session of one that stalls, even when the host made it after giving up", async () => {
		vi.useFakeTimers();
		const { a, b } = peerPipe();
		let made = (_id: number) => {};
		const wasm = {
			...identityWasm(),
			// A native call that answers late, after the handshake timed out.
			handshake_start_initiator: () =>
				new Promise<{ sessionId: number; message: string }>((resolve) => {
					made = (id) => resolve({ sessionId: id, message: "open" });
				}),
			handshake_close: vi.fn(),
		};
		b.channel.send("bbbb");
		const result = authenticateOrHear(opts(wasm), a, { verdict: () => "hear" });
		await vi.advanceTimersByTimeAsync(16_000);
		expect(await result).toBeNull();
		made(7);
		await vi.advanceTimersByTimeAsync(0);
		expect(wasm.handshake_close).toHaveBeenCalledWith(7);
	});
});

describe("the handshake a peer gets", () => {
	/** Both ends authenticating, each reading the other's mesh flag as `kk`, or both on the local
	 * link. What A's initiator and B's responder were handed. */
	async function both(kk: number | "local") {
		const { a, b } = peerPipe();
		const reports: string[] = [];
		const side = (pub: string, { local: _local, ...peer }: PeerSession) => {
			const wasm = identityWasm();
			const starts = [
				vi.spyOn(wasm, "handshake_start_initiator"),
				vi.spyOn(wasm, "handshake_start_responder"),
			];
			const authed = authenticateMember(
				{
					devicePrivB64: `priv-${pub}`,
					devicePubB64: pub,
					kkPskB64: "PSK",
					roster: rosterOf(["aaaa", "bbbb"]),
					wasm,
					report: (r) => reports.push(r),
				},
				kk === "local" ? { ...peer, local: true } : { ...peer, peerKk: () => kk },
			);
			return { authed, starts };
		};
		const fromA = side("aaaa", a);
		const fromB = side("bbbb", b);
		const [authedA, authedB] = await Promise.all([fromA.authed, fromB.authed]);
		expect([authedA?.peerPub, authedB?.peerPub]).toEqual(["bbbb", "aaaa"]);
		// "aaaa" sorts first, so it opens.
		expect(fromA.starts[1]).not.toHaveBeenCalled();
		expect(fromB.starts[0]).not.toHaveBeenCalled();
		const args = (spy: (typeof fromA.starts)[number]) =>
			spy.mock.calls.map(([priv, pub, psk]) => ({ priv, pub, psk }));
		return { initiator: args(fromA.starts[0]!), responder: args(fromB.starts[1]!), reports };
	}

	it("a current peer gets KKpsk2", async () => {
		const { initiator, responder, reports } = await both(2);
		expect(initiator).toStrictEqual([{ priv: "priv-aaaa", pub: "bbbb", psk: "PSK" }]);
		expect(responder).toStrictEqual([{ priv: "priv-bbbb", pub: "aaaa", psk: "PSK" }]);
		expect(reports).toEqual([]);
	});

	it("a later build's kk 3 reads as current", async () => {
		const { initiator, responder } = await both(3);
		expect([initiator[0]?.psk, responder[0]?.psk]).toEqual(["PSK", "PSK"]);
	});

	it("an older peer gets plain KK and the log says why", async () => {
		const { initiator, responder, reports } = await both(1);
		expect(initiator).toStrictEqual([{ priv: "priv-aaaa", pub: "bbbb", psk: undefined }]);
		expect(responder).toStrictEqual([{ priv: "priv-bbbb", pub: "aaaa", psk: undefined }]);
		expect(reports.sort()).toEqual([
			"aaaa runs an older version: syncing without post-quantum protection",
			"bbbb runs an older version: syncing without post-quantum protection",
		]);
	});

	it("a current peer with no key to hand is an error, not plain KK", async () => {
		const { a, b, closed } = peerPipe();
		const wasm = identityWasm();
		const init = vi.spyOn(wasm, "handshake_start_initiator");
		const reports: string[] = [];
		// Its claim and its answer, queued: a start, if there were one, would complete.
		b.channel.send("bbbb");
		b.channel.send("answer");
		const result = await authenticateMember(
			{
				devicePrivB64: "priv-aaaa",
				devicePubB64: "aaaa",
				kkPskB64: "",
				roster: rosterOf(["aaaa", "bbbb"]),
				wasm,
				report: (r) => reports.push(r),
			},
			{ ...a, peerKk: () => 2 },
		);
		expect(result).toBeNull();
		expect(init).not.toHaveBeenCalled();
		expect(closed()).toBe(1);
		expect(reports).toEqual(["handshake failed: no pre-shared key for a peer that speaks KKpsk2"]);
	});

	it("a local session gets plain KK and says nothing", async () => {
		const { initiator, responder, reports } = await both("local");
		expect([initiator[0]?.psk, responder[0]?.psk]).toEqual([undefined, undefined]);
		expect(reports).toEqual([]);
	});

	it("a session from neither the mesh nor the local link is an error, not plain KK", async () => {
		const { a, b, closed } = peerPipe();
		const { local: _local, ...unmarked } = a;
		const wasm = identityWasm();
		const init = vi.spyOn(wasm, "handshake_start_initiator");
		const reports: string[] = [];
		b.channel.send("bbbb");
		b.channel.send("answer");
		const result = await authenticateMember(
			{
				devicePrivB64: "priv-aaaa",
				devicePubB64: "aaaa",
				kkPskB64: "PSK",
				roster: rosterOf(["aaaa", "bbbb"]),
				wasm,
				report: (r) => reports.push(r),
			},
			unmarked,
		);
		expect(result).toBeNull();
		expect(init).not.toHaveBeenCalled();
		expect(closed()).toBe(1);
		expect(reports).toEqual([
			"handshake failed: a session from neither the mesh nor the local link",
		]);
	});
});
