import assert from "node:assert/strict";
import { createHash, createPrivateKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	CLI_UPDATE_KEYS,
	type CliPlatform,
	cliManifest,
	cliManifestProblems,
	cliTarballs,
	cliUpdateStatement,
	manifestText,
	proofKeyHash,
	publicHex,
	SIGSUM_KEYS,
	signStatement,
	updateKey,
	updateKeys,
} from "./cli-update.ts";

/** The seed the binary's tests sign with too (`update_key` in src/update/verify.rs). */
function sevens() {
	const seed = Buffer.alloc(32, 7);
	return createPrivateKey({
		key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
		format: "der",
		type: "pkcs8",
	});
}

test("signs the statement the binary checks, to the byte", () => {
	// The same values pinned in `signs_the_statement_the_release_signs` (src/update/verify.rs).
	const key = sevens();
	assert.equal(publicHex(key), "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c");
	assert.equal(
		signStatement(key, cliUpdateStatement("0.2.0", "linux-amd64", "ab".repeat(32))),
		"83a3067e7d03053293231badeb8a933b9a5951c29c498e1540399513383c403f" +
			"ecca7efd45ce43a2b1c59cb637619b5e34e48babd762bd2de4d89f0916dc8904",
	);
});

const tarballs = {
	"macos-universal": Buffer.from("mac"),
	"linux-amd64": Buffer.from("amd"),
	"linux-arm64": Buffer.from("arm"),
} satisfies Record<CliPlatform, Buffer>;
// Sigsum's test key, as in the desktop's update-log fixture; a leaf line names a key by its SHA-256.
const LOG_KEY = "da63dbb79f88b4d86babf13f119b05fd85ab124a606817489fb904c94fa08e29";
const leaf = (key: string, what: string) =>
	`version=2\nleaf=${createHash("sha256").update(Buffer.from(key, "hex")).digest("hex")} ${what}\n`;
const proofs = {
	"macos-universal": leaf(LOG_KEY, "mac"),
	"linux-amd64": leaf(LOG_KEY, "amd"),
	"linux-arm64": leaf(LOG_KEY, "arm"),
} satisfies Record<CliPlatform, string>;

/** The release folder as publish receives it. */
function folder(version: string): Map<string, Buffer> {
	const names = cliTarballs(version);
	const out = new Map<string, Buffer>();
	for (const p of Object.keys(names) as CliPlatform[]) {
		out.set(names[p], tarballs[p]);
		out.set(`${names[p]}.proof`, Buffer.from(proofs[p]));
	}
	return out;
}

test("a manifest the release writes passes its own check", () => {
	const key = sevens();
	const manifest = cliManifest("0.2.0", tarballs, proofs, key);
	assert.equal(
		manifest.platforms["linux-arm64"].url,
		"https://github.com/bramble-sh/bramble/releases/download/0.2.0-cli/bramble-cli_0.2.0_linux_arm64.tar.gz",
	);
	assert.equal(
		manifest.release_url,
		"https://github.com/bramble-sh/bramble/releases/tag/0.2.0-cli",
	);
	const files = folder("0.2.0");
	assert.deepEqual(
		cliManifestProblems(manifest, "0.2.0", (n) => files.get(n), [publicHex(key)], [LOG_KEY]),
		[],
	);
	// Written as the repository formats JSON, and read back the same.
	assert.deepEqual(JSON.parse(manifestText(manifest)), manifest);
	assert.ok(manifestText(manifest).endsWith("}\n"));
});

test("refuses a manifest the binary would refuse", () => {
	const key = sevens();
	const good = cliManifest("0.2.0", tarballs, proofs, key);
	const files = folder("0.2.0");
	const problems = (m: typeof good, keys = [publicHex(key)], version = "0.2.0") =>
		cliManifestProblems(m, version, (n) => files.get(n), keys, [LOG_KEY]);

	const stranger = generateKeyPairSync("ed25519").privateKey;
	assert.match(problems(good, [publicHex(stranger)]).join(), /not signed by a key/);
	assert.match(problems(good, [publicHex(key)], "0.3.0").join(), /it is for 0.2.0/);

	const swapped = structuredClone(good);
	swapped.platforms["linux-amd64"].sha256 = good.platforms["linux-arm64"].sha256;
	assert.match(problems(swapped).join(), /linux-amd64: checksum/);

	// Another platform's signature over the same bytes doesn't carry over.
	const moved = structuredClone(good);
	moved.platforms["linux-amd64"].signature = signStatement(
		key,
		cliUpdateStatement("0.2.0", "linux-arm64", good.platforms["linux-amd64"].sha256),
	);
	assert.match(problems(moved).join(), /linux-amd64: not signed/);

	const elsewhere = structuredClone(good);
	elsewhere.platforms["macos-universal"].url = "https://example.com/bramble.tar.gz";
	assert.match(problems(elsewhere).join(), /macos-universal: url/);

	const unproven = cliManifest("0.2.0", tarballs, { ...proofs, "linux-arm64": "" }, key);
	assert.match(problems(unproven).join(), /linux-arm64: its Sigsum proof/);
	// A dry run logs nothing, so its manifest carries no proofs and is checked without them.
	assert.deepEqual(
		cliManifestProblems(unproven, "0.2.0", (n) => files.get(n), [publicHex(key)]),
		[],
	);

	// Logged, but under a key installs don't trust: a wrong SIGSUM_SIGNING_KEY in CI.
	const strangerLog = "1".repeat(64);
	const misLogged = cliManifest(
		"0.2.0",
		tarballs,
		{ ...proofs, "linux-amd64": leaf(strangerLog, "amd") },
		key,
	);
	const misFiles = folder("0.2.0");
	misFiles.set(
		`${cliTarballs("0.2.0")["linux-amd64"]}.proof`,
		Buffer.from(leaf(strangerLog, "amd")),
	);
	assert.match(
		cliManifestProblems(
			misLogged,
			"0.2.0",
			(n) => misFiles.get(n),
			[publicHex(key)],
			[LOG_KEY],
		).join(),
		/linux-amd64: its Sigsum proof isn't signed with a key in/,
	);

	const partial = structuredClone(good) as { platforms: Record<string, unknown> };
	delete partial.platforms["linux-arm64"];
	assert.match(problems(partial as typeof good).join(), /linux-arm64: missing/);
});

test("reads only keys from the key lists, and both parse", () => {
	assert.deepEqual(updateKeys("# a comment\nabc update key\n\n# another\ndef\n"), ["abc", "def"]);
	for (const list of [CLI_UPDATE_KEYS, SIGSUM_KEYS])
		for (const key of updateKeys(readFileSync(list, "utf8"))) assert.match(key, /^[0-9a-f]{64}$/);
	assert.equal(updateKeys(readFileSync(SIGSUM_KEYS, "utf8")).length, 2);
});

test("names the key a real Sigsum proof is signed with", () => {
	const proof = readFileSync(
		new URL("../clients/desktop/src-tauri/fixtures/update-log/fixture.txt.proof", import.meta.url),
		"utf8",
	);
	assert.equal(
		proofKeyHash(proof),
		createHash("sha256").update(Buffer.from(LOG_KEY, "hex")).digest("hex"),
	);
	assert.equal(proofKeyHash("version=2\n"), undefined);
});

test("takes only an Ed25519 key as the update key", () => {
	const ed = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
	assert.equal(updateKey(ed.toString()).asymmetricKeyType, "ed25519");
	const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
		type: "pkcs8",
		format: "pem",
	});
	assert.throws(() => updateKey(ec.toString()), /Ed25519/);
});
