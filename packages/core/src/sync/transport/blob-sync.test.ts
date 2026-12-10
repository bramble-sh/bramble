import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryBlobStore, sameBytes, sha256Hex } from "../../test/memory-blob-store";
import {
	identityWasm,
	peerPipe,
	relayWasm,
	rosterOf,
	sourceFor,
	testBlobSession,
	turningAwayRelay,
} from "../../test/transport-fakes";
import { bytesToBase64 } from "../../util/bytes";
import type { BlobStore } from "../../vault/blob-store";
import { decodeRoster, encodeRoster, type RosterPayload } from "..";
import { deriveKkPsk } from "../nostr";
import {
	type BlobSyncOptions,
	type StatusSnapshot,
	statusOf,
	type WantedBlob,
	WINDOW,
} from "./blob-sync";
import type { PeerSession } from "./mesh";
import { rosterFingerprint } from "./peer-auth";
import type { PeerSource } from "./peer-session";

// What has to hold: a file moves only on request, arrives whole and verified, resumes where it
// was cut off, is refused if its bytes are wrong, and is never served to a revoked device.
// Driven over an in-memory pipe (a PeerSource), so no relay, ICE or WebRTC is involved; the
// WebRTC-only rule for the mesh path is pinned in mesh-webrtc-only.test.ts.

const bytes = (len: number, seed: number) =>
	Uint8Array.from({ length: len }, (_, i) => (i * seed + (i >> 10)) % 251);

async function sealedFile(len: number, seed: number) {
	const body = bytes(len, seed);
	return { body, hash: await sha256Hex(body), size: len };
}

const start = (
	pub: string,
	peer: PeerSession,
	blobs: BlobStore,
	wanted: WantedBlob[],
	extra: Partial<BlobSyncOptions> = {},
) => testBlobSession(pub, sourceFor(peer).source, blobs, wanted, extra);

describe("blob sync", () => {
	it("pulls a missing file in windows, whole and verified", async () => {
		const file = await sealedFile(2 * WINDOW + 777, 7);
		const holder = memoryBlobStore().store;
		await holder.put(file.hash, file.body);
		const fetcher = memoryBlobStore().store;
		const received: string[] = [];
		const link = peerPipe();

		const a = await start("aaaa", link.a, holder, [file]);
		const b = await start("bbbb", link.b, fetcher, [file], {
			onReceived: (h) => received.push(h),
		});
		await vi.waitFor(() => expect(received).toEqual([file.hash]), { timeout: 10_000 });
		expect(sameBytes(await fetcher.read(file.hash), file.body)).toBe(true);
		a.stop();
		b.stop();
	});

	it("ignores skipPeer on the local link", async () => {
		const file = await sealedFile(1000, 5);
		const holder = memoryBlobStore().store;
		await holder.put(file.hash, file.body);
		const fetcher = memoryBlobStore().store;
		const link = peerPipe();
		const a = await start("aaaa", link.a, holder, [file], { skipPeer: () => true });
		const b = await start("bbbb", link.b, fetcher, [file], { skipPeer: () => true });
		await vi.waitFor(async () => expect(await fetcher.has(file.hash)).toBe(true), {
			timeout: 10_000,
		});
		a.stop();
		b.stop();
	});

	it("fetches nothing the vault does not name", async () => {
		const file = await sealedFile(1000, 3);
		const holder = memoryBlobStore().store;
		await holder.put(file.hash, file.body);
		const fetcher = memoryBlobStore().store;
		const link = peerPipe();
		const a = await start("aaaa", link.a, holder, [file]);
		// b's manifest names nothing: a file it was never told about is not its to fetch.
		const b = await start("bbbb", link.b, fetcher, []);
		await new Promise((r) => setTimeout(r, 200));
		expect(await fetcher.has(file.hash)).toBe(false);
		a.stop();
		b.stop();
	});

	// A peer holding the wrong bytes under a hash (corrupt, or hostile) can cost a retry. It can
	// never cost the vault a wrong file, because nothing is stored until it hashes to its name.
	it("drops each peer's Noise session when the peer goes", async () => {
		// The crypto host keeps 1024 sessions at most, the oldest going first: one never dropped would
		// in time push out a live peer's.
		const link = peerPipe();
		const closed: number[] = [];
		const wasm = {
			...identityWasm(),
			handshake_close: (sid: number) => {
				closed.push(sid);
			},
		};
		const connected: string[] = [];
		const a = await start("aaaa", link.a, memoryBlobStore().store, [], {
			wasm,
			report: (line) => connected.push(line),
		});
		const b = await start("bbbb", link.b, memoryBlobStore().store, []);
		await vi.waitFor(() => expect(connected).toContain("file peer bbbb connected"));
		a.stop();
		expect(closed).toEqual([1]);
		b.stop();
	});

	it("refuses a file whose bytes do not hash to its name", async () => {
		const file = await sealedFile(5000, 11);
		const backend = memoryBlobStore();
		// Plant wrong bytes under the right name, beneath the store's own checks.
		await backend.backend.appendStaged(file.hash, bytes(5000, 99));
		await backend.backend.publishStaged(file.hash);
		const fetcher = memoryBlobStore().store;
		const reports: string[] = [];
		const link = peerPipe();
		const a = await start("aaaa", link.a, backend.store, [file]);
		const b = await start("bbbb", link.b, fetcher, [file], { report: (s) => reports.push(s) });
		await vi.waitFor(() => expect(reports.some((r) => r.includes("rejected"))).toBe(true), {
			timeout: 10_000,
		});
		expect(await fetcher.has(file.hash)).toBe(false);
		a.stop();
		b.stop();
	});

	it("resumes from what a cut-off transfer already staged", async () => {
		const file = await sealedFile(3 * WINDOW, 5);
		const holder = memoryBlobStore().store;
		await holder.put(file.hash, file.body);
		const fetcher = memoryBlobStore();
		// Half of it arrived before the connection dropped.
		await fetcher.backend.appendStaged(file.hash, file.body.subarray(0, WINDOW + 10));
		const wants: number[] = [];
		const link = peerPipe();
		const a = await start("aaaa", link.a, holder, [file]);
		const send = link.b.channel.send;
		link.b.channel.send = (d: string) => {
			if (d.includes('"t":"want"')) wants.push(JSON.parse(d).o);
			send(d);
		};
		const b = await start("bbbb", link.b, fetcher.store, [file]);
		await vi.waitFor(async () => expect(await fetcher.store.has(file.hash)).toBe(true), {
			timeout: 10_000,
		});
		expect(wants[0]).toBe(WINDOW + 10);
		expect(sameBytes(await fetcher.store.read(file.hash), file.body)).toBe(true);
		a.stop();
		b.stop();
	});

	it("serves nothing to a device revoked mid-session", async () => {
		const file = await sealedFile(4000, 13);
		const holder = memoryBlobStore().store;
		await holder.put(file.hash, file.body);
		const fetcher = memoryBlobStore().store;
		let revoked = false;
		const link = peerPipe();
		const a = await start("aaaa", link.a, holder, [file], {
			// The holder learns of the revocation after the session was set up.
			fetchLocalRoster: async () => JSON.stringify(rosterOf(revoked ? ["aaaa"] : ["aaaa", "bbbb"])),
		});
		revoked = true;
		const b = await start("bbbb", link.b, fetcher, [file]);
		await new Promise((r) => setTimeout(r, 300));
		expect(await fetcher.has(file.hash)).toBe(false);
		a.stop();
		b.stop();
	});

	// A file attached after both sessions started is announced and fetched without a restart.
	it("picks up a file that arrives on the holder later", async () => {
		const file = await sealedFile(3000, 19);
		const holder = memoryBlobStore().store;
		const fetcher = memoryBlobStore().store;
		const link = peerPipe();
		const a = await start("aaaa", link.a, holder, [file]);
		const b = await start("bbbb", link.b, fetcher, [file]);
		await new Promise((r) => setTimeout(r, 100));
		expect(await fetcher.has(file.hash)).toBe(false);
		await holder.put(file.hash, file.body);
		a.poke();
		await vi.waitFor(async () => expect(await fetcher.has(file.hash)).toBe(true), {
			timeout: 10_000,
		});
		a.stop();
		b.stop();
	});
});

describe("statusOf", () => {
	const H = "a".repeat(64);
	const LAPTOP = { id: "node-laptop", label: "Laptop" };
	const base: StatusSnapshot = {
		now: 1000,
		active: null,
		peers: [],
		passOver: new Map(),
		unreachable: false,
		linkOnly: false,
		device: (pub) => (pub === "aaaa" ? LAPTOP : null),
	};
	const holding = { pub: "aaaa", has: new Set([H]) };
	const without = { pub: "aaaa", has: new Set<string>() };

	it("is downloading, from whom and how far, while the file comes in", () => {
		const active = { hash: H, from: "aaaa", received: 40, size: 100 };
		expect(statusOf(H, { ...base, active, peers: [holding] })).toEqual({
			state: "downloading",
			from: LAPTOP,
			received: 40,
			size: 100,
		});
	});

	it("is queued while a connected device has it and another file is coming in", () => {
		const active = { hash: "b".repeat(64), from: "aaaa", received: 0, size: 1 };
		expect(statusOf(H, { ...base, active, peers: [holding] })).toEqual({
			state: "queued",
			from: LAPTOP,
		});
	});

	it("is retrying while every device that has it is passed over after a failed transfer", () => {
		const passOver = new Map([[`aaaa:${H}`, 5000]]);
		expect(statusOf(H, { ...base, peers: [holding], passOver })).toEqual({
			state: "retrying",
			from: LAPTOP,
		});
	});

	it("names no device it can't put a name to", () => {
		expect(statusOf(H, { ...base, peers: [{ pub: "zzzz", has: new Set([H]) }] })).toEqual({
			state: "queued",
			from: null,
		});
	});

	it("puts a device it can't reach ahead of connected ones without the file", () => {
		expect(statusOf(H, { ...base, peers: [without], unreachable: true })).toEqual({
			state: "unreachable",
		});
		expect(statusOf(H, { ...base, peers: [without] })).toEqual({ state: "not-on-connected" });
	});

	it("points a device with no WebRTC at the desktop app, and otherwise just waits", () => {
		expect(statusOf(H, { ...base, linkOnly: true })).toEqual({ state: "desktop-only" });
		expect(statusOf(H, base)).toEqual({ state: "waiting" });
	});
});

describe("a session's status", () => {
	it("says a connected device lacks the file, then leaves the file out once it is here", async () => {
		const file = await sealedFile(1000, 3);
		const holder = memoryBlobStore().store;
		const fetcher = memoryBlobStore().store;
		const link = peerPipe();
		const a = await start("aaaa", link.a, holder, []);
		const b = await start("bbbb", link.b, fetcher, [file]);
		await vi.waitFor(async () =>
			expect(await b.status([file.hash])).toEqual({ [file.hash]: { state: "not-on-connected" } }),
		);
		await holder.put(file.hash, file.body);
		a.poke();
		await vi.waitFor(async () => expect(await b.status([file.hash])).toEqual({}), {
			timeout: 10_000,
		});
		a.stop();
		b.stop();
	});

	it("with no WebRTC and nothing connected, points at the desktop app", async () => {
		const file = await sealedFile(1000, 3);
		const idle: PeerSource = async () => ({ stop() {} });
		const alone = await testBlobSession("bbbb", idle, memoryBlobStore().store, [file]);
		expect(await alone.status([file.hash])).toEqual({ [file.hash]: { state: "desktop-only" } });
		alone.stop();
	});
});

describe("a file session leaving a device alone", () => {
	const R1 = rosterOf(["aaaa", "bbbb"]);
	const R2 = rosterOf(["aaaa", "bbbb", "cccc"]);
	const TICK = 10_000;
	/** As the session reads it: decoded, which fixes key order. */
	const fp = (r: RosterPayload) => rosterFingerprint(decodeRoster(encodeRoster(r)));
	const started: { stop(): void }[] = [];

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "Date"] });
	});
	afterEach(() => {
		for (const s of started.splice(0)) s.stop();
		vi.useRealTimers();
	});

	/** Its relay path only, over a relay whose mesh is or isn't turning a device away. */
	async function turning(away: boolean) {
		const t = turningAwayRelay(away, R1);
		const unused = sourceFor(peerPipe().a).source;
		started.push(
			await testBlobSession("aaaa", unused, memoryBlobStore().store, [], {
				relay: true,
				localSources: [],
				wasm: relayWasm(identityWasm()),
				join: t.relay.join,
				fetchLocalRoster: t.fetchLocalRoster,
			}),
		);
		return t;
	}

	it("reads the roster for turned-away devices only while there are some", async () => {
		const t = await turning(false);
		const before = t.reads();
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(t.reads()).toBe(before);
		expect(t.letBacks).toEqual([]);
	});

	it("lets a turned-away device back within a tick of a roster change", async () => {
		const t = await turning(true);
		const before = t.reads();
		await vi.advanceTimersByTimeAsync(TICK);
		expect(t.letBacks).toEqual([fp(R1)]);
		t.switchTo(R2);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(t.letBacks).toEqual([fp(R1), fp(R2)]);
		expect(t.reads() - before).toBe(2);
	});

	it("lets nobody back when the roster can't be read", async () => {
		const t = await turning(true);
		t.switchTo(null);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(t.letBacks).toEqual([]);
	});
});

describe("the key file sync hands auth", () => {
	it("is derived from the group key, the same on both ends", async () => {
		const groupKey = crypto.getRandomValues(new Uint8Array(32));
		const groupKeyB64 = bytesToBase64(groupKey);
		const link = peerPipe();
		const wasmA = identityWasm();
		const wasmB = identityWasm();
		const opened = vi.spyOn(wasmA, "handshake_start_initiator");
		const answered = vi.spyOn(wasmB, "handshake_start_responder");
		const current = (peer: PeerSession): PeerSession => ({ ...peer, peerKk: () => 2 });
		const a = await start("aaaa", current(link.a), memoryBlobStore().store, [], {
			groupKeyB64,
			wasm: wasmA,
		});
		const b = await start("bbbb", current(link.b), memoryBlobStore().store, [], {
			groupKeyB64,
			wasm: wasmB,
		});
		try {
			await vi.waitFor(() => expect(answered).toHaveBeenCalled());
			const psk = bytesToBase64(await deriveKkPsk(groupKey));
			expect(opened.mock.calls).toEqual([["priv-aaaa", "bbbb", psk]]);
			expect(answered.mock.calls).toEqual([["priv-bbbb", "aaaa", psk]]);
		} finally {
			a.stop();
			b.stop();
		}
	});
});
