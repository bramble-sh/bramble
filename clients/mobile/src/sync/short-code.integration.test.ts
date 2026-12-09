import { existsSync, readFileSync } from "node:fs";
import { encodePairingCode } from "@core/sync/enrollment";
import type { ShortCode } from "@core/sync/short-code";
import {
	type CourierWasm,
	claimShortCode,
	serveShortCode,
} from "@core/sync/transport/short-code-courier";
import { fakeRoom } from "@core/test/short-code-fakes";
import { beforeAll, describe, expect, it } from "vitest";

// The short-code courier with the real Noise and CPace core (short-code-courier.test.ts covers the
// rules with a stand-in).

const WASM_DIR = `${process.cwd()}/../extension/public/wasm`;
const SECRET = "73914562830";

let wasm: CourierWasm;

beforeAll(async () => {
	if (!existsSync(`${WASM_DIR}/vault_crypto.js`))
		throw new Error(`no WASM at ${WASM_DIR} (gitignored artifact): run \`pnpm run wasm:build\``);
	const mod = await import(`${WASM_DIR}/vault_crypto.js`);
	await mod.default({ module_or_path: readFileSync(`${WASM_DIR}/vault_crypto_bg.wasm`) });
	wasm = mod as unknown as CourierWasm;
}, 30_000);

const code = (secret = SECRET): ShortCode => ({ room: "4821", secret, relayUrl: null });
const pairingCode = encodePairingCode({
	v: 1,
	groupKey: "Z2s=",
	inviterPub: "aXA=",
	psk: "cHNr",
	relay: "wss://r",
	exp: Date.now() + 180_000,
});

async function serve(room: ReturnType<typeof fakeRoom>) {
	const wrong: number[] = [];
	await serveShortCode({
		code: code(),
		pairingCode,
		wasm,
		report: () => {},
		onWrongTry: (left) => wrong.push(left),
		onWithdrawn: () => {},
		onClaimed: () => {},
		peerSource: room.source,
	});
	return wrong;
}

const claim = (room: ReturnType<typeof fakeRoom>, secret = SECRET) =>
	claimShortCode({ code: code(secret), wasm, report: () => {}, peerSource: room.source });

describe("short-code courier, real core", () => {
	it("hands the full code to the device that typed the right one", async () => {
		const room = fakeRoom();
		await serve(room);
		await expect(claim(room)).resolves.toBe(pairingCode);
	}, 30_000);

	it("refuses a wrong code and counts the try", async () => {
		const room = fakeRoom();
		const wrong = await serve(room);
		await expect(claim(room, "11111111111")).rejects.toThrow("That code didn't work");
		await expect.poll(() => wrong, { timeout: 10_000 }).toEqual([4]);
	}, 30_000);

	it("sends no frame that carries the secret", async () => {
		const room = fakeRoom();
		await serve(room);
		await claim(room);
		expect(room.sent.length).toBeGreaterThan(0);
		expect(room.sent.join("\n")).not.toContain(SECRET);
	}, 30_000);
});
