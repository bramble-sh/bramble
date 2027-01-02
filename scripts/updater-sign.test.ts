// node --test scripts/updater-sign.test.ts
//
// Against signatures the Tauri CLI makes with the same key. Its Ed25519 is salted, so the two
// signatures inside a .sig differ every time; everything around them has to match.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { signUpdate, updateSignature } from "./updater-sign.ts";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "bramble-updater-sign-test-"));
const archive = join(dir, "Bramble_1.2.3_amd64.AppImage");
const BYTES = Buffer.from("the update's bytes");

const tauri = (args: string[], env: NodeJS.ProcessEnv = {}) =>
	execFileSync("pnpm", ["--filter", "@vault/platform-desktop", "exec", "tauri", ...args], {
		cwd: ROOT,
		stdio: ["ignore", "ignore", "inherit"],
		env: { ...process.env, ...env },
	});

/** A key made and used by the Tauri CLI: its text, and the .sig it writes over `archive`. */
function tauriKey(name: string, password: string): { key: string; sig: string; pub: string } {
	const path = join(dir, name);
	tauri(["signer", "generate", "-w", path, "-p", password, "--ci"]);
	const key = readFileSync(path, "utf8");
	tauri(["signer", "sign", "--app-version", "1.2.3", archive], {
		TAURI_SIGNING_PRIVATE_KEY: key,
		TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password,
	});
	const sig = readFileSync(`${archive}.sig`, "utf8");
	rmSync(`${archive}.sig`);
	return { key, sig, pub: `${path}.pub` };
}

const text = (sig: string) => Buffer.from(sig, "base64").toString("utf8");
const timestamp = (sig: string) => Number(/timestamp:(\d+)/.exec(text(sig))?.[1]);

/** A .sig without its two signatures: the comments, the algorithm and key id, and the lengths. */
function frame(sig: string) {
	const [untrusted, payload, trusted, global, ...rest] = text(sig).split("\n");
	const signature = Buffer.from(payload as string, "base64");
	return {
		untrusted,
		algorithmAndKey: signature.subarray(0, 10).toString("hex"),
		signature: signature.length,
		trusted,
		global: Buffer.from(global as string, "base64").length,
		rest,
		newlineAfter: sig.endsWith("\n"),
	};
}

/** What verify-updater-signature.mjs says of `sig`, against `pub`. */
function verified(sig: string, pub: string): string {
	const file = join(dir, "check.sig");
	writeFileSync(file, sig);
	const run = spawnSync(
		process.execPath,
		["scripts/verify-updater-signature.mjs", archive, file, "--pubkey", pub, "--version", "1.2.3"],
		{ cwd: ROOT, encoding: "utf8" },
	);
	return run.status === 0 ? "ok" : run.stdout + run.stderr;
}

describe("signing an update without the Tauri CLI", () => {
	let plain: ReturnType<typeof tauriKey>;
	let locked: ReturnType<typeof tauriKey>;
	before(() => {
		writeFileSync(archive, BYTES);
		plain = tauriKey("plain.key", "");
		locked = tauriKey("locked.key", "a made-up password");
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	const sign = (key: string, password: string, at: number, version = "1.2.3") =>
		updateSignature({
			bytes: BYTES,
			name: "Bramble_1.2.3_amd64.AppImage",
			version,
			key,
			password,
			seconds: at,
		});

	it("makes the .sig the Tauri CLI makes", () => {
		const ours = sign(plain.key, "", timestamp(plain.sig));
		assert.deepEqual(frame(ours), frame(plain.sig));
		assert.equal(verified(ours, plain.pub), "ok");
	});

	it("reads a key with a password", () => {
		const ours = sign(locked.key, "a made-up password", timestamp(locked.sig));
		assert.deepEqual(frame(ours), frame(locked.sig));
		assert.equal(verified(ours, locked.pub), "ok");
	});

	it("reads a key that lost its outer base64, and one with a newline after it", () => {
		const raw = Buffer.from(plain.key, "base64").toString("utf8");
		for (const key of [raw, `${plain.key}\n`])
			assert.equal(verified(sign(key, "", 1), plain.pub), "ok");
	});

	it("refuses the wrong password, a public key, and a path", () => {
		assert.throws(() => sign(locked.key, "", 1), /password/);
		assert.throws(() => sign(readFileSync(plain.pub, "utf8"), "", 1), /not an updater signing key/);
		assert.throws(() => sign("/home/ama/updater.key", "", 1), /not an updater signing key/);
	});

	it("says nothing of the key when it refuses it", () => {
		const cut = plain.key.slice(0, -40);
		assert.throws(
			() => sign(cut, "", 1),
			(e: Error) => !e.message.includes(cut.slice(0, 12)) && !e.message.includes(cut.slice(-12)),
		);
	});

	it("signs only for a version the updater can read", () => {
		for (const version of ["", "1.2", "1.2.3\tversion:9.9.9", "1.2.3\n"])
			assert.throws(() => sign(plain.key, "", 1, version), /version/);
	});

	it("leaves the .sig beside the file", () => {
		signUpdate(archive, "1.2.3", plain.key, "");
		assert.equal(verified(readFileSync(`${archive}.sig`, "utf8"), plain.pub), "ok");
	});
});
