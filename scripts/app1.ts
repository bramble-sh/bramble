// apt.bramble.sh on app1, the server it moves to from R2 (bramble-infra, docs/stack.md): the same
// tree, copied with rsync over a key that can only write under /srv/www/apt (rrsync). With
// APP1_HOST and the key (APP1_APT_KEY, its contents, or APP1_APT_KEY_FILE) and app1's host key
// (APP1_KNOWN_HOSTS, a known_hosts line), publish-apt.ts and publish-dnf.ts copy there too, right
// after R2 and in the same order; without them, only R2 is written. What apt and dnf trust is the
// signature, made before either copy, so this key can't put anything in front of a user either.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface App1 {
	/** `rsync` from `local/` to `remote/` under /srv/www/apt; `remove` deletes what local lacks. */
	sync(local: string, remote: string, opts?: { remove?: boolean; exclude?: string[] }): void;
	/** One file to `remote` under /srv/www/apt, which must keep its name. */
	put(local: string, remote: string): void;
	done(): void;
}

/**
 * Where `put` sends a file: into its folder, not to its name. rrsync (rsync 3.5) holds a named
 * destination open and hands rsync that, so a file already there can't be replaced ("could not
 * make way for new regular file"). So the file keeps its name.
 */
export function putTarget(local: string, remote: string): string {
	if (basename(local) !== basename(remote))
		throw new Error(`app1: ${local} must keep its name at ${remote}`);
	return `${dirname(remote)}/`;
}

export function app1(env: NodeJS.ProcessEnv): App1 | null {
	const { APP1_HOST, APP1_APT_KEY, APP1_APT_KEY_FILE, APP1_KNOWN_HOSTS } = env;
	if (!APP1_HOST || !(APP1_APT_KEY || APP1_APT_KEY_FILE)) return null;
	if (!APP1_KNOWN_HOSTS) throw new Error("APP1_KNOWN_HOSTS must be set with APP1_HOST");
	const dir = mkdtempSync(join(tmpdir(), "bramble-app1-"));
	const known = join(dir, "known_hosts");
	writeFileSync(known, `${APP1_KNOWN_HOSTS.trim()}\n`);
	let key = APP1_APT_KEY_FILE ?? "";
	if (APP1_APT_KEY) {
		key = join(dir, "key");
		writeFileSync(key, `${APP1_APT_KEY.trim()}\n`, { mode: 0o600 });
	}
	const ssh = `ssh -i ${key} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${known}`;
	const rsync = (args: string[]) =>
		execFileSync("rsync", ["-rlt", "--checksum", "-e", ssh, ...args], { stdio: "inherit" });
	return {
		sync(local, remote, opts = {}) {
			rsync([
				...(opts.remove ? ["--delete-after"] : []),
				...(opts.exclude ?? []).flatMap((p) => ["--exclude", p]),
				`${local}/`,
				`deploy@${APP1_HOST}:${remote}/`,
			]);
		},
		put(local, remote) {
			rsync([local, `deploy@${APP1_HOST}:${putTarget(local, remote)}`]);
		},
		done() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
