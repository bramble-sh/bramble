// Signs an update for the in-app updater: the same `.sig` as `tauri signer sign --app-version`
// (updater-sign.test.ts), from Node's own crypto. The updater key is the root of trust for every
// update an installed app accepts, so the code that reads it is this file and nothing from npm.
//
// The format is minisign's, base64'd a second time by Tauri. docs/release-signing.md.

import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, scryptSync, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

/** Tauri stores keys base64'd a second time; accept either wrapping. */
function unwrap(text: string): string {
	const trimmed = text.trim();
	return trimmed.startsWith("untrusted comment:")
		? trimmed
		: Buffer.from(trimmed, "base64").toString("utf8");
}

/** libsodium's choice of scrypt parameters for the two limits a key file records. */
function scryptParams(opsLimit: bigint, memLimit: bigint): { N: number; r: number; p: number } {
	const r = 8n;
	const ops = opsLimit > 32768n ? opsLimit : 32768n;
	const small = ops < memLimit / 32n;
	const maxN = small ? ops / (r * 4n) : memLimit / (r * 128n);
	let log2 = 1n;
	while (log2 < 63n && 1n << log2 <= maxN / 2n) log2++;
	const N = 1n << log2;
	if (small) return { N: Number(N), r: 8, p: 1 };
	const rp = ops / 4n / N;
	return { N: Number(N), r: 8, p: Number((rp < 0x3fffffffn ? rp : 0x3fffffffn) / r) };
}

/** The key's id and its Ed25519 half. Never puts any of the text it was given into an error. */
function openKey(text: string, password: string) {
	const line = unwrap(text).split("\n")[1] ?? "";
	const box = Buffer.from(line.trim(), "base64");
	// "Ed", how it is locked, the checksum's kind, 32 bytes of salt, two limits, then the key: its
	// 8-byte id, the 32-byte seed, the 32-byte public key and a checksum.
	if (box.length !== 158 || box.toString("latin1", 0, 2) !== "Ed")
		throw new Error("not an updater signing key (expected the contents of a minisign secret key)");
	const kdf = box.toString("latin1", 2, 4);
	const secret = Buffer.from(box.subarray(54));
	if (kdf === "Sc") {
		const { N, r, p } = scryptParams(box.readBigUInt64LE(38), box.readBigUInt64LE(46));
		const maxmem = 128 * r * (N + p) + 1024 * 1024;
		const stream = scryptSync(password, box.subarray(6, 38), secret.length, { N, r, p, maxmem });
		for (let i = 0; i < secret.length; i++) secret[i] = (secret[i] ?? 0) ^ (stream[i] ?? 0);
	} else if (kdf !== "\0\0") {
		throw new Error("not an updater signing key (unknown key derivation)");
	}
	const key = createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			secret.subarray(8, 40),
		]),
		format: "der",
		type: "pkcs8",
	});
	const own = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
	if (!own.equals(secret.subarray(40, 72)))
		throw new Error("the updater key did not open: wrong password (or a damaged key)");
	return { id: secret.subarray(0, 8), key };
}

/** What goes into `<file>.sig`: `seconds` is when, and `version` the one release it is good for. */
export function updateSignature(update: {
	bytes: Buffer;
	name: string;
	version: string;
	key: string;
	password: string;
	seconds: number;
}): string {
	const { bytes, name, version, seconds } = update;
	// Both go into the tab-separated comment the app reads the version back out of.
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`bad version ${JSON.stringify(version)}`);
	if (/[\t\r\n]/.test(name)) throw new Error(`bad file name ${JSON.stringify(name)}`);
	const { id, key } = openKey(update.key, update.password);
	const signature = sign(null, createHash("blake2b512").update(bytes).digest(), key);
	const comment = `timestamp:${seconds}\tfile:${name}\tversion:${version}`;
	const lines = [
		"untrusted comment: signature from tauri secret key",
		Buffer.concat([Buffer.from("ED"), id, signature]).toString("base64"),
		`trusted comment: ${comment}`,
		sign(null, Buffer.concat([signature, Buffer.from(comment)]), key).toString("base64"),
		"",
	];
	return Buffer.from(lines.join("\n")).toString("base64");
}

/** Sign `file` for `version`, into `<file>.sig`. */
export function signUpdate(file: string, version: string, key: string, password: string): void {
	const seconds = Math.floor(Date.now() / 1000);
	const bytes = readFileSync(file);
	const signature = updateSignature({
		bytes,
		name: basename(file),
		version,
		key,
		password,
		seconds,
	});
	writeFileSync(`${file}.sig`, signature);
}

/** `signUpdate`, then the check an installed app will make, against the key in tauri.conf.json. */
export function signRelease(file: string, version: string, key: string, password: string): void {
	signUpdate(file, version, key, password);
	const path = resolve(file);
	execFileSync(
		process.execPath,
		["scripts/verify-updater-signature.mjs", path, `${path}.sig`, "--version", version],
		{ cwd: resolve(import.meta.dirname, ".."), stdio: "inherit", env: {} },
	);
}
