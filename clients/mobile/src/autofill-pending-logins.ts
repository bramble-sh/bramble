import { registerPlugin } from "@capacitor/core";
import type { PendingNewLogin } from "@core/index";
import { cryptoFor } from "./adapters/crypto";
import type { EncryptedRecord } from "./encrypted-handoff";

interface PendingLoginsPlugin {
	/** iOS turns what was sealed while `vaultId` was locked into records of its VEK first. */
	peekPendingLogins(o: { vaultId: string }): Promise<{ pending: EncryptedRecord[] }>;
	removePendingLogins(o: { ivs: string[] }): Promise<void>;
}
const Bridge = registerPlugin<PendingLoginsPlugin>("AutofillBridge");

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

/**
 * The logins the autofill extension queued (made in its picker, or saved from a form), decrypted
 * with `vaultId`'s VEK. Unlike the other handoffs nothing is cleared here: each password is
 * already on a site, so a record stays queued until it is in the vault. One another vault sealed is
 * left for it; one that decrypts to nothing usable is removed, since no vault could ever save it.
 */
export async function peekPendingLogins(vaultId: string): Promise<PendingNewLogin[]> {
	const crypto = cryptoFor(vaultId);
	const pending = (await Bridge.peekPendingLogins({ vaultId }).catch(() => null))?.pending ?? [];
	const out: PendingNewLogin[] = [];
	const unusable: string[] = [];
	for (const record of pending) {
		let plaintext: string;
		try {
			plaintext = await crypto.decryptWithVek(record.iv, record.ciphertext);
		} catch {
			continue;
		}
		try {
			const d = JSON.parse(plaintext) as Record<string, unknown> | null;
			const password = str(d?.password);
			if (!password) throw new Error("no password");
			const entryId = str(d?.entryId);
			const website = str(d?.website);
			out.push({
				key: record.iv,
				name: str(d?.name),
				url: str(d?.url),
				...(website.startsWith("https://") ? { website } : {}),
				username: str(d?.username),
				password,
				...(entryId ? { entryId } : {}),
			});
		} catch {
			unusable.push(record.iv);
		}
	}
	if (unusable.length) await removePendingLogins(unusable);
	return out;
}

export async function removePendingLogins(keys: string[]): Promise<void> {
	if (keys.length === 0) return;
	await Bridge.removePendingLogins({ ivs: keys });
}
