// node --test scripts/publish-apt.test.ts
//
// Which .debs reach the APT index, with stand-ins for gh, aptly and the rest that write down what
// they're asked: the whole script, run in a small made-up checkout.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const REPO = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "bramble-publish-apt-test-"));
const root = join(scratch, "checkout");
const bin = join(scratch, "bin");
const log = join(scratch, "log.jsonl");

// aptly's stand-in names a gpgProvider the script stops at, so nothing after the packages runs.
const STUB = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const tool = path.basename(process.argv[1]), args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_LOG, JSON.stringify([tool, ...args]) + "\\n");
if (tool === "gh") for (const [name, text] of Object.entries(JSON.parse(process.env.TEST_RELEASE)))
	fs.writeFileSync(path.join(args[args.indexOf("--dir") + 1], name), text);
if (tool === "aptly" && args[1] === "list") console.log("bramble");
if (tool === "aptly" && args[0] === "config") console.log('{"gpgProvider":"internal"}');
`;

const AMD64 = { "Bramble_1.2.3_amd64.deb": "built for amd64" };
const ARM64 = { "Bramble_1.2.3_arm64.deb": "built for arm64" };
const sums = (...texts: string[]) =>
	texts.map((text) => createHash("sha256").update(text).digest("hex")).join(" ");
const BUILT = sums("built for amd64", "built for arm64");

/** Runs the script on a release holding these files; what it added to the index, and what it said. */
function publish(files: Record<string, string>, ...args: string[]) {
	const run = spawnSync(process.execPath, ["scripts/publish-apt.ts", ...args], {
		cwd: root,
		encoding: "utf8",
		env: {
			PATH: `${bin}:${process.env.PATH}`,
			HOME: scratch,
			BRAMBLE_APT_GPG_KEY: "A".repeat(40),
			TEST_LOG: log,
			TEST_RELEASE: JSON.stringify(files),
		},
	});
	const calls: string[][] = existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
	return {
		status: run.status,
		said: run.stdout + run.stderr,
		downloaded: calls.some(([tool]) => tool === "gh"),
		added: calls
			.filter(([tool, , verb]) => tool === "aptly" && verb === "add")
			.map((call) => basename(call.at(-1) ?? "")),
	};
}

describe("publishing to the APT repository", () => {
	before(() => {
		for (const dir of [bin, join(root, "scripts"), join(root, "clients/desktop")])
			mkdirSync(dir, { recursive: true });
		for (const tool of ["gh", "aptly", "gpg", "gpgv", "rclone"]) {
			writeFileSync(join(bin, tool), STUB);
			chmodSync(join(bin, tool), 0o755);
		}
		for (const f of readdirSync(join(REPO, "scripts")))
			if (/\.ts$/.test(f) && !f.includes(".test."))
				cpSync(join(REPO, "scripts", f), join(root, "scripts", f));
		cpSync(join(REPO, "clients/desktop/apt"), join(root, "clients/desktop/apt"), {
			recursive: true,
		});
	});
	beforeEach(() => {
		rmSync(log, { force: true });
		rmSync(join(root, "dist-linux"), { recursive: true, force: true });
	});
	after(() => rmSync(scratch, { recursive: true, force: true }));

	const release = ["--release", "1.2.3-desktop"];

	it("takes a release's packages when they are the ones its build made", () => {
		const { added } = publish({ ...AMD64, ...ARM64 }, ...release, "--debs", BUILT);
		assert.deepEqual(added, [...Object.keys(AMD64), ...Object.keys(ARM64)]);
	});

	const WRONG: Record<string, Record<string, string>> = {
		"one that isn't the file its build made": { ...AMD64, "Bramble_1.2.3_arm64.deb": "another" },
		"one its build didn't make": { ...AMD64, ...ARM64, "Bramble_1.2.4_amd64.deb": "another" },
		"only some of them": AMD64,
	};
	for (const [what, files] of Object.entries(WRONG))
		it(`takes nothing from a release with ${what}`, () => {
			const { status, added, said } = publish(files, ...release, "--debs", BUILT);
			assert.equal(status, 1);
			assert.match(said, /Nothing was signed/);
			assert.deepEqual(added, []);
		});

	for (const [what, args] of Object.entries({ "no checksums": [], "empty ones": ["--debs", ""] }))
		it(`takes nothing from a release given with ${what}`, () => {
			const { status, downloaded, added } = publish(AMD64, ...release, ...args);
			assert.equal(status, 1);
			assert.equal(downloaded, false);
			assert.deepEqual(added, []);
		});

	it("takes packages built on this machine as they are", () => {
		mkdirSync(join(root, "dist-linux/deb"), { recursive: true });
		writeFileSync(join(root, "dist-linux/deb/Bramble_1.2.3_amd64.deb"), "built here");
		assert.deepEqual(publish({}).added, ["Bramble_1.2.3_amd64.deb"]);
	});
});
