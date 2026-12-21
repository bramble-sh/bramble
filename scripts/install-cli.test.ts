// website/public/install-cli.sh, run as `curl ... | sh` runs it, against a stub curl that serves
// files from a folder, so the whole install runs here without the network.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const SCRIPT = new URL("../website/public/install-cli.sh", import.meta.url).pathname;
const PLATFORM =
	process.platform === "darwin"
		? "macos_universal"
		: process.arch === "arm64"
			? "linux_arm64"
			: "linux_amd64";
const PROGRAM = "#!/bin/sh\necho bramble 0.2.0\n";

const STUB_CURL = `#!/bin/sh
out=
url=
while [ $# -gt 0 ]; do
	case "$1" in
	-o) out=$2; shift 2 ;;
	-*) shift ;;
	*) url=$1; shift ;;
	esac
done
echo "$url" >> "$CURL_LOG"
file="$CURL_FILES/$(basename "$url")"
[ -f "$file" ] || exit 22
if [ -n "$out" ]; then cp "$file" "$out"; else cat "$file"; fi
`;

const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A release of 0.2.0 to serve, a home to install into, and how to run the script there. */
function world(opts: { version?: string; tamper?: boolean; manifest?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "bramble-install-"));
	roots.push(root);
	const [bin, files, home, stage] = ["bin", "files", "home", "stage"].map((d) => join(root, d));
	for (const d of [bin, files, home, join(stage, "bramble-cli-0.2.0")])
		mkdirSync(d, { recursive: true });
	writeFileSync(join(stage, "bramble-cli-0.2.0/bramble"), PROGRAM, { mode: 0o755 });
	writeFileSync(join(stage, "bramble-cli-0.2.0/LICENSE"), "GPL");
	const name = `bramble-cli_0.2.0_${PLATFORM}.tar.gz`;
	execFileSync("tar", ["-czf", join(files, name), "-C", stage, "bramble-cli-0.2.0"], {
		env: { ...process.env, COPYFILE_DISABLE: "1" },
	});
	const sha = createHash("sha256")
		.update(readFileSync(join(files, name)))
		.digest("hex");
	writeFileSync(join(files, "SHA256SUMS"), `${opts.tamper ? "0".repeat(64) : sha}  ${name}\n`);
	if (opts.manifest !== false)
		writeFileSync(
			join(files, "latest.json"),
			`{\n\t"version": "${opts.version ?? "0.2.0"}",\n\t"release_url": "x",\n\t"platforms": {}\n}\n`,
		);
	writeFileSync(join(bin, "curl"), STUB_CURL);
	chmodSync(join(bin, "curl"), 0o755);
	const log = join(root, "curl.log");
	const run = (env: Record<string, string> = {}) => {
		const result = spawnSync("sh", [SCRIPT], {
			encoding: "utf8",
			env: {
				HOME: home,
				PATH: `${bin}:/usr/bin:/bin`,
				SHELL: "/bin/zsh",
				CURL_FILES: files,
				CURL_LOG: log,
				...env,
			},
		});
		return {
			...result,
			urls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
		};
	};
	return { home, run, name, bin };
}

test("installs the release's program into ~/.local/bin, from this repository only", () => {
	const { home, run, name } = world();
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	const installed = join(home, ".local/bin/bramble");
	assert.equal(readFileSync(installed, "utf8"), PROGRAM);
	assert.equal(statSync(installed).mode & 0o777, 0o755);
	assert.deepEqual(result.urls, [
		"https://raw.githubusercontent.com/bramble-sh/bramble/main/updates/cli/latest.json",
		`https://github.com/bramble-sh/bramble/releases/download/0.2.0-cli/${name}`,
		"https://github.com/bramble-sh/bramble/releases/download/0.2.0-cli/SHA256SUMS",
	]);
	assert.match(result.stdout, /Installed bramble 0\.2\.0/);
	// Not on PATH here, so it says how, for the shell in use.
	assert.match(result.stdout, /isn't on your PATH[\s\S]*~\/\.zshrc/);
	assert.deepEqual(readdirSync(join(home, ".local/bin")), ["bramble"], "nothing left beside it");
});

test("replaces an older copy in the folder chosen, and says nothing of PATH when it's on it", () => {
	const { home, run, bin } = world();
	const dir = join(home, "tools");
	mkdirSync(dir);
	writeFileSync(join(dir, "bramble"), "old", { mode: 0o755 });
	const result = run({ BRAMBLE_INSTALL_DIR: dir, PATH: `${dir}:${bin}:/usr/bin:/bin` });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(readFileSync(join(dir, "bramble"), "utf8"), PROGRAM);
	assert.deepEqual(readdirSync(dir), ["bramble"]);
	assert.doesNotMatch(result.stdout, /PATH/);
});

test("a download that doesn't match SHA256SUMS installs nothing", () => {
	const { home, run } = world({ tamper: true });
	const result = run();
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /doesn't match the release's SHA256SUMS/);
	assert.ok(!existsSync(join(home, ".local/bin/bramble")));
});

test("without a manifest, or with a version that isn't one, it stops before downloading", () => {
	for (const w of [world({ manifest: false }), world({ version: "0.2.0; rm -rf ~" })]) {
		const result = w.run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /couldn't learn the newest version/);
		assert.equal(result.urls.length, 1, "only the manifest was asked for");
		assert.ok(!existsSync(join(w.home, ".local/bin")));
	}
});
