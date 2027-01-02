// What a build is given to work with. Building runs code from npm and crates.io (install scripts,
// build scripts, proc macros), so it gets the source and nothing else that is lying in a checkout or
// in the environment of the machine that starts it.

import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseEnv } from "node:util";

/** Files that hold secrets on a maintainer's machine, by name. rsync's --exclude reads the same. */
export const SECRET_FILES = [
	".env*",
	".dev.vars*",
	"*.age",
	"*.pem",
	"*.p8",
	"*.p12",
	"*.jks",
	"*.keystore",
	"*.provisionprofile",
	"*service-account*.json",
	"*.iam.gserviceaccount.com.json",
	"bramble-502002-*.json",
];

const literal = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const secretNames = SECRET_FILES.map(
	(p) => new RegExp(`^${p.split("*").map(literal).join(".*")}$`),
);
const isSecret = (path: string) => secretNames.some((name) => name.test(basename(path)));

/** What a build makes for itself, never copied into one. */
const MADE = /^(\.git|\.claude|node_modules|target|dist|dist-.*)$/;

/** The source under `root`: what is committed, plus new files that are neither ignored nor secret. */
function sourceFiles(root: string): string[] {
	if (existsSync(join(root, ".git"))) {
		const list = (...args: string[]) =>
			execFileSync("git", ["ls-files", "-z", ...args], {
				cwd: root,
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			})
				.split("\0")
				// A repository inside this one is listed as a directory.
				.filter((path) => path && !path.endsWith("/"));
		const added = list("--others", "--exclude-standard").filter((path) => !isSecret(path));
		return [...new Set([...list("--cached"), ...added])];
	}
	// A release's own source, unpacked to be checked (verify-release.ts).
	const walk = (dir: string): string[] =>
		readdirSync(join(root, dir), { withFileTypes: true })
			.filter((entry) => !MADE.test(entry.name) && !isSecret(entry.name))
			.flatMap((entry) => {
				const path = join(dir, entry.name);
				return entry.isDirectory() ? walk(path) : [path];
			});
	return walk("");
}

/** Copy the source under `root` to `to`, replacing whatever is there. Times are kept, for cargo. */
export function copyBuildTree(root: string, to: string): void {
	rmSync(to, { recursive: true, force: true });
	mkdirSync(to, { recursive: true });
	for (const path of sourceFiles(root)) {
		const from = join(root, path);
		// Committed, and deleted here since.
		if (!lstatSync(from, { throwIfNoEntry: false })) continue;
		mkdirSync(dirname(join(to, path)), { recursive: true });
		cpSync(from, join(to, path), { preserveTimestamps: true, verbatimSymlinks: true });
	}
}

/** Keys and tokens a release can have in its environment. No compile needs one. */
const SIGNING_ENV = [
	"TAURI_SIGNING_PRIVATE_KEY",
	"TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
	"SIGSUM_SIGNING_KEY",
	"SIGSUM_RATE_LIMIT_KEY",
	"APPLE_CERTIFICATE",
	"APPLE_CERTIFICATE_PASSWORD",
	"APPLE_PASSWORD",
	"APPLE_API_KEY_PATH",
	"ASC_KEY_CONTENT",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"BRAMBLE_COMMIT_TOKEN",
	"CLI_UPDATE_KEY",
];

/** `env` for a compile or a tool from npm: no signing key, and nothing `.env.local` defines. */
export function compileEnv(root: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const local = join(root, ".env.local");
	const names = existsSync(local) ? Object.keys(parseEnv(readFileSync(local, "utf8"))) : [];
	const out = { ...env };
	for (const name of [...SIGNING_ENV, ...names]) delete out[name];
	return out;
}
