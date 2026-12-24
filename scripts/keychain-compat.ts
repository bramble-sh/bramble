#!/usr/bin/env node
// Run the credential store's keyring 3 compatibility tests (vault-store's credentials::keyring3_compat) against a real
// macOS keychain without touching the login one.
//
// A throwaway keychain is made under a scratch home: HOME and CFFIXED_USER_HOME point there, so
// the user-domain default keychain the tests write to is that one, recorded in the scratch home's
// own preferences. The test binary is built first with the real environment (cargo and rustup
// live under the real home) and then run directly with the scratch one. The real default keychain
// and search list are compared before and after.
//
// Windows and Linux need none of this: plain `cargo test` runs those stores' cases.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CRATE = join(ROOT, "packages/vault-store");
const FILTER = "keyring3_compat";

function fail(message: string): never {
	console.error(`keychain-compat: ${message}`);
	process.exit(1);
}

if (process.platform !== "darwin") fail("macOS only; elsewhere `cargo test` runs these cases.");

const security = (env: NodeJS.ProcessEnv, ...args: string[]): string =>
	execFileSync("security", args, { env, encoding: "utf8" });

const realState = (): string =>
	security(process.env, "default-keychain", "-d", "user") +
	security(process.env, "list-keychains", "-d", "user");

const before = realState();

const built = execFileSync(
	"cargo",
	["test", "--lib", "--features", "credentials", "--no-run", "--message-format=json", "--quiet"],
	{ cwd: CRATE, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 256 << 20 },
);
const binary = built
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line))
	.find((m) => m.reason === "compiler-artifact" && m.profile?.test && m.executable)?.executable;
if (!binary) fail("cargo built no test binary");

const home = mkdtempSync("/tmp/bkc-");
const keychain = join(home, "Library/Keychains/compat.keychain-db");
const env = { ...process.env, HOME: home, CFFIXED_USER_HOME: home };
let status = 1;
try {
	// Without Preferences the scratch default silently does not stick.
	mkdirSync(join(home, "Library/Preferences"), { recursive: true });
	mkdirSync(dirname(keychain), { recursive: true });
	security(env, "create-keychain", "-p", "scratch", keychain);
	security(env, "list-keychains", "-d", "user", "-s", keychain);
	security(env, "default-keychain", "-d", "user", "-s", keychain);
	security(env, "unlock-keychain", "-p", "scratch", keychain);
	security(env, "set-keychain-settings", keychain);
	if (!security(env, "default-keychain", "-d", "user").includes(keychain))
		fail("the scratch keychain did not become the default; not running");

	try {
		execFileSync(binary, [FILTER, "--nocapture", "--test-threads=1"], {
			cwd: CRATE,
			env: { ...env, BRAMBLE_SCRATCH_KEYCHAIN: keychain },
			stdio: "inherit",
		});
		status = 0;
	} catch {
		status = 1;
	}
} finally {
	try {
		security(env, "delete-keychain", keychain);
	} catch {}
	rmSync(home, { recursive: true, force: true });
}

if (realState() !== before) fail("the real default keychain or search list changed; check it");
process.exit(status);
