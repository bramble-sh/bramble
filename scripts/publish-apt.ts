#!/usr/bin/env node
// Add a built .deb to the APT repository, sign the index, and publish it to R2.
//
// Usage:
//   pnpm run publish:apt                          add dist-linux/deb/*.deb, sign, upload
//   pnpm run publish:apt --release 0.9.0-desktop --debs "<sha256> <sha256>"
//                                                 the same, with that GitHub release's .debs
//   pnpm run publish:apt --release 0.1.0-cli ...  the command-line app's (bramble-cli)
//   pnpm run publish:apt --dry-run                do everything except the upload
//
// --release is for a release cut from GitHub (docs/ci-releases.md), the desktop app's or the
// command-line app's, which builds the packages on runners: this machine then has none, and the
// release is where they are. Each adds its packages beside everything already published. --debs is
// the checksum of each .deb as it was built, which the release's run hands over and shows in its
// summary: only those files are taken.
//
// This runs on the HOST, not in the Linux build container, and that split is not arbitrary: the
// repository's GPG key lives on a YubiKey, and Docker Desktop on macOS cannot pass a USB device
// through to a container. So the container builds artifacts (scripts/build-linux.ts) and this
// signs and publishes them. `aptly` and `rclone` are both available on macOS and Linux, so the
// only thing that has to be Linux is the build itself.
//
// What apt actually trusts is the signature on `Release`, not the packages: a .deb is verified by
// its checksum in `Packages`, which is covered by `Release`, which is signed. So this step is the
// integrity of the whole channel, and it is the reason the key is gated by a touch.
//
// See docs/release-signing.md, "Linux APT repository".

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app1 } from "./app1.ts";
import {
	indexHashes,
	packageFiles,
	poolPath,
	publishArgs,
	REPO,
	REPOSITORY_RELEASE,
	SUITE,
} from "./apt-index.ts";
import { importEnvGpgKey } from "./gpg-env-key.ts";
import { BUCKET, LIVE, purgeEdge, RCLONE, rcloneEnv } from "./r2.ts";
import { notifyYubiKeyTouch } from "./yubikey-notify.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEBS = join(ROOT, "dist-linux/deb");
/** The keyring users verify against; see the check before the upload. */
const keyring = join(ROOT, "clients/desktop/apt/bramble-keyring.asc");
/** The sources snippet users install; its Architectures are what the index must serve. */
const sources = join(ROOT, "clients/desktop/apt/bramble.sources");

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const release = argv.includes("--release") ? argv[argv.indexOf("--release") + 1] : undefined;
const built = argv.includes("--debs") ? argv[argv.indexOf("--debs") + 1] : undefined;

const fail = (message: string): never => {
	console.error(message);
	process.exit(1);
};

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const has = (bin: string): boolean => {
	try {
		execFileSync("which", [bin], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
};

/** `capture` keeps stderr, so a failure can be explained rather than only echoed. */
function aptly(argv: string[], opts: { quiet?: boolean; capture?: boolean } = {}): string {
	const out = execFileSync("aptly", argv, {
		encoding: "utf8",
		stdio:
			opts.quiet || opts.capture ? ["inherit", "pipe", "pipe"] : ["inherit", "pipe", "inherit"],
	});
	if (opts.capture && out.trim()) console.log(out.trimEnd());
	return out;
}

for (const bin of ["aptly", "gpg", "gpgv", "rclone"]) {
	if (!has(bin)) fail(`${bin} not found; see docs/release-signing.md`);
}

const gpgKey = process.env.BRAMBLE_APT_GPG_KEY;
if (!gpgKey) {
	fail(
		"BRAMBLE_APT_GPG_KEY is not set: the fingerprint or uid of the repository signing key.\n" +
			"Put it in .env.local. See docs/release-signing.md.",
	);
}
const signer = gpgKey.replace(/\s/g, "").toUpperCase();

const arches = (text: string, label: string) =>
	text
		.match(/^Architectures: (.+)$/m)?.[1]
		.trim()
		.split(/\s+/)
		.sort() ?? fail(`no Architectures line in ${label}`);
const claimed = arches(readFileSync(sources, "utf8"), sources);

// The key from the environment instead of the card is how CI signs (.github/workflows/
// apt-release.yml). Locally the variable is not set and the YubiKey signs as before.
const passphraseFile = importEnvGpgKey(gpgKey);

// Exactly that release's packages: the directory is cleared first, so a .deb left over from a
// local build of some other version cannot ride along into the index.
if (release) {
	if (!REPOSITORY_RELEASE.test(release))
		fail("--release takes a desktop or cli tag, e.g. 0.9.0-desktop or 0.1.0-cli");
	if (!built) fail("--release needs --debs, the checksums in the summary of the release's run");
	rmSync(DEBS, { recursive: true, force: true });
	mkdirSync(DEBS, { recursive: true });
	execFileSync(
		"gh",
		[
			"release",
			"download",
			release,
			"--repo",
			"bramble-sh/bramble",
			"--pattern",
			"*.deb",
			"--dir",
			DEBS,
		],
		{ stdio: "inherit" },
	);
}

if (!existsSync(DEBS)) fail(`no packages at ${DEBS}. Run \`pnpm run build:linux\` first.`);
const packages = readdirSync(DEBS).filter((f) => f.endsWith(".deb"));
if (packages.length === 0) fail(`no .deb in ${DEBS}. Run \`pnpm run build:linux\` first.`);
if (release) {
	const wanted = new Set(built?.split(/\s+/).filter(Boolean));
	for (const deb of packages)
		if (!wanted.delete(sha256(readFileSync(join(DEBS, deb)))))
			fail(`${deb} on ${release} isn't a file its build made. Nothing was signed.`);
	if (wanted.size > 0)
		fail(`${release} lacks a .deb its build made (${[...wanted].join(", ")}). Nothing was signed.`);
}

// Created on first use rather than by a separate setup step, so a fresh clone (or a new machine)
// needs nothing typed beyond the key.
const repos = aptly(["repo", "list", "-raw"], { quiet: true });
if (!repos.split("\n").some((line) => line.trim() === REPO)) {
	console.log(`creating the aptly repo "${REPO}"…`);
	aptly(["repo", "create", `-distribution=${SUITE}`, "-component=main", REPO]);
	await seedFromLive();
}

/**
 * A new aptly repo knows nothing of what is already published, and the upload below is an
 * `rclone sync`: left as it is, this would publish an index of one release and delete every older
 * package from the bucket. So a new repo (a CI runner, or any fresh machine) is first refilled from
 * the live repository, through the chain apt itself trusts: InRelease signed by a key in the
 * committed keyring, each Packages file hashed in InRelease, each .deb hashed in Packages. Anything
 * that fails a link stops the run, so a tampered file is never re-signed.
 */
async function seedFromLive(): Promise<void> {
	const fetchBytes = async (url: string): Promise<Buffer | null> => {
		const res = await fetch(url);
		if (res.status === 404) return null;
		if (!res.ok) fail(`${url}: ${res.status}`);
		return Buffer.from(await res.arrayBuffer());
	};
	const inRelease = await fetchBytes(`${LIVE}/dists/${SUITE}/InRelease`);
	if (!inRelease) {
		console.log("nothing published yet, so nothing to carry over");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "bramble-apt-seed-"));
	const debs = join(dir, "debs");
	mkdirSync(debs);
	writeFileSync(join(dir, "InRelease"), inRelease);
	execFileSync("gpg", ["--batch", "--yes", "--dearmor", "-o", join(dir, "keyring.gpg"), keyring]);
	try {
		execFileSync("gpgv", ["--keyring", join(dir, "keyring.gpg"), join(dir, "InRelease")], {
			stdio: ["ignore", "ignore", "pipe"],
		});
	} catch {
		fail(`${LIVE}/dists/${SUITE}/InRelease does not verify against ${basename(keyring)}.`);
	}
	const hashes = indexHashes(inRelease.toString("utf8"));
	let carried = 0;
	for (const arch of claimed) {
		const path = `main/binary-${arch}/Packages`;
		const index = await fetchBytes(`${LIVE}/dists/${SUITE}/${path}`);
		if (!index || sha256(index) !== hashes.get(path)) fail(`${path} does not match InRelease.`);
		for (const pkg of packageFiles(index.toString("utf8"))) {
			const deb = await fetchBytes(`${LIVE}/${pkg.path}`);
			if (!deb || sha256(deb) !== pkg.sha256) fail(`${pkg.path} does not match ${path}.`);
			writeFileSync(join(debs, basename(pkg.path)), deb);
			carried++;
		}
	}
	console.log(`carrying over ${carried} package(s) already published…`);
	if (carried > 0) aptly(["repo", "add", REPO, debs]);
	rmSync(dir, { recursive: true, force: true });
}

for (const deb of packages) {
	console.log(`adding ${deb}…`);
	// -force-replace so re-publishing the same version after a failed run is not an error; version
	// numbers come from tauri.conf.json, and a release that half-failed should be re-runnable.
	aptly(["repo", "add", "-force-replace", REPO, join(DEBS, deb)]);
}

// aptly can sign with its own Go OpenPGP implementation instead of shelling out to gpg, and that
// one cannot talk to a smartcard: it would report a missing secret key for a key that is plainly
// there, because the secret half is on the token. Checked rather than assumed, since the default
// has changed between aptly versions.
const config = JSON.parse(execFileSync("aptly", ["config", "show"], { encoding: "utf8" }));
if (config.gpgProvider && config.gpgProvider !== "gpg") {
	fail(
		`aptly is configured with gpgProvider "${config.gpgProvider}", which cannot use a key on a\n` +
			'YubiKey. Set "gpgProvider": "gpg" in ~/.aptly.conf.',
	);
}

// The touch is here, and only here. Everything above is public metadata.
if (!passphraseFile) notifyYubiKeyTouch("sign the APT repository index");
const published = aptly(["publish", "list", "-raw"], { quiet: true });
const already = published.split("\n").some((line) => line.trim().startsWith(`. ${SUITE}`));
// Flag order and -batch: see publishArgs.
try {
	aptly(publishArgs({ published: already, gpgKey, passphraseFile }), { capture: true });
} catch (e) {
	// stderr is captured for this call (see `capture` below) precisely so the hint can be
	// conditional. Printed first, because swallowing aptly's own message would be worse than the
	// missing hint.
	const stderr = String((e as { stderr?: Buffer | string }).stderr ?? "");
	if (stderr) console.error(stderr.trimEnd());
	// aptly refuses to replace a published file whose bytes differ under the same name, which is
	// the right instinct: a version someone already installed must not change underneath them. It
	// only comes up when re-publishing an unbumped version, which is a testing move.
	if (stderr.includes("file already exists and is different")) {
		console.error(
			`\nThat version has been published before with different bytes. Bump the version for a\n` +
				`real release, or for a test:  aptly publish drop ${SUITE} && pnpm run publish:apt`,
		);
	}
	if (stderr.includes("Timeout")) {
		// Three different causes, one message from gpg. Ordered by how often each turned out to be
		// the real one while this was being built.
		console.error(
			"\ngpg timed out waiting for the card. In order of likelihood:\n" +
				"  1. The YubiKey is not plugged in.       check: ykman list\n" +
				"  2. A PIN dialog is open behind a window. check: pgrep -a pinentry\n" +
				"  3. It is blinking for a touch. `publish update` signs Release.gpg and InRelease\n" +
				"     separately, so it wants TWO.",
		);
	}
	process.exit(1);
}

const rootDir = config.rootDir;
if (!rootDir) fail("could not read aptly's rootDir from `aptly config show`.");
const publishedDir = join(rootDir.replace("~", process.env.HOME ?? "~"), "public");

// The keyring users verify against, committed rather than exported from whatever signed, because
// it has to be able to hold MORE than the current key: a key that only ever reaches users at the
// moment it starts signing cannot be rotated without breaking every installation. The same file
// ships inside the .deb (bundle.linux.deb.files), so a new key added here reaches existing users
// through a normal upgrade, ahead of ever being used. See docs/apt-releases.md.
//
// Checked, not trusted: the key that just signed the index must be in it, or this publishes a
// repository nobody can verify, and the failure reads to a user as a network problem ("the
// following signatures were invalid") rather than as a mismatch here.
const fingerprints = execFileSync("gpg", ["--show-keys", "--with-colons", keyring], {
	encoding: "utf8",
})
	.split("\n")
	.filter((line) => line.startsWith("fpr:"))
	.map((line) => line.split(":")[9] ?? "");
if (!fingerprints.some((fpr) => fpr.endsWith(signer)))
	fail(
		`${basename(keyring)} does not contain the key that signed the index (${gpgKey}).\n` +
			"Nothing was uploaded. Add it:\n" +
			`  gpg --armor --export ${gpgKey} >> clients/desktop/apt/bramble-keyring.asc`,
	);
copyFileSync(keyring, join(publishedDir, "keys.asc"));
// The snippet users install, and the one thing here that is not derived from the repository, so
// it is checked against it. apt skips a repository whose Architectures do not claim the machine's
// own, silently: the arm64 packages were published and indexed for two releases while every arm64
// user saw an empty repository, because this line said amd64.
const publishedRelease = join(publishedDir, "dists", SUITE, "Release");
const actual = arches(readFileSync(publishedRelease, "utf8"), publishedRelease);
if (claimed.join(" ") !== actual.join(" "))
	fail(
		`bramble.sources claims "${claimed.join(" ")}" but the index publishes "${actual.join(" ")}".\n` +
			"Nothing was uploaded. Fix Architectures in clients/desktop/apt/bramble.sources.",
	);
copyFileSync(sources, join(publishedDir, "bramble.sources"));

console.log(`\npublished tree: ${publishedDir}`);
if (dryRun) {
	console.log("--dry-run: not uploading.");
	process.exit(0);
}

try {
	Object.assign(process.env, rcloneEnv(process.env));
} catch (e) {
	fail((e as Error).message);
}

// The index last. rclone walks alphabetically, so `dists/` would otherwise be live before the
// `pool/` files it points at, and an apt run in that window 404s on a package it was just told
// about. Two passes, packages first, is the whole fix.
console.log("uploading packages…");
execFileSync("rclone", ["sync", join(publishedDir, "pool"), `r2:${BUCKET}/pool`, ...RCLONE], {
	stdio: "inherit",
});
console.log("uploading the index…");
execFileSync("rclone", ["sync", join(publishedDir, "dists"), `r2:${BUCKET}/dists`, ...RCLONE], {
	stdio: "inherit",
});
// The key and the sources snippet, which are what a new user fetches before anything else.
for (const file of ["keys.asc", "bramble.sources"]) {
	execFileSync("rclone", ["copyto", join(publishedDir, file), `r2:${BUCKET}/${file}`, ...RCLONE], {
		stdio: "inherit",
	});
}
// app1 too, once it's configured, in the same order.
const server = app1(process.env);
if (server) {
	console.log("copying to app1…");
	server.sync(join(publishedDir, "pool"), "pool", { remove: true });
	server.sync(join(publishedDir, "dists"), "dists", { remove: true });
	for (const file of ["keys.asc", "bramble.sources"]) server.put(join(publishedDir, file), file);
	server.done();
}

await purgeEdge(packages.map((deb) => `https://apt.bramble.sh/${poolPath(deb)}`));

console.log("\ndone. Verify with:");
console.log("  curl -fsSL https://apt.bramble.sh/dists/stable/InRelease | gpg --verify -");
