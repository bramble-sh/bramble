import { afterEach, describe, expect, it, vi } from "vitest";
import {
	callArgs,
	type FakeCourierWasm,
	fakeCourierWasm,
	fakeRoom,
	sharedPake,
} from "../../test/short-code-fakes";
import { encodePairingCode } from "../enrollment";
import { type ShortCode, shortCodeNoisePsk, shortCodeSalt } from "../short-code";
import { runInitiator, runResponder } from "./handshake";
import type { PeerSession } from "./mesh";
import { recvSecure, sendSecure } from "./secure-channel";
import {
	CLAIM_TIMEOUT_MS,
	claimShortCode,
	EXCHANGE_TIMEOUT_MS,
	MAX_SERVED_PEERS,
	serveShortCode,
} from "./short-code-courier";

const ROOM = "4821";
const SECRET = "73914562830";
const WRONG = "11111111111";
const MISMATCH = "That code didn't work. Check it and try again.";
const UNREACHABLE =
	"Couldn't reach your other device. Check the code, including anything after @, and that Add a device is still open there.";

const code = (secret = SECRET): ShortCode => ({ room: ROOM, secret, relayUrl: null });
const fullCode = (psk = "cHNr") =>
	encodePairingCode({
		v: 1,
		groupKey: "Z2s=",
		inviterPub: "aXA=",
		psk,
		relay: "wss://r",
		exp: Date.now() + 180_000,
	});

function setup() {
	const pake = sharedPake();
	const room = fakeRoom();
	const serve = async (opts: { secret?: string; pairingCode?: string } = {}) => {
		const wasm = fakeCourierWasm(pake);
		const pairingCode = opts.pairingCode ?? fullCode();
		const ev = { wrong: [] as number[], withdrawn: 0, claimed: 0 };
		const stop = await serveShortCode({
			code: code(opts.secret),
			pairingCode,
			wasm,
			report: () => {},
			onWrongTry: (left) => ev.wrong.push(left),
			onWithdrawn: () => ev.withdrawn++,
			onClaimed: () => ev.claimed++,
			peerSource: room.source,
		});
		return { wasm, pairingCode, ev, stop };
	};
	const claim = (secret = SECRET) => {
		const wasm = fakeCourierWasm(pake);
		const result = claimShortCode({
			code: code(secret),
			wasm,
			report: () => {},
			peerSource: room.source,
		});
		return { wasm, result };
	};
	const fakeWasm = () => fakeCourierWasm(pake);
	return { room, serve, claim, fakeWasm };
}

/** A hand-driven joiner: the Noise handshake as the initiator, then whatever the test says. */
async function noiseAsJoiner(peer: PeerSession, wasm: FakeCourierWasm) {
	const keys = wasm.handshake_generate_keypair();
	const psk = await shortCodeNoisePsk(ROOM);
	const { sessionId } = await runInitiator(wasm, peer.channel, () =>
		wasm.handshake_enroll_initiator(keys.privateKey, psk),
	);
	return { sid: sessionId, pub: keys.publicKey };
}

/** The joiner's opening frame. Without its key, it is what a build from before the seal sent. */
async function sendPake(
	peer: PeerSession,
	wasm: FakeCourierWasm,
	sid: number,
	pub: string,
	withKey = true,
) {
	const kem = withKey ? wasm.short_code_kem_keypair(sid) : undefined;
	const message = wasm.pairing_pake_start(sid, SECRET, await shortCodeSalt(ROOM), pub, true);
	await sendSecure(
		peer.channel,
		wasm,
		sid,
		JSON.stringify({ kind: "bramble/short-code/pake", message, kem }),
	);
}

afterEach(() => {
	vi.useRealTimers();
});

describe("short-code courier", () => {
	it("hands the full code to a joiner with the right code", async () => {
		const { serve, claim } = setup();
		const inviter = await serve();
		await expect(claim().result).resolves.toBe(inviter.pairingCode);
		await vi.waitFor(() => expect(inviter.ev.claimed).toBe(1));
		expect(inviter.ev.wrong).toEqual([]);
	});

	it("counts a wrong code, and the code still works", async () => {
		const { serve, claim } = setup();
		const inviter = await serve();
		await expect(claim(WRONG).result).rejects.toThrow(MISMATCH);
		await vi.waitFor(() => expect(inviter.ev.wrong).toEqual([4]));
		await expect(claim().result).resolves.toBe(inviter.pairingCode);
	});

	it("counts a peer that leaves after the answer as a wrong try", async () => {
		vi.useFakeTimers();
		const { room, serve, fakeWasm } = setup();
		const inviter = await serve();
		const peer = await room.raw().next();
		const wasm = fakeWasm();
		const { sid, pub } = await noiseAsJoiner(peer, wasm);
		await sendPake(peer, wasm, sid, pub);
		const answer = JSON.parse((await recvSecure(() => peer.channel.recv(), wasm, sid))!);
		expect(answer.kind).toBe("bramble/short-code/answer");
		await vi.advanceTimersByTimeAsync(EXCHANGE_TIMEOUT_MS);
		expect(inviter.ev.wrong).toEqual([4]);
	});

	it("withdraws the short code after five wrong tries", async () => {
		const { serve, claim } = setup();
		const inviter = await serve();
		for (let i = 0; i < 5; i++) await expect(claim(WRONG).result).rejects.toThrow(MISMATCH);
		await vi.waitFor(() => expect(inviter.ev.wrong).toEqual([4, 3, 2, 1, 0]));
		expect(inviter.ev.withdrawn).toBe(1);
		vi.useFakeTimers();
		const late = expect(claim().result).rejects.toThrow(UNREACHABLE);
		await vi.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
		await late;
	});

	it("gives no slot and counts no try to a peer that never speaks", async () => {
		const { room, serve, claim } = setup();
		const inviter = await serve();
		room.raw();
		await expect(claim().result).resolves.toBe(inviter.pairingCode);
		expect(inviter.ev.wrong).toEqual([]);
	});

	it("runs one exchange at a time", async () => {
		vi.useFakeTimers();
		const { room, serve, fakeWasm } = setup();
		const inviter = await serve();
		const first = await room.raw().next();
		const w1 = fakeWasm();
		const one = await noiseAsJoiner(first, w1);
		await sendPake(first, w1, one.sid, one.pub);
		await recvSecure(() => first.channel.recv(), w1, one.sid);
		const second = await room.raw().next();
		const w2 = fakeWasm();
		const two = await noiseAsJoiner(second, w2);
		await sendPake(second, w2, two.sid, two.pub);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(inviter.wasm.pairing_pake_start).toHaveBeenCalledTimes(1);
		expect(inviter.ev.wrong).toEqual([]);
	});

	it("lets a joiner that arrives mid-exchange wait its turn instead of failing", async () => {
		vi.useFakeTimers();
		const { room, serve, claim, fakeWasm } = setup();
		const inviter = await serve();
		const first = await room.raw().next();
		const w1 = fakeWasm();
		const one = await noiseAsJoiner(first, w1);
		await sendPake(first, w1, one.sid, one.pub);
		await recvSecure(() => first.channel.recv(), w1, one.sid);
		const joiner = claim();
		const late = joiner.result.then(
			(c) => c,
			(e: Error) => e.message,
		);
		await vi.waitFor(() => expect(joiner.wasm.pairing_pake_start).toHaveBeenCalled());
		await vi.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
		expect(await late).toBe(inviter.pairingCode);
		expect(inviter.ev.wrong).toEqual([4]);
	});

	it("counts a peer whose CPace message is bad, since it cost an Argon2", async () => {
		const { room, serve, fakeWasm } = setup();
		const inviter = await serve();
		inviter.wasm.pairing_pake_finish.mockImplementationOnce(() => {
			throw new Error("pake: invalid peer message");
		});
		const peer = await room.raw().next();
		const wasm = fakeWasm();
		const { sid, pub } = await noiseAsJoiner(peer, wasm);
		await sendPake(peer, wasm, sid, pub);
		await vi.waitFor(() => expect(inviter.ev.wrong).toEqual([4]));
	});

	it("serves at most four peers at once", async () => {
		const { room, serve } = setup();
		const inviter = await serve();
		for (let i = 0; i < 5; i++) room.raw();
		await vi.waitFor(() =>
			expect(inviter.wasm.handshake_enroll_responder).toHaveBeenCalledTimes(MAX_SERVED_PEERS),
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(inviter.wasm.handshake_enroll_responder).toHaveBeenCalledTimes(MAX_SERVED_PEERS);
	});

	it("answers no one queued behind the fifth wrong try", async () => {
		vi.useFakeTimers();
		const { room, serve, claim, fakeWasm } = setup();
		const inviter = await serve();
		for (let i = 0; i < 4; i++) await expect(claim(WRONG).result).rejects.toThrow(MISMATCH);
		// A native close is a bridge call: slow enough for a waiting peer to get ahead of a late count.
		inviter.wasm.handshake_close.mockImplementation(
			() => new Promise<void>((r) => setTimeout(r, 1_000)) as unknown as undefined,
		);
		const fifth = await room.raw().next();
		const w = fakeWasm();
		const f = await noiseAsJoiner(fifth, w);
		await sendPake(fifth, w, f.sid, f.pub);
		await recvSecure(() => fifth.channel.recv(), w, f.sid);
		const joiner = claim();
		const late = joiner.result.then(
			(c) => c,
			(e: Error) => e.message,
		);
		await vi.waitFor(() => expect(joiner.wasm.pairing_pake_start).toHaveBeenCalled());
		await sendSecure(
			fifth.channel,
			w,
			f.sid,
			JSON.stringify({ kind: "bramble/short-code/mismatch" }),
		);
		await vi.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
		expect(await late).toBe(UNREACHABLE);
		expect(inviter.ev.wrong).toEqual([4, 3, 2, 1, 0]);
		expect(inviter.wasm.pairing_pake_start).toHaveBeenCalledTimes(5);
	});

	it("doesn't count a stall before the answer", async () => {
		vi.useFakeTimers();
		const { room, serve, claim, fakeWasm } = setup();
		const inviter = await serve();
		const peer = await room.raw().next();
		await noiseAsJoiner(peer, fakeWasm());
		await vi.advanceTimersByTimeAsync(EXCHANGE_TIMEOUT_MS);
		expect(inviter.ev.wrong).toEqual([]);
		await expect(claim().result).resolves.toBe(inviter.pairingCode);
	});

	it("takes the inviter whose tag checks out when two share a room", async () => {
		vi.useFakeTimers();
		const { serve, claim } = setup();
		const ours = await serve();
		const theirs = await serve({ secret: "22222222222", pairingCode: fullCode("b3RoZXI=") });
		await expect(claim().result).resolves.toBe(ours.pairingCode);
		await vi.advanceTimersByTimeAsync(EXCHANGE_TIMEOUT_MS);
		expect(ours.ev.wrong).toEqual([]);
		expect(theirs.ev.wrong.length).toBeLessThanOrEqual(1);
		await expect(claim("22222222222").result).resolves.toBe(theirs.pairingCode);
	});

	it("gives the secret to pairing_pake_start and nothing else", async () => {
		const { room, serve, claim } = setup();
		const inviter = await serve();
		await claim(WRONG).result.catch(() => {});
		const right = claim();
		await right.result;
		for (const wasm of [inviter.wasm, right.wasm]) {
			expect(wasm.pairing_pake_start.mock.calls.map((c) => c[1])).toContain(SECRET);
			expect(callArgs(wasm, ["pairing_pake_start"]).join("\n")).not.toContain(SECRET);
		}
		expect(room.sent.join("\n")).not.toContain(SECRET);
	});

	it("runs on throwaway keys with the room's public PSK and salt", async () => {
		const { serve, claim } = setup();
		const inviter = await serve();
		const joiner = claim();
		await joiner.result;
		const psk = await shortCodeNoisePsk(ROOM);
		const salt = await shortCodeSalt(ROOM);
		const inviterKeys = inviter.wasm.handshake_generate_keypair.mock.results[0]!.value;
		expect(inviter.wasm.handshake_enroll_responder).toHaveBeenCalledWith(
			inviterKeys.privateKey,
			psk,
		);
		expect(inviter.wasm.pairing_pake_start).toHaveBeenCalledWith(
			expect.any(Number),
			SECRET,
			salt,
			inviterKeys.publicKey,
			false,
		);
		const joinerKeys = joiner.wasm.handshake_generate_keypair.mock.results[0]!.value;
		expect(joiner.wasm.handshake_enroll_initiator).toHaveBeenCalledWith(joinerKeys.privateKey, psk);
		expect(joiner.wasm.pairing_pake_start).toHaveBeenCalledWith(
			expect.any(Number),
			SECRET,
			salt,
			joinerKeys.publicKey,
			true,
		);
	});

	it("refuses a code frame that isn't a pairing code", async () => {
		const { room, claim, fakeWasm } = setup();
		const fake = room.raw();
		const joiner = claim();
		const peer = await fake.next();
		const wasm = fakeWasm();
		const keys = wasm.handshake_generate_keypair();
		const psk = await shortCodeNoisePsk(ROOM);
		const { sessionId: sid } = await runResponder(wasm, peer.channel, () =>
			wasm.handshake_enroll_responder(keys.privateKey, psk),
		);
		const recv = () => recvSecure(() => peer.channel.recv(), wasm, sid);
		const hello = JSON.parse((await recv())!);
		const message = wasm.pairing_pake_start(
			sid,
			SECRET,
			await shortCodeSalt(ROOM),
			keys.publicKey,
			false,
		);
		const confirm = wasm.pairing_pake_finish(sid, hello.message);
		await sendSecure(
			peer.channel,
			wasm,
			sid,
			JSON.stringify({ kind: "bramble/short-code/answer", message, confirm }),
		);
		await recv();
		const sealed = wasm.short_code_kem_seal(sid, hello.kem, "nope");
		await sendSecure(
			peer.channel,
			wasm,
			sid,
			JSON.stringify({ kind: "bramble/short-code/code", ...sealed }),
		);
		await expect(joiner.result).rejects.toThrow(MISMATCH);
	});

	it("the full code never crosses in the clear", async () => {
		const { room, serve, claim } = setup();
		const inviter = await serve();
		await expect(claim().result).resolves.toBe(inviter.pairingCode);
		const handed = inviter.wasm.handshake_encrypt.mock.calls.map((c) => c[1]);
		expect(handed.length).toBeGreaterThan(0);
		expect(handed.join("\n")).not.toContain(inviter.pairingCode);
		expect(room.sent.join("\n")).not.toContain(inviter.pairingCode);
	});

	it("a pake frame without a key is ignored and not counted", async () => {
		const { room, serve, fakeWasm } = setup();
		const inviter = await serve();
		const peer = await room.raw().next();
		const wasm = fakeWasm();
		const { sid, pub } = await noiseAsJoiner(peer, wasm);
		await sendPake(peer, wasm, sid, pub, false);
		await vi.waitFor(() => expect(inviter.wasm.handshake_close).toHaveBeenCalled());
		expect(inviter.wasm.pairing_pake_start).not.toHaveBeenCalled();
		expect(inviter.ev.wrong).toEqual([]);
	});

	it("a key the seal refuses is ignored and not counted", async () => {
		const { room, serve, fakeWasm } = setup();
		const inviter = await serve();
		inviter.wasm.short_code_kem_seal.mockImplementationOnce(() => {
			throw new Error("short code: bad key");
		});
		const peer = await room.raw().next();
		const wasm = fakeWasm();
		const { sid, pub } = await noiseAsJoiner(peer, wasm);
		await sendPake(peer, wasm, sid, pub);
		await vi.waitFor(() => expect(inviter.wasm.handshake_close).toHaveBeenCalled());
		expect(inviter.wasm.pairing_pake_start).not.toHaveBeenCalled();
		expect(inviter.ev.wrong).toEqual([]);
	});

	it("a code frame that doesn't open reads as a wrong code", async () => {
		const { serve, claim } = setup();
		await serve();
		const joiner = claim();
		joiner.wasm.short_code_kem_open.mockImplementationOnce(() => {
			throw new Error("short code: seal does not open");
		});
		await expect(joiner.result).rejects.toThrow(MISMATCH);
	});

	it("a joiner whose own keypair fails reads as unreachable", async () => {
		vi.useFakeTimers();
		const { serve, claim } = setup();
		const inviter = await serve();
		const joiner = claim();
		joiner.wasm.short_code_kem_keypair.mockImplementation(() => {
			throw new Error("rng: unavailable");
		});
		const result = expect(joiner.result).rejects.toThrow(UNREACHABLE);
		await vi.waitFor(() => expect(joiner.wasm.short_code_kem_keypair).toHaveBeenCalled());
		await vi.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
		await result;
		expect(inviter.ev.wrong).toEqual([]);
	});

	it("says it couldn't reach the other device when nobody answers", async () => {
		vi.useFakeTimers();
		const { claim } = setup();
		const result = expect(claim().result).rejects.toThrow(UNREACHABLE);
		await vi.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
		await result;
	});
});
