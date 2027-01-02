// node --test scripts/build-secrets.test.ts
//
// What a container build is given, with a stand-in for docker that writes it down: the whole
// scripts, run in a small made-up checkout. Every key and secret here is made up for the test.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
import { dirname, join, resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const REPO = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "bramble-container-build-test-"));
const root = join(scratch, "checkout");
const bin = join(scratch, "bin");
const log = join(scratch, "log.jsonl");
const SECRET = "a-made-up-secret";
let realKey = "";

type Call = {
	tool: string;
	args: string[];
	/** Everything in its environment that has the made-up secret or a signing key in it. */
	secrets: string[];
	/** docker run: what each `-e` came to, and the files under /src. */
	given?: Record<string, string>;
	src?: string[];
};

const STUB = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const tool = path.basename(process.argv[1]), args = process.argv.slice(2);
const call = { tool, args, secrets: Object.entries(process.env)
	.filter(([, v]) => v.includes(process.env.TEST_SECRET) || v.trim() === process.env.TEST_KEY.trim())
	.map(([k]) => k).filter((k) => !k.startsWith("TEST_")) };
const all = (flag) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
if (tool === "pnpm" && args.includes("generate")) fs.writeFileSync(all("-w")[0], "throwaway");
if (tool === "docker" && args[0] === "image") console.log('["sha256:made-up"]');
if (tool === "docker" && args[0] === "run") {
	const mount = (at) => all("-v").map((v) => v.split(":")).find((v) => v[1] === at)[0];
	call.given = Object.fromEntries(all("-e").map((e) =>
		e.includes("=") ? [e.split("=")[0], e.slice(e.indexOf("=") + 1)] : [e, process.env[e]]));
	call.src = fs.readdirSync(mount("/src"), { recursive: true }).sort();
	const out = mount("/out"), arch = args[args.indexOf("--platform") + 1].split("/")[1];
	if (fs.existsSync(path.join(out, "..", ".stage-" + arch))) {
		fs.mkdirSync(path.join(out, "appimage"), { recursive: true });
		const image = path.join(out, "appimage", "Bramble_1.2.3_" + arch + ".AppImage");
		fs.writeFileSync(image, "the " + arch + " image");
		fs.writeFileSync(image + ".sig", "a throwaway signature");
	}
}
fs.appendFileSync(process.env.TEST_LOG, JSON.stringify(call) + "\\n");
`;

const write = (path: string, text: string) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
};

/** Run one of the build scripts there, and return what it called. */
function build(args: string[]): Call[] {
	const run = spawnSync(process.execPath, ["--env-file=.env.local", ...args], {
		cwd: root,
		encoding: "utf8",
		env: {
			PATH: `${bin}:${process.env.PATH}`,
			HOME: scratch,
			SOURCE_DATE_EPOCH: "1700000000",
			TAURI_SIGNING_PRIVATE_KEY: realKey,
			TEST_LOG: log,
			TEST_SECRET: SECRET,
			TEST_KEY: realKey,
		},
	});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	return readFileSync(log, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Call);
}

describe("a container build", () => {
	before(() => {
		const key = join(scratch, "test.key");
		execFileSync(
			"pnpm",
			["--filter", "@vault/platform-desktop", "exec", "tauri", "signer", "generate"].concat([
				"-w",
				key,
				"-p",
				"",
				"--ci",
			]),
			{ cwd: REPO, stdio: "ignore" },
		);
		realKey = readFileSync(key, "utf8");

		mkdirSync(bin, { recursive: true });
		for (const tool of ["docker", "pnpm"]) {
			writeFileSync(join(bin, tool), STUB);
			chmodSync(join(bin, tool), 0o755);
		}
		mkdirSync(join(root, "scripts"), { recursive: true });
		for (const f of readdirSync(join(REPO, "scripts")))
			if (/\.(ts|mjs)$/.test(f) && !f.includes(".test."))
				cpSync(join(REPO, "scripts", f), join(root, "scripts", f));
		for (const f of ["package.json", ".gitignore"]) cpSync(join(REPO, f), join(root, f));
		write(
			"clients/desktop/src-tauri/tauri.conf.json",
			JSON.stringify({
				version: "1.2.3",
				plugins: { updater: { pubkey: readFileSync(`${key}.pub`, "utf8") } },
			}),
		);
		write("clients/desktop/docker/linux-build.Dockerfile", "");
		write("src/app.ts", "tracked");
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["add", "-A"], { cwd: root });

		write("src/new.ts", "not committed yet");
		write(".env.local", `R2_SECRET_ACCESS_KEY=${SECRET}\n`);
		for (const f of ["docs/private/plan.md", "services/relay/.dev.vars", "node_modules/x/index.js"])
			write(f, SECRET);
		// Not ignored by name, and still nobody's source.
		for (const f of [".env.production", "AuthKey_MADEUP.p8", "certificate.p12"]) write(f, SECRET);
	});
	beforeEach(() => rmSync(log, { force: true }));
	after(() => rmSync(scratch, { recursive: true, force: true }));

	const BUILDS = {
		"the Linux packages": ["scripts/build-linux.ts"],
		"the Linux packages, unsigned": ["scripts/build-linux.ts", "--unsigned", "--arm64"],
		"the command-line app": ["scripts/build-cli.ts", "--linux", "--arm64"],
		"the Windows installer": ["scripts/build-windows.ts", "--container"],
	};

	for (const [what, args] of Object.entries(BUILDS)) {
		it(`${what}: gets the source and no secret`, () => {
			const calls = build(args);
			const runs = calls.filter((c) => c.args[0] === "run");
			assert.ok(runs.length > 0);
			for (const { given, src = [] } of runs) {
				assert.ok(src.includes("src/app.ts"));
				assert.ok(src.includes("src/new.ts"), "work not committed yet is still built");
				const kept = src.filter((f) =>
					/^\.env\.|private|\.dev\.vars|\.p8|\.p12|^node_modules|^\.git$/.test(f),
				);
				assert.deepEqual(kept, []);
				for (const value of Object.values(given ?? {})) {
					assert.notEqual(value.trim(), realKey.trim());
					assert.ok(!value.includes(SECRET));
				}
			}
			// Nor does anything from npm that runs out here.
			for (const call of calls.filter((c) => c.tool === "pnpm")) assert.deepEqual(call.secrets, []);
		});
	}

	it("signs the AppImages out here, for the version and with the key in the app", () => {
		build(["scripts/build-linux.ts"]);
		for (const arch of ["amd64", "arm64"]) {
			const image = join(root, `dist-linux/appimage/Bramble_1.2.3_${arch}.AppImage`);
			const args = ["scripts/verify-updater-signature.mjs", image, `${image}.sig`];
			const check = spawnSync(process.execPath, [...args, "--version", "1.2.3"], {
				cwd: root,
				encoding: "utf8",
			});
			assert.equal(check.status, 0, check.stderr);
		}
	});

	it("starts a signed build from an empty volume and leaves none, and keeps an unsigned one's", () => {
		const steps = (calls: Call[]) =>
			calls.flatMap((c) =>
				c.args[0] === "run" ? ["run"] : c.args[0] === "volume" ? [c.args.join(" ")] : [],
			);
		const rm = "volume rm -f bramble-linux-workspace-arm64";
		assert.deepEqual(steps(build(["scripts/build-linux.ts", "--arm64"])), [rm, "run", rm]);
		rmSync(log);
		assert.deepEqual(steps(build(["scripts/build-linux.ts", "--arm64", "--unsigned"])), ["run"]);
	});

	it("leaves no copy of the source behind", () => {
		for (const args of Object.values(BUILDS)) build(args);
		const left = execFileSync("find", [root, "-name", "app.ts"], { encoding: "utf8" });
		assert.equal(left.trim(), join(root, "src/app.ts"));
		assert.ok(existsSync(join(root, "src/app.ts")));
	});
});
