// node --test scripts/verify-updater-signature.test.ts
//
// Signatures made by the Tauri CLI the release signs with, so the format is the one that ships.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "bramble-sig-test-"));
const key = join(dir, "test.key");
const archive = join(dir, "Bramble_1.2.3_amd64.AppImage");

const tauri = (args: string[], env: NodeJS.ProcessEnv = {}) =>
	execFileSync("pnpm", ["--filter", "@vault/platform-desktop", "exec", "tauri", ...args], {
		cwd: ROOT,
		stdio: ["ignore", "ignore", "inherit"],
		env: { ...process.env, ...env },
	});

/** Sign `archive` into `<name>.sig`, bound to `version` when given. */
function sign(name: string, version?: string): string {
	tauri(["signer", "sign", ...(version ? ["--app-version", version] : []), archive], {
		TAURI_SIGNING_PRIVATE_KEY: readFileSync(key, "utf8"),
		TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "",
	});
	const sig = join(dir, name);
	writeFileSync(sig, readFileSync(`${archive}.sig`));
	return sig;
}

function check(sig: string, version?: string) {
	const run = spawnSync(
		process.execPath,
		[
			"scripts/verify-updater-signature.mjs",
			archive,
			sig,
			"--pubkey",
			`${key}.pub`,
			...(version ? ["--version", version] : []),
		],
		{ cwd: ROOT, encoding: "utf8" },
	);
	return { ok: run.status === 0, said: run.stdout + run.stderr };
}

/** The same .sig with its trusted comment's version changed and its global signature kept. */
function retag(sig: string, from: string, to: string): string {
	const text = Buffer.from(readFileSync(sig, "utf8").trim(), "base64").toString("utf8");
	assert.ok(text.includes(`version:${from}`));
	const out = join(dir, `retagged-${to}.sig`);
	writeFileSync(
		out,
		Buffer.from(text.replace(`version:${from}`, `version:${to}`)).toString("base64"),
	);
	return out;
}

describe("verify-updater-signature --version", () => {
	let bound: string;
	let unbound: string;
	before(() => {
		tauri(["signer", "generate", "-w", key, "-p", "", "--ci"]);
		writeFileSync(archive, "the update's bytes");
		bound = sign("bound.sig", "1.2.3");
		unbound = sign("unbound.sig");
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	it("passes a signature bound to the version being released", () => {
		const { ok, said } = check(bound, "1.2.3");
		assert.ok(ok, said);
		assert.match(said, /signed for 1\.2\.3/);
	});

	it("refuses one bound to another version", () => {
		const { ok, said } = check(bound, "1.2.4");
		assert.ok(!ok);
		assert.match(said, /signed for version 1\.2\.3, not 1\.2\.4/);
	});

	it("refuses one bound to no version", () => {
		const { ok, said } = check(unbound, "1.2.3");
		assert.ok(!ok);
		assert.match(said, /signed for version \(none\)/);
	});

	it("refuses a version written into the comment after signing", () => {
		const { ok, said } = check(retag(bound, "1.2.3", "1.2.4"), "1.2.4");
		assert.ok(!ok);
		assert.match(said, /trusted comment does NOT verify/);
	});

	it("without --version, checks only the archive", () => {
		assert.ok(check(unbound).ok);
	});
});
