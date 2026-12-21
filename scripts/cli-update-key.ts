#!/usr/bin/env node
// Makes the command-line app's update key, once (docs/cli.md, "Install and updates"). Run it from a
// real terminal, with the YubiKey plugged in:
//
//   node scripts/cli-update-key.ts
//
// The private half never touches the disk in the clear: it goes from memory into
// ~/.config/bramble/cli-update-key.age, for the YubiKey and, where this Mac has it, Touch ID, like
// the other release secrets (so a new Mac still opens it with the YubiKey), and into an
// offline copy under a passphrase you type (`age -p`), to keep off this Mac and apart from the
// passphrase. Each is opened again to prove it holds the key. The public half goes into
// clients/cli/src-rust/update-keys.txt, which the binary compiles in. Then
// `pnpm run ci:secrets --only cli-release` sets CLI_UPDATE_KEY in CI.

import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseIdentity, releaseRecipients } from "./age-yubikey-identity.ts";
import { CLI_UPDATE_KEYS, publicHex, updateKey, updateKeys } from "./cli-update.ts";

const WRAPPERS = join(homedir(), ".config/bramble");
const WRAPPED = join(WRAPPERS, "cli-update-key.age");
const OFFLINE = join(WRAPPERS, "cli-update-key.offline.age");
const KEY_LIST = fileURLToPath(new URL(`../${CLI_UPDATE_KEYS}`, import.meta.url));

const fail = (message: string): never => {
	console.error(`error: ${message}`);
	process.exit(1);
};

if (existsSync(WRAPPED) || existsSync(OFFLINE))
	fail(`${WRAPPED} or its offline copy exists already: one update key is enough.`);
// The YubiKey, post-quantum where it has a hybrid slot, and Touch ID where this Mac's key is the same
// kind (docs/release-signing.md); the YubiKey opens it either way.
let recipients: string[] = [];
try {
	const picked = releaseRecipients();
	for (const note of picked.notes) console.error(`note: ${note}`);
	recipients = picked.recipients;
} catch (e) {
	fail(`${(e as Error).message}\nThe key is wrapped for the YubiKey: plug it in.`);
}
const touchId = recipients.length > 1;
if (updateKeys(readFileSync(KEY_LIST, "utf8")).length)
	fail(`${CLI_UPDATE_KEYS} lists a key already; adding one is a rotation (docs/cli.md)`);

const { privateKey } = generateKeyPairSync("ed25519");
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pub = publicHex(privateKey);

execFileSync("age", [...recipients.flatMap((r) => ["-r", r]), "-o", WRAPPED], {
	input: pem,
	stdio: ["pipe", "inherit", "inherit"],
});
console.log(`\nWrapped for the YubiKey${touchId ? " and Touch ID" : ""}: ${WRAPPED}`);
console.log("Now a passphrase for the offline copy (age asks twice):");
execFileSync("age", ["-p", "-o", OFFLINE], { input: pem, stdio: ["pipe", "inherit", "inherit"] });

// Opened again, each compared by the public key it holds, so a wrong passphrase or a failed
// decrypt shows as an error, never as a key that merely differs.
const scratch = mkdtempSync(join(tmpdir(), "bramble-update-key-"));
try {
	const id = join(scratch, "id.txt");
	writeFileSync(id, releaseIdentity(), { mode: 0o600 });
	console.log(`\nChecking ${WRAPPED} opens (${touchId ? "Touch ID" : "the YubiKey"}):`);
	const wrapped = execFileSync("age", ["-d", "-i", id, WRAPPED], {
		stdio: ["inherit", "pipe", "inherit"],
	}).toString();
	if (publicHex(updateKey(wrapped)) !== pub) fail(`${WRAPPED} doesn't hold the new key`);
	console.log("Checking the offline copy (its passphrase):");
	const offline = execFileSync("age", ["-d", OFFLINE], {
		stdio: ["inherit", "pipe", "inherit"],
	}).toString();
	if (publicHex(updateKey(offline)) !== pub) fail(`${OFFLINE} doesn't hold the new key`);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

appendFileSync(KEY_LIST, `${pub} update key, in CI (cli-release)\n`);
console.log(
	`\nPublic key ${pub} added to ${CLI_UPDATE_KEYS}.\n\n` +
		"Next:\n" +
		`  1. Move ${OFFLINE} off this Mac (Filen), with its passphrase kept apart.\n` +
		"  2. pnpm run ci:secrets --only cli-release\n" +
		`  3. Commit ${CLI_UPDATE_KEYS}.`,
);
