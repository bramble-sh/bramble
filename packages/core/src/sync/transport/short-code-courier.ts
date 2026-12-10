// Carries the full pairing code to a device that typed the short one. Both sides meet in a
// relay-only room picked by the room number, run Noise on throwaway keys, then CPace on the
// secret; the full code leaves only after the joiner's tag verifies. Enrollment proper runs
// afterwards, unchanged. See docs/short-pairing-code.md.

import { withTimeout } from "../../util/with-timeout";
import { z } from "../../zod";
import { decodePairingCode } from "../enrollment";
import {
	SHORT_CODE_MISMATCH,
	SHORT_CODE_ROOM_LABEL,
	SHORT_CODE_UNREACHABLE,
	type ShortCode,
	shortCodeNoisePsk,
	shortCodeRelay,
	shortCodeRoomKey,
	shortCodeSalt,
} from "../short-code";
import type { PakeWasm } from "./enroll-pake";
import { type Awaitable, type PumpWasm, runInitiator, runResponder } from "./handshake";
import type { PeerSession } from "./mesh";
import type { NostrWasm } from "./nostr-signer";
import {
	type MeshSessionOptions,
	type PeerSource,
	type Stoppable,
	startMeshSession,
} from "./peer-session";
import { recvSecure, type SecureWasm, sendSecure } from "./secure-channel";

/** The ML-KEM seal for the full code, in the crypto host. The decapsulation key stays there. */
export interface ShortCodeKemWasm {
	short_code_kem_keypair(sessionId: number): Awaitable<string>;
	short_code_kem_seal(
		sessionId: number,
		ekB64: string,
		plaintext: string,
	): Awaitable<{ kem: string; sealed: string }>;
	short_code_kem_open(sessionId: number, kemB64: string, sealedB64: string): Awaitable<string>;
}

export interface CourierWasm extends PumpWasm, PakeWasm, NostrWasm, SecureWasm, ShortCodeKemWasm {
	handshake_generate_keypair(): Awaitable<{ privateKey: string; publicKey: string }>;
	handshake_enroll_initiator(
		privB64: string,
		pskB64: string,
	): Awaitable<{ sessionId: number; message: string }>;
	handshake_enroll_responder(privB64: string, pskB64: string): Awaitable<number>;
	handshake_close(sessionId: number): Awaitable<void>;
}

export const MAX_WRONG_TRIES = 5;
/** One exchange, Argon2 on both sides included. */
export const EXCHANGE_TIMEOUT_MS = 30_000;
/** Longer than one exchange, so a joiner queued behind another doesn't give up first. */
export const CLAIM_TIMEOUT_MS = 60_000;
export const MAX_CLAIM_PEERS = 4;
/** Peers the inviter takes on at once, waiting ones included, so a crowd can't fill the host's
 * handshake table. */
export const MAX_SERVED_PEERS = 4;
const RECEIPT_TIMEOUT_MS = 5_000;

const RECEIVED = "bramble/short-code/received";
/** ML-KEM-768's encapsulation key and ciphertext, in base64. */
const EK_B64_LENGTH = 1580;
const KEM_B64_LENGTH = 1452;

const FrameSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("bramble/short-code/pake"),
		message: z.string().min(1),
		kem: z.string().length(EK_B64_LENGTH),
	}),
	z.object({
		kind: z.literal("bramble/short-code/answer"),
		message: z.string().min(1),
		confirm: z.string().min(1),
	}),
	z.object({ kind: z.literal("bramble/short-code/confirm"), confirm: z.string().min(1) }),
	z.object({ kind: z.literal("bramble/short-code/mismatch") }),
	z.object({
		kind: z.literal("bramble/short-code/code"),
		kem: z.string().length(KEM_B64_LENGTH),
		sealed: z.string().min(1),
	}),
]);
type Frame = z.infer<typeof FrameSchema>;

function parseFrame(raw: string | null): Frame | null {
	if (raw === null) return null;
	try {
		const parsed = FrameSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export class ShortCodeClaimError extends Error {
	constructor(readonly reason: "unreachable" | "mismatch") {
		super(reason === "mismatch" ? SHORT_CODE_MISMATCH : SHORT_CODE_UNREACHABLE);
		this.name = "ShortCodeClaimError";
	}
}

interface RoomOptions {
	report: (status: string) => void;
	join?: MeshSessionOptions["join"];
	peerSource?: PeerSource;
}

async function joinRoom(
	code: ShortCode,
	wasm: CourierWasm,
	opts: RoomOptions,
	onPeer: (peer: PeerSession) => Promise<void>,
): Promise<Stoppable> {
	return startMeshSession({
		relayUrl: shortCodeRelay(code),
		groupKeyB64: await shortCodeRoomKey(code.room),
		roomLabel: SHORT_CODE_ROOM_LABEL,
		relayOnly: true,
		wasm,
		report: opts.report,
		onPeer,
		join: opts.join,
		peerSource: opts.peerSource,
	});
}

/** A session that may be asked to stop before it exists: peers can arrive while it starts. */
function lateStop() {
	let session: Stoppable | null = null;
	let wanted = false;
	return {
		set(s: Stoppable) {
			session = s;
			if (wanted) s.stop();
		},
		stop() {
			wanted = true;
			session?.stop();
		},
	};
}

export interface ServeShortCodeOptions extends RoomOptions {
	code: ShortCode;
	pairingCode: string;
	wasm: CourierWasm;
	onWrongTry: (triesLeft: number) => void;
	onWithdrawn: () => void;
	onClaimed: () => void;
}

/** Inviter: answer joiners in the room until one proves the code, or the tries run out. */
export async function serveShortCode(opts: ServeShortCodeOptions): Promise<Stoppable> {
	const { wasm, code } = opts;
	const [psk, salt] = await Promise.all([shortCodeNoisePsk(code.room), shortCodeSalt(code.room)]);
	const room = lateStop();
	let wrong = 0;
	let serving = 0;
	/** Settles when the exchange ahead has finished: one runs at a time, the rest wait their turn. */
	let slot: Promise<void> = Promise.resolve();
	let finished = false;
	let stopped = false;

	const countWrongTry = () => {
		if (finished) return;
		wrong++;
		opts.onWrongTry(MAX_WRONG_TRIES - wrong);
		if (wrong >= MAX_WRONG_TRIES) {
			finished = true;
			room.stop();
			opts.onWithdrawn();
		}
	};

	const exchange = async (
		peer: PeerSession,
		sid: number,
		ownPub: string,
		outcome: { spent: boolean; verified: boolean },
	) => {
		const recv = () => recvSecure(() => peer.channel.recv(), wasm, sid);
		const send = (frame: Frame | string) =>
			sendSecure(
				peer.channel,
				wasm,
				sid,
				typeof frame === "string" ? frame : JSON.stringify(frame),
			);
		const hello = parseFrame(await recv());
		if (hello?.kind !== "bramble/short-code/pake") return;
		// Sealed now, sent only to a joiner that proves the code. A key the seal refuses costs nothing.
		const sealed = await wasm.short_code_kem_seal(sid, hello.kem, opts.pairingCode);
		if (finished) return;
		// From here the peer costs an Argon2 and, once answered, can test a guess against our tag,
		// so this counts unless it verifies.
		outcome.spent = true;
		const message = await wasm.pairing_pake_start(sid, code.secret, salt, ownPub, false);
		const confirm = await wasm.pairing_pake_finish(sid, hello.message);
		if (finished) return;
		await send({ kind: "bramble/short-code/answer", message, confirm });
		const reply = parseFrame(await recv());
		if (reply?.kind !== "bramble/short-code/confirm") return;
		if (!(await wasm.pairing_pake_verify(sid, reply.confirm)) || finished) return;
		outcome.verified = true;
		finished = true;
		await send({ kind: "bramble/short-code/code", kem: sealed.kem, sealed: sealed.sealed });
		await withTimeout(recv(), RECEIPT_TIMEOUT_MS, "receipt").catch(() => {});
		opts.onClaimed();
		room.stop();
	};

	const onPeer = async (peer: PeerSession) => {
		if (finished || serving >= MAX_SERVED_PEERS) return peer.close();
		serving++;
		let opened: number | null = null;
		let done = () => {};
		// Read on timeout too: a peer that took the answer and went quiet counts.
		const outcome = { spent: false, verified: false };
		try {
			const keys = await wasm.handshake_generate_keypair();
			const { sessionId } = await withTimeout(
				runResponder(wasm, peer.channel, async () => {
					opened = await wasm.handshake_enroll_responder(keys.privateKey, psk);
					return opened;
				}),
				EXCHANGE_TIMEOUT_MS,
				"short-code handshake",
			);
			if (finished) return;
			const ahead = slot;
			slot = Promise.all([ahead, new Promise<void>((r) => (done = () => r()))]).then(() => {});
			await withTimeout(ahead, EXCHANGE_TIMEOUT_MS, "short-code queue");
			if (finished) return;
			await withTimeout(
				exchange(peer, sessionId, keys.publicKey, outcome),
				EXCHANGE_TIMEOUT_MS,
				"short-code exchange",
			);
		} catch (e) {
			opts.report(`short code: ${(e as Error).message}`);
		} finally {
			// Counted before the next exchange can start, so a sixth can't slip in after the fifth.
			if (outcome.spent && !outcome.verified) countWrongTry();
			done();
			serving--;
			if (opened !== null) await Promise.resolve(wasm.handshake_close(opened)).catch(() => {});
			peer.close();
		}
	};

	room.set(await joinRoom(code, wasm, opts, onPeer));
	return {
		stop() {
			if (stopped) return;
			stopped = true;
			finished = true;
			room.stop();
		},
	};
}

export interface ClaimShortCodeOptions extends RoomOptions {
	code: ShortCode;
	wasm: CourierWasm;
}

/** Joiner: fetch the full pairing code from whichever device in the room proves the short one. */
export function claimShortCode(opts: ClaimShortCodeOptions): Promise<string> {
	const { wasm, code } = opts;
	return new Promise((resolve, reject) => {
		const room = lateStop();
		let tried = 0;
		let inProgress = 0;
		let failed = 0;
		let settled = false;
		const settle = (result: { code: string } | { error: ShortCodeClaimError }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			room.stop();
			if ("code" in result) resolve(result.code);
			else reject(result.error);
		};
		const timer = setTimeout(
			() => settle({ error: new ShortCodeClaimError(failed > 0 ? "mismatch" : "unreachable") }),
			CLAIM_TIMEOUT_MS,
		);

		const tryPeer = async (peer: PeerSession): Promise<string | "failed" | null> => {
			let opened: number | null = null;
			try {
				const [keys, psk, salt] = await Promise.all([
					wasm.handshake_generate_keypair(),
					shortCodeNoisePsk(code.room),
					shortCodeSalt(code.room),
				]);
				const { sessionId: id } = await withTimeout(
					runInitiator(wasm, peer.channel, async () => {
						const started = await wasm.handshake_enroll_initiator(keys.privateKey, psk);
						opened = started.sessionId;
						return started;
					}),
					EXCHANGE_TIMEOUT_MS,
					"short-code handshake",
				);
				const recv = (ms = EXCHANGE_TIMEOUT_MS) =>
					withTimeout(
						recvSecure(() => peer.channel.recv(), wasm, id),
						ms,
						"short-code exchange",
					);
				const send = (frame: Frame | string) =>
					sendSecure(
						peer.channel,
						wasm,
						id,
						typeof frame === "string" ? frame : JSON.stringify(frame),
					);
				const kem = await wasm.short_code_kem_keypair(id);
				const message = await wasm.pairing_pake_start(id, code.secret, salt, keys.publicKey, true);
				await send({ kind: "bramble/short-code/pake", message, kem });
				// The inviter may be serving another device first, so this waits as long as the claim.
				const answer = parseFrame(await recv(CLAIM_TIMEOUT_MS));
				if (answer?.kind !== "bramble/short-code/answer") return null;
				const confirm = await wasm.pairing_pake_finish(id, answer.message);
				if (!(await wasm.pairing_pake_verify(id, answer.confirm))) {
					await send({ kind: "bramble/short-code/mismatch" });
					return "failed";
				}
				await send({ kind: "bramble/short-code/confirm", confirm });
				const delivered = parseFrame(await recv());
				if (delivered?.kind !== "bramble/short-code/code") return "failed";
				let pairingCode: string;
				try {
					pairingCode = await wasm.short_code_kem_open(id, delivered.kem, delivered.sealed);
					decodePairingCode(pairingCode);
				} catch {
					return "failed";
				}
				await send(RECEIVED);
				return pairingCode;
			} catch (e) {
				opts.report(`short code: ${(e as Error).message}`);
				return null;
			} finally {
				if (opened !== null) await Promise.resolve(wasm.handshake_close(opened)).catch(() => {});
				peer.close();
			}
		};

		const onPeer = async (peer: PeerSession) => {
			if (settled || tried >= MAX_CLAIM_PEERS) return peer.close();
			tried++;
			inProgress++;
			const result = await tryPeer(peer);
			inProgress--;
			if (result === "failed") failed++;
			else if (result !== null) return settle({ code: result });
			if (failed > 0 && inProgress === 0) settle({ error: new ShortCodeClaimError("mismatch") });
		};

		joinRoom(code, wasm, opts, onPeer).then(
			(s) => room.set(s),
			(e) => {
				opts.report(`short code: ${(e as Error).message}`);
				settle({ error: new ShortCodeClaimError("unreachable") });
			},
		);
	});
}
