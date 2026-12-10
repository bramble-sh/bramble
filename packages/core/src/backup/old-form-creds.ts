import { sha256Hex } from "../util/hash";
import {
	type BackupTargetConfig,
	credsAreOsHeld,
	openSealedSecrets,
	type Resealed,
	sealedSecrets,
	type WrappedCreds,
} from "./config";

/**
 * The synced setting that says one target's credentials, sealed before their address went in with
 * them, were sealed again with it: `backup.resealed:<digest of that ciphertext>`. In the vault's
 * sealed settings, so nothing that writes the targets in the clear can take it back, and it reaches
 * every device in the group.
 */
export const RESEALED_KEY_PREFIX = "backup.resealed:";

export async function resealedKey(creds: WrappedCreds): Promise<string> {
	return `${RESEALED_KEY_PREFIX}${await sha256Hex(`${creds.iv}:${creds.ciphertext}`)}`;
}

/**
 * Seal again, with the address its target has now, each credential this vault's key opens that is
 * still in the form from before addresses went in with them, and refuse each such one that was
 * sealed again before: a copy put back, which may come with an address of someone else's choosing.
 * Runs under the unlocked vault, where its synced settings can be read and written; no backup takes
 * that form. A credential this key doesn't open is another vault's, and is left for it.
 */
export async function bindOldFormCreds(
	targets: BackupTargetConfig[],
	deps: {
		open(creds: WrappedCreds): Promise<string>;
		seal(plaintext: string): Promise<WrappedCreds>;
		/** Whether this vault's synced settings hold this key (see RESEALED_KEY_PREFIX). */
		resealed(key: string): boolean;
	},
): Promise<{ outcomes: Resealed; keys: string[] }> {
	const outcomes: Resealed = new Map();
	const keys: string[] = [];
	for (const t of targets) {
		if (credsAreOsHeld(t.creds)) continue;
		const from = t.creds;
		try {
			const open = openSealedSecrets(await deps.open(from), t);
			if (!open.legacy) continue;
			const key = await resealedKey(from);
			if (deps.resealed(key)) {
				outcomes.set(t.id, { from });
				continue;
			}
			outcomes.set(t.id, { from, to: await deps.seal(sealedSecrets(open.secrets, t)) });
			keys.push(key);
		} catch {
			// Another vault's key, or a credential that won't open: nothing to bind here.
		}
	}
	return { outcomes, keys };
}
