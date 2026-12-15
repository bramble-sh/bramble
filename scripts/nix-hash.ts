#!/usr/bin/env node
// Recompute the dependency hashes in the Nix derivations.
//
//   node scripts/nix-hash.ts            # rewrite each package.nix whose hash moved
//   node scripts/nix-hash.ts --check    # exit 1 if it is stale, change nothing
//   node scripts/nix-hash.ts --commit   # rewrite, then commit to main (for a runner)
//
// The hash covers the whole resolved dependency store, not pnpm-lock.yaml, so it cannot be
// derived by reading a file: the only way to learn it is to perform the fetch and hash what
// lands. That is what this does, by asking for a hash that cannot be right and reading the real
// one out of the mismatch nix reports. Expect it to take as long as a cold `pnpm install`,
// because that is what it is; no binary cache can help when the hash is the unknown.
//
// Run by .github/workflows/nix-hash.yml on any change to a lockfile. Without it the hash
// goes stale silently: nothing else in CI builds the flake, and a stale hash is not a degraded
// build but no build at all, which is how it went unnoticed for a month in 2026.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The relay is outside the pnpm workspace: its hash follows its own package-lock.json.
const PACKAGES = [
	{ file: "clients/desktop/nix/package.nix", attr: "bramble.pnpmDeps", key: "hash" },
	{ file: "services/mailbox/package.nix", attr: "bramble-mailbox.pnpmDeps", key: "hash" },
	{
		file: "services/nostr-relay/node/package.nix",
		attr: "bramble-relay.npmDeps",
		key: "npmDepsHash",
	},
];
// Any syntactically valid hash that cannot be the right one; nix reports what it got instead.
const WRONG = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const NIX = [
	"--extra-experimental-features",
	"nix-command",
	"--extra-experimental-features",
	"flakes",
];

/** The hash the fetch actually produces, learned from nix's mismatch error. */
function measure(path: string, original: string, hash: RegExp, key: string, attr: string): string {
	writeFileSync(path, original.replace(hash, `${key} = "${WRONG}"`));
	try {
		execFileSync("nix", [...NIX, "build", `.#${attr}`, "--no-link"], {
			cwd: ROOT,
			encoding: "utf8",
			stdio: ["ignore", "ignore", "pipe"],
		});
	} catch (err) {
		const stderr = String((err as { stderr?: string }).stderr ?? "");
		const got = stderr.match(/got:\s+(sha256-[A-Za-z0-9+/=]+)/)?.[1];
		if (got) return got;
		throw new Error(`nix failed without reporting a hash:\n${stderr.slice(-2000)}`);
	} finally {
		// Whatever happened, the tree must not be left holding a hash we know is wrong.
		writeFileSync(path, original);
	}
	// A build that succeeds against WRONG would mean the mismatch check did not run.
	throw new Error("nix accepted a hash that cannot be correct; refusing to trust the result");
}

const changed: string[] = [];
for (const { file, attr, key } of PACKAGES) {
	const path = resolve(ROOT, file);
	const original = readFileSync(path, "utf8");
	const hash = new RegExp(`${key} = "(sha256-[A-Za-z0-9+/=]+)"`);
	const declared = original.match(hash)?.[1];
	if (!declared) throw new Error(`no ${key} found in ${file}`);

	const actual = measure(path, original, hash, key, attr);
	if (actual === declared) {
		console.log(`${file}: nix hash already correct: ${declared}`);
		continue;
	}
	if (process.argv.includes("--check")) {
		console.error(`${file}: nix hash is stale\n  declared: ${declared}\n  actual:   ${actual}`);
	} else {
		writeFileSync(path, original.replace(hash, `${key} = "${actual}"`));
		console.log(`${file}: nix hash updated\n  was: ${declared}\n  now: ${actual}`);
	}
	changed.push(file);
}

if (changed.length === 0) process.exit(0);
if (process.argv.includes("--check")) {
	console.error(`\nRun \`node scripts/nix-hash.ts\` to fix it.`);
	process.exit(1);
}

if (process.argv.includes("--commit")) {
	const { commitFiles } = await import("./github-commit.ts");
	const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
	const oid = commitFiles({
		repo: "bramble-sh/bramble",
		branch: "main",
		expectedHeadOid: head,
		headline: "chore(nix): refresh the dependency hashes for the new lockfile",
		files: changed,
	});
	console.log(`committed ${oid}`);
}
