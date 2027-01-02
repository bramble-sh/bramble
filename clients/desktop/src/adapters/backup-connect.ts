// One-click backup sign-in on the desktop. The shell runs the whole flow in Rust (the system
// browser, a loopback redirect, the token exchange, asking the provider which account signed in)
// and holds the refresh token until the user approves that account in the Backups panel; then it
// goes to the OS credential store under the target's account, and this records the target. With
// no credential store the token comes back once and is sealed under the vault key, as S3 and
// WebDAV credentials are there. See docs/cloud-storage-backups.md "Google Drive".

import {
	applySignIn,
	credsAreOsHeld,
	type PendingSignIn,
	sealedSecrets,
	type TargetCreds,
} from "@core/backup/config";
import { openCredsWith } from "@core/backup/run";
import { changeTargets } from "@core/backup/target-list";
import { withVaultWriteLock } from "@core/vault/write-lock";
import { invoke } from "@tauri-apps/api/core";
import { cryptoFor } from "./crypto";
import { desktopStorage } from "./storage";

type SignedIn = { id: string; account: string; held: boolean; refreshToken?: string };

/** The sign-in waiting for approval: in Rust when `creds` is OS-held, else sealed here. */
let pending: (PendingSignIn & { vaultId: string; creds: TargetCreds }) | null = null;
/** Sign-ins begun. One a newer one replaced keeps nothing, even if it finishes last. */
let begun = 0;
const GONE = "That sign-in is gone. Connect again.";

export async function connectBackupOAuth(
	providerId: string,
	opts?: { targetId?: string; vaultId?: string },
): Promise<void> {
	const vaultId = opts?.vaultId;
	if (!vaultId) throw new Error("Unlock Bramble first, then connect.");
	const provider = providerId as PendingSignIn["provider"];
	pending = null;
	const mine = ++begun;
	const signedIn = await invoke<SignedIn>("backup_oauth_connect", { vaultId, provider });
	let creds: TargetCreds = { wrap: "os" };
	if (!signedIn.held) {
		if (!signedIn.refreshToken) throw new Error("Sign-in failed: no token came back.");
		const sealed = await cryptoFor(vaultId).encryptWithVek(
			sealedSecrets({ refreshToken: signedIn.refreshToken }, { provider }),
		);
		creds = { iv: sealed.iv, ciphertext: sealed.ciphertext };
	}
	if (mine !== begun) {
		if (signedIn.held) await invoke("backup_oauth_drop", { signIn: signedIn.id });
		throw new Error("Sign-in was replaced by a newer one.");
	}
	pending = {
		id: signedIn.id,
		vaultId,
		provider,
		account: signedIn.account,
		targetId: opts?.targetId,
		creds,
	};
}

export async function pendingBackupSignIn(vaultId?: string): Promise<PendingSignIn | null> {
	if (!pending || pending.vaultId !== vaultId) return null;
	const { id, provider, account, targetId } = pending;
	return { id, provider, account, targetId };
}

export async function settleBackupSignIn(
	signInId: string,
	use: boolean,
	vaultId?: string,
): Promise<void> {
	// Only the sign-in the user was shown: a newer one that took its place waits for its own say.
	const signIn = pending;
	if (!signIn || !vaultId || signIn.vaultId !== vaultId || signIn.id !== signInId) {
		if (use) throw new Error(GONE);
		return;
	}
	const { creds } = signIn;
	pending = null;
	if (!use) {
		if (credsAreOsHeld(creds)) await invoke("backup_oauth_drop", { signIn: signIn.id });
		return;
	}
	const id = signIn.targetId ?? globalThis.crypto.randomUUID();
	const keep = () =>
		changeTargets(desktopStorage, vaultId, (list) => applySignIn(list, id, signIn));
	if (credsAreOsHeld(creds)) {
		await invoke("backup_oauth_approve", { vaultId, signIn: signIn.id, targetId: id });
		await keep();
		return;
	}
	// In turn with a change of the vault's key. Sealed before one, they would take the place of
	// credentials that open.
	await withVaultWriteLock(async () => {
		if (!(await openCredsWith(cryptoFor(vaultId), creds).catch(() => null))) throw new Error(GONE);
		await keep();
	});
}
