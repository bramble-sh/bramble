// The command-line app's update manifest and the update key's signatures in it (docs/cli.md,
// "Install and updates"). The release writes the manifest as a release asset, update.json, and
// commits the same bytes to updates/cli/latest.json once the release is public; `bramble update`
// checks every one of these fields (clients/cli/src-rust/src/update/verify.rs).

import {
	createHash,
	createPrivateKey,
	createPublicKey,
	type KeyObject,
	sign,
	verify,
} from "node:crypto";
import { packageNames } from "./cli-packages.ts";

export const CLI_UPDATE_KEYS = "clients/cli/src-rust/update-keys.txt";
/** The Sigsum leaf keys `bramble update` checks proofs against: the desktop app's list. */
export const SIGSUM_KEYS = "clients/desktop/src-tauri/sigsum-keys.txt";
export const CLI_MANIFEST = "updates/cli/latest.json";
/** The manifest's name on the release. */
export const CLI_UPDATE_ASSET = "update.json";
const REPO = "bramble-sh/bramble";

/** The manifest's platform names, and the tarball each is. */
export const CLI_PLATFORMS = {
	"macos-universal": { os: "macos", arch: "universal" },
	"linux-amd64": { os: "linux", arch: "amd64" },
	"linux-arm64": { os: "linux", arch: "arm64" },
} as const;
export type CliPlatform = keyof typeof CLI_PLATFORMS;

export type CliBuild = {
	url: string;
	sha256: string;
	size: number;
	signature: string;
	sigsum_proof: string;
};
export type CliManifest = {
	version: string;
	release_url: string;
	platforms: Record<CliPlatform, CliBuild>;
};

/** What the update key signs. The binary builds the same text (`statement` in verify.rs). */
export function cliUpdateStatement(version: string, platform: string, sha256: string): string {
	return `bramble-cli update\n${version}\n${platform}\n${sha256}\n`;
}

/** The hex keys in a key list (update-keys.txt, sigsum-keys.txt): the first word of every line
 * that isn't a comment. */
export function updateKeys(list: string): string[] {
	return list
		.split("\n")
		.filter((line) => !line.startsWith("#"))
		.map((line) => line.trim().split(/\s+/)[0] ?? "")
		.filter(Boolean);
}

// An Ed25519 public key's DER (SubjectPublicKeyInfo) is this, then the 32 raw bytes.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The raw 32-byte public key, in hex, of a private or public Ed25519 key. */
export function publicHex(key: KeyObject): string {
	const pub = key.type === "private" ? createPublicKey(key) : key;
	const der = pub.export({ type: "spki", format: "der" });
	return der.subarray(SPKI_PREFIX.length).toString("hex");
}

/** A private key from the PEM `CLI_UPDATE_KEY` holds. */
export function updateKey(pem: string): KeyObject {
	const key = createPrivateKey(pem);
	if (key.asymmetricKeyType !== "ed25519") throw new Error("the update key isn't an Ed25519 key");
	return key;
}

export function signStatement(key: KeyObject, statement: string): string {
	return sign(null, Buffer.from(statement), key).toString("hex");
}

function verifies(publicKeyHex: string, statement: string, signature: string): boolean {
	const key = createPublicKey({
		key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]),
		format: "der",
		type: "spki",
	});
	return verify(null, Buffer.from(statement), key, Buffer.from(signature, "hex"));
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** The SHA-256, in hex, of the key a Sigsum proof's leaf is signed with (`leaf=<hash> <sig>`). */
export function proofKeyHash(proof: string): string | undefined {
	return /^leaf=([0-9a-f]{64}) /m.exec(proof)?.[1];
}

/** Each platform's tarball name for `version`. */
export function cliTarballs(version: string): Record<CliPlatform, string> {
	const out = {} as Record<CliPlatform, string>;
	for (const [platform, { os, arch }] of Object.entries(CLI_PLATFORMS))
		out[platform as CliPlatform] = packageNames(version, os, arch).tarball;
	return out;
}

/** The manifest for `version`, from each tarball's bytes and its Sigsum proof ("" on a dry run). */
export function cliManifest(
	version: string,
	tarballs: Record<CliPlatform, Buffer>,
	proofs: Record<CliPlatform, string>,
	key: KeyObject,
): CliManifest {
	const names = cliTarballs(version);
	const platforms = {} as Record<CliPlatform, CliBuild>;
	for (const platform of Object.keys(CLI_PLATFORMS) as CliPlatform[]) {
		const bytes = tarballs[platform];
		const hash = sha256(bytes);
		platforms[platform] = {
			url: `https://github.com/${REPO}/releases/download/${version}-cli/${names[platform]}`,
			sha256: hash,
			size: bytes.length,
			signature: signStatement(key, cliUpdateStatement(version, platform, hash)),
			sigsum_proof: proofs[platform],
		};
	}
	return {
		version,
		release_url: `https://github.com/${REPO}/releases/tag/${version}-cli`,
		platforms,
	};
}

/** As the repository formats JSON: tabs, and a newline at the end. */
export function manifestText(manifest: CliManifest): string {
	return `${JSON.stringify(manifest, null, "\t")}\n`;
}

/**
 * What's wrong with `manifest` as the release `version` of `file`'s tarballs, under the keys in
 * update-keys.txt: what `bramble update` would refuse, bar the Sigsum proof's inclusion and
 * witnesses, which the log's own tooling checked. With `logKeys` (sigsum-keys.txt; left out on a
 * dry run, which logs nothing), each proof must be the tarball's `.proof` file and signed with one
 * of them, or every install would refuse the update.
 */
export function cliManifestProblems(
	manifest: CliManifest,
	version: string,
	file: (name: string) => Buffer | undefined,
	keys: string[],
	logKeys?: string[],
): string[] {
	const problems: string[] = [];
	if (manifest.version !== version) problems.push(`it is for ${manifest.version}`);
	const names = cliTarballs(version);
	for (const platform of Object.keys(CLI_PLATFORMS) as CliPlatform[]) {
		const build = manifest.platforms?.[platform];
		const name = names[platform];
		const bytes = file(name);
		if (!build) {
			problems.push(`${platform}: missing`);
			continue;
		}
		if (!bytes) {
			problems.push(`${platform}: no ${name}`);
			continue;
		}
		const url = `https://github.com/${REPO}/releases/download/${version}-cli/${name}`;
		if (build.url !== url) problems.push(`${platform}: url is ${build.url}`);
		if (build.sha256 !== sha256(bytes) || build.size !== bytes.length)
			problems.push(`${platform}: checksum or size don't match ${name}`);
		const statement = cliUpdateStatement(version, platform, sha256(bytes));
		if (!keys.some((k) => verifies(k, statement, build.signature)))
			problems.push(`${platform}: not signed by a key in ${CLI_UPDATE_KEYS}`);
		if (!logKeys) continue;
		if (build.sigsum_proof !== file(`${name}.proof`)?.toString("utf8"))
			problems.push(`${platform}: its Sigsum proof isn't ${name}.proof`);
		const signer = proofKeyHash(build.sigsum_proof);
		if (!signer || !logKeys.some((k) => sha256(Buffer.from(k, "hex")) === signer))
			problems.push(`${platform}: its Sigsum proof isn't signed with a key in ${SIGSUM_KEYS}`);
	}
	return problems;
}
