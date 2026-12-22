#!/usr/bin/env node
// Add a release's signed RPMs to the RPM repository (apt.bramble.sh/rpm), sign its index,
// and publish it to R2. dnf and zypper read it through clients/desktop/rpm/bramble.repo.
//
// Usage:
//   pnpm run publish:dnf --release 0.26.0-desktop   that GitHub release's RPMs
//   pnpm run publish:dnf --release 0.1.0-cli        the command-line app's (bramble-cli)
//   pnpm run publish:dnf                             dist-linux/rpm/*.rpm, signed by sign-rpm.ts
//   pnpm run publish:dnf --dry-run                   everything except the upload
//
// Run by apt-release.yml right after the APT index, with the same key and the same approval.
//
// What dnf trusts is the same chain apt does: repomd.xml is signed, it holds the checksum of the
// primary index, and that holds the checksum of each package. Each RPM is signed as well
// (desktop-release.yml's rpm job), and this refuses to index one that is not, because the .repo
// file turns gpgcheck on and an unsigned package in the index is one nobody can install.
//
// See docs/apt-releases.md, "The RPM repository".
import { execFileSync, spawnSync } from "node:child_process";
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
import { gunzipSync } from "node:zlib";
import { app1 } from "./app1.ts";
import { REPOSITORY_RELEASE } from "./apt-index.ts";
import { primaryPackages, repomdData } from "./dnf-index.ts";
import { importEnvGpgKey } from "./gpg-env-key.ts";
import { BUCKET, LIVE, purgeEdge, RCLONE, rcloneEnv } from "./r2.ts";
import { hasGoodSignature } from "./rpm-signing.ts";
import { notifyYubiKeyTouch } from "./yubikey-notify.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RPMS = join(ROOT, "dist-linux/rpm");
/** The repository as it will be published, rebuilt from scratch on every run. */
const REPO = join(ROOT, "dist-linux/rpm-repo");
const PACKAGES = join(REPO, "packages");
const REPODATA = join(REPO, "repodata");
const keyring = join(ROOT, "clients/desktop/apt/bramble-keyring.asc");
const repoFile = join(ROOT, "clients/desktop/rpm/bramble.repo");

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const release = argv.includes("--release") ? argv[argv.indexOf("--release") + 1] : undefined;

const fail = (message: string): never => {
	console.error(message);
	process.exit(1);
};

const has = (bin: string): boolean => {
	try {
		execFileSync("which", [bin], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
};

for (const bin of ["createrepo_c", "rpmkeys", "gpg", "gpgv", "rclone"]) {
	if (!has(bin)) fail(`${bin} not found; see docs/apt-releases.md, "The RPM repository"`);
}

const gpgKey =
	process.env.BRAMBLE_APT_GPG_KEY ??
	fail("BRAMBLE_APT_GPG_KEY is not set: the fingerprint of the repository signing key.");
// The key from the environment is how CI signs; locally the YubiKey does, as for publish:apt.
const passphraseFile = importEnvGpgKey(gpgKey);

const work = mkdtempSync(join(tmpdir(), "bramble-dnf-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const gpgKeyring = join(work, "keyring.gpg");
execFileSync("gpg", ["--batch", "--yes", "--dearmor", "-o", gpgKeyring, keyring]);
const rpmdb = join(work, "rpmdb");
mkdirSync(rpmdb);
execFileSync("rpmkeys", ["--dbpath", rpmdb, "--import", keyring]);

// Exactly that release's packages: the directory is cleared first, so an .rpm left over from a
// local build of some other version cannot ride along into the index.
if (release) {
	if (!REPOSITORY_RELEASE.test(release))
		fail("--release takes a desktop or cli tag, e.g. 0.9.0-desktop or 0.1.0-cli");
	rmSync(RPMS, { recursive: true, force: true });
	mkdirSync(RPMS, { recursive: true });
	execFileSync(
		"gh",
		[
			"release",
			"download",
			release,
			"--repo",
			"bramble-sh/bramble",
			"--pattern",
			"*.rpm",
			"--dir",
			RPMS,
		],
		{ stdio: "inherit" },
	);
}
const added = existsSync(RPMS) ? readdirSync(RPMS).filter((f) => f.endsWith(".rpm")) : [];
if (added.length === 0) fail(`no .rpm in ${RPMS}`);

rmSync(REPO, { recursive: true, force: true });
mkdirSync(PACKAGES, { recursive: true });

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const fetchBytes = async (url: string): Promise<Buffer | null> => {
	const res = await fetch(url);
	if (res.status === 404) return null;
	if (!res.ok) fail(`${url}: ${res.status}`);
	return Buffer.from(await res.arrayBuffer());
};

/**
 * Refill from the live repository, because the upload is an `rclone sync`: built from this
 * release alone, it would publish an index of one release and delete every older package. Through
 * the chain dnf itself trusts, so a tampered file stops the run instead of being re-signed:
 * repomd.xml signed by a key in the committed keyring, the primary index hashed in repomd.xml, each
 * package hashed in the primary index.
 */
async function refillFromLive(): Promise<number> {
	const repomd = await fetchBytes(`${LIVE}/rpm/repodata/repomd.xml`);
	if (!repomd) {
		console.log("nothing published yet, so nothing to carry over");
		return 0;
	}
	const signature =
		(await fetchBytes(`${LIVE}/rpm/repodata/repomd.xml.asc`)) ??
		fail(`${LIVE}/rpm/repodata/repomd.xml has no signature.`);
	writeFileSync(join(work, "repomd.xml"), repomd);
	writeFileSync(join(work, "repomd.xml.asc"), signature);
	verifySignature(join(work, "repomd.xml"), `${LIVE}/rpm/repodata/repomd.xml`);

	const primary = repomdData(repomd.toString("utf8"), "primary");
	if (!primary.path.endsWith(".gz")) fail(`${primary.path}: expected a gzip index.`);
	const index = await fetchBytes(`${LIVE}/rpm/${primary.path}`);
	if (!index || sha256(index) !== primary.sha256)
		fail(`${primary.path} does not match repomd.xml.`);
	const packages = primaryPackages(gunzipSync(index).toString("utf8"));
	for (const pkg of packages) {
		const rpm = await fetchBytes(`${LIVE}/rpm/${pkg.path}`);
		if (!rpm || sha256(rpm) !== pkg.sha256) fail(`${pkg.path} does not match the primary index.`);
		writeFileSync(join(PACKAGES, basename(pkg.path)), rpm);
	}
	return packages.length;
}

/** gpgv against the committed keyring, which is what `keys.asc` serves to dnf and zypper. */
function verifySignature(file: string, label: string): void {
	const check = spawnSync("gpgv", ["--keyring", gpgKeyring, `${file}.asc`, file], {
		encoding: "utf8",
	});
	if (check.status !== 0)
		fail(`${label} does not verify against ${basename(keyring)}:\n${check.stderr}`);
}

const carried = await refillFromLive();
console.log(`carrying over ${carried} package(s) already published…`);
for (const name of added) {
	console.log(`adding ${name}…`);
	// Replaced if the same version is published again, so a half-failed release can be re-run.
	copyFileSync(join(RPMS, name), join(PACKAGES, name));
}

// Every package, the carried-over ones too. rpm exits 0 for a package with no signature at all,
// so only its output proves one (see hasGoodSignature).
for (const name of readdirSync(PACKAGES)) {
	const check = spawnSync("rpmkeys", ["--dbpath", rpmdb, "--checksig", join(PACKAGES, name)], {
		encoding: "utf8",
	});
	if (check.status !== 0 || !hasGoodSignature(check.stdout))
		fail(
			`${name} is not signed by a key in ${basename(keyring)}:\n${check.stdout}${check.stderr}` +
				"A --local release ships its RPMs unsigned; publish one built by desktop-release.yml or cli-release.yml.",
		);
}

// gzip rather than createrepo_c's newer zstd default, so the refill above and older zypper both
// read it. No sqlite databases: neither dnf nor zypper uses them.
execFileSync("createrepo_c", ["--no-database", "--general-compress-type=gz", REPO], {
	stdio: ["ignore", "ignore", "inherit"],
});

const repomd = join(REPODATA, "repomd.xml");
if (!passphraseFile) notifyYubiKeyTouch("sign the RPM repository index");
execFileSync(
	"gpg",
	[
		"--batch",
		"--yes",
		...(passphraseFile ? ["--pinentry-mode", "loopback", "--passphrase-file", passphraseFile] : []),
		"--local-user",
		gpgKey,
		"--armor",
		"--detach-sign",
		"--output",
		`${repomd}.asc`,
		repomd,
	],
	{ stdio: "inherit" },
);
// Checked, not trusted: an index signed by a key users do not have is a repository nobody can
// refresh, and dnf reports it as a bad signature long after the fact.
verifySignature(repomd, "the new repomd.xml");
copyFileSync(repoFile, join(REPO, "bramble.repo"));

const indexed = primaryPackages(
	gunzipSync(
		readFileSync(join(REPO, repomdData(readFileSync(repomd, "utf8"), "primary").path)),
	).toString("utf8"),
);
console.log(`\nindexed ${indexed.length} package(s) in ${REPO}`);
if (dryRun) {
	console.log("--dry-run: not uploading.");
	process.exit(0);
}

try {
	Object.assign(process.env, rcloneEnv(process.env));
} catch (e) {
	fail((e as Error).message);
}
const remote = `r2:${BUCKET}/rpm`;
const rclone = (args: string[]) =>
	execFileSync("rclone", [...args, ...RCLONE], { stdio: "inherit" });
const noCache = ["--header-upload", "Cache-Control: no-cache"];

// Packages, then the hashed index files, then repomd.xml, so nothing is named before it is there.
// The old index files are deleted only after repomd.xml stops naming them.
console.log("uploading packages…");
rclone(["sync", PACKAGES, `${remote}/packages`]);
console.log("uploading the index…");
rclone(["copy", REPODATA, `${remote}/repodata`, "--exclude", "repomd.xml*"]);
for (const file of ["repomd.xml", "repomd.xml.asc"]) {
	rclone(["copyto", join(REPODATA, file), `${remote}/repodata/${file}`, ...noCache]);
}
rclone(["sync", REPODATA, `${remote}/repodata`]);
rclone(["copyto", join(REPO, "bramble.repo"), `${remote}/bramble.repo`, ...noCache]);
// app1 too, once it's configured, in the same order.
const server = app1(process.env);
if (server) {
	console.log("copying to app1…");
	server.sync(PACKAGES, "rpm/packages", { remove: true });
	server.sync(REPODATA, "rpm/repodata", { exclude: ["repomd.xml*"] });
	for (const file of ["repomd.xml", "repomd.xml.asc"])
		server.put(join(REPODATA, file), `rpm/repodata/${file}`);
	server.sync(REPODATA, "rpm/repodata", { remove: true });
	server.put(join(REPO, "bramble.repo"), "rpm/bramble.repo");
	server.done();
}

await purgeEdge([
	...added.map((name) => `${LIVE}/rpm/packages/${name}`),
	`${LIVE}/rpm/repodata/repomd.xml`,
	`${LIVE}/rpm/repodata/repomd.xml.asc`,
	`${LIVE}/rpm/bramble.repo`,
]);

console.log("\ndone. Verify with:  node scripts/verify-dnf-repository.ts");
