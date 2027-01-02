// node --test scripts/build-tree.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { compileEnv, copyBuildTree } from "./build-tree.ts";

const scratch = mkdtempSync(join(tmpdir(), "bramble-build-tree-test-"));
const root = join(scratch, "checkout");
const write = (path: string, text = "x") => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
};
const files = (dir: string) =>
	(readdirSync(dir, { recursive: true }) as string[])
		.filter((f) => !statSync(join(dir, f)).isDirectory())
		.sort();

before(() => {
	write(".gitignore", "docs/private/\n.env.local\nnode_modules/\ntarget/\n");
	write(".env.example");
	write("app/run.sh");
	chmodSync(join(root, "app/run.sh"), 0o755);
	utimesSync(join(root, "app/run.sh"), 1_700_000_000, 1_700_000_000);
	write("app/gone.ts");
	symlinkSync("run.sh", join(root, "app/link.sh"));
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "-A"], { cwd: root });
	rmSync(join(root, "app/gone.ts"));
	write("app/new.ts");
	for (const f of [".env.local", "docs/private/plan.md", "node_modules/x.js", "target/x.o"])
		write(f);
	for (const f of ["AuthKey_X.p8", "play-service-account.json", "app/.dev.vars.production"])
		write(f);
});
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("copyBuildTree", () => {
	it("copies what is committed and what is new, as it is", () => {
		const to = join(scratch, "tree");
		mkdirSync(join(to, "stale"), { recursive: true });
		copyBuildTree(root, to);
		assert.deepEqual(files(to), [
			".env.example",
			".gitignore",
			"app/link.sh",
			"app/new.ts",
			"app/run.sh",
		]);
		assert.ok(!readdirSync(to).includes("stale"));
		const run = statSync(join(to, "app/run.sh"));
		assert.equal(run.mode & 0o777, 0o755);
		assert.equal(run.mtimeMs, 1_700_000_000_000);
		assert.ok(lstatSync(join(to, "app/link.sh")).isSymbolicLink());
		assert.equal(readlinkSync(join(to, "app/link.sh")), "run.sh");
	});

	it("copies an unpacked release, which has no git", () => {
		const plain = join(scratch, "plain");
		copyBuildTree(root, plain);
		mkdirSync(join(plain, "node_modules"));
		writeFileSync(join(plain, "node_modules/x.js"), "");
		writeFileSync(join(plain, ".env.local"), "");
		const to = join(scratch, "from-plain");
		copyBuildTree(plain, to);
		assert.deepEqual(files(to), [".gitignore", "app/link.sh", "app/new.ts", "app/run.sh"]);
	});
});

it("a compile sees no signing key and nothing from .env.local", () => {
	write(".env.local", "# a comment\nR2_SECRET_ACCESS_KEY=made-up\nexport CF_ZONE_ID='made up'\n");
	const env = {
		PATH: "/bin",
		BRAMBLE_UNIVERSAL: "1",
		TAURI_SIGNING_PRIVATE_KEY: "made-up",
		ASC_KEY_CONTENT: "made-up",
		R2_SECRET_ACCESS_KEY: "made-up",
		CF_ZONE_ID: "made up",
	};
	assert.deepEqual(compileEnv(root, env), { PATH: "/bin", BRAMBLE_UNIVERSAL: "1" });
	assert.equal(env.ASC_KEY_CONTENT, "made-up");
});
