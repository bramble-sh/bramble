import { existsSync, readFileSync } from "node:fs";
import { deriveKkPsk } from "@core/sync/nostr";
import type { PeerSession } from "@core/sync/transport/mesh";
import { authenticateMember, type RosterHandshakeWasm } from "@core/sync/transport/peer-auth";
import { peerPipe, rosterOf } from "@core/test/transport-fakes";
import { bytesToBase64 } from "@core/util/bytes";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// The sync handshake with the real Noise core: KKpsk2 when both ends pass the group's key, plain KK
// when neither does, and nothing when only one does (peer-auth.test.ts covers the choice with a
// stand-in).

const WASM_DIR = `${process.cwd()}/../extension/public/wasm`;

type Keys = { privateKey: string; publicKey: string };
type Wasm = RosterHandshakeWasm & { handshake_generate_keypair(): Keys };

let wasm: Wasm;

beforeAll(async () => {
	if (!existsSync(`${WASM_DIR}/vault_crypto.js`))
		throw new Error(`no WASM at ${WASM_DIR} (gitignored artifact): run \`pnpm run wasm:build\``);
	const mod = await import(`${WASM_DIR}/vault_crypto.js`);
	await mod.default({ module_or_path: readFileSync(`${WASM_DIR}/vault_crypto_bg.wasm`) });
	wasm = mod as unknown as Wasm;
}, 30_000);

afterEach(() => vi.useRealTimers());

/** Two devices of one group authenticating each other over a pipe, A reading B's mesh flag as
 * `kkA` and B reading A's as `kkB`. Each start call, by whether it carried the key. */
async function pair(kkA: number, kkB: number) {
	const keysA = wasm.handshake_generate_keypair();
	const keysB = wasm.handshake_generate_keypair();
	const roster = rosterOf([keysA.publicKey, keysB.publicKey]);
	const kkPskB64 = bytesToBase64(await deriveKkPsk(crypto.getRandomValues(new Uint8Array(32))));
	const starts: string[] = [];
	const reports: string[] = [];
	const host: RosterHandshakeWasm = {
		...wasm,
		handshake_start_initiator: (priv, pub, psk) => {
			starts.push(psk === undefined ? "plain" : "psk");
			return wasm.handshake_start_initiator(priv, pub, psk);
		},
		handshake_start_responder: (priv, pub, psk) => {
			starts.push(psk === undefined ? "plain" : "psk");
			return wasm.handshake_start_responder(priv, pub, psk);
		},
	};
	const { a, b } = peerPipe();
	const side = (keys: Keys, peer: PeerSession, kk: number) =>
		authenticateMember(
			{
				devicePrivB64: keys.privateKey,
				devicePubB64: keys.publicKey,
				kkPskB64,
				roster,
				wasm: host,
				report: (r) => reports.push(r),
			},
			{ ...peer, peerKk: () => kk },
		);
	const done = Promise.all([side(keysA, a, kkA), side(keysB, b, kkB)]);
	return { done, starts, reports };
}

/** A frame each way over two completed sessions. */
async function exchange(a: { sessionId: number } | null, b: { sessionId: number } | null) {
	if (!a || !b) throw new Error("expected both ends to complete");
	const carry = async (from: number, to: number, text: string) =>
		wasm.handshake_decrypt(to, await wasm.handshake_encrypt(from, text));
	return [
		await carry(a.sessionId, b.sessionId, "there"),
		await carry(b.sessionId, a.sessionId, "back"),
	];
}

describe("the sync handshake, real core", () => {
	it("completes KKpsk2 when both pass the key, and carries a frame each way", async () => {
		const { done, starts } = await pair(2, 2);
		const [a, b] = await done;
		expect(starts).toEqual(["psk", "psk"]);
		expect(await exchange(a, b)).toEqual(["there", "back"]);
	});

	it("completes plain KK when neither passes it", async () => {
		const { done, starts } = await pair(1, 1);
		const [a, b] = await done;
		expect(starts).toEqual(["plain", "plain"]);
		expect(await exchange(a, b)).toEqual(["there", "back"]);
	});

	it("fails when only one passes it, with no second try in plain KK", async () => {
		vi.useFakeTimers();
		const { done, starts, reports } = await pair(2, 1);
		// The responder can't open the first message; the initiator waits out its timeout.
		await vi.advanceTimersByTimeAsync(16_000);
		expect(await done).toEqual([null, null]);
		expect(starts.sort()).toEqual(["plain", "psk"]);
		expect(reports.filter((r) => r.startsWith("handshake failed"))).toHaveLength(2);
	});
});
