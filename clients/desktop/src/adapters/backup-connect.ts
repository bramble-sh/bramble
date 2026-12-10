// One-click backup sign-in on the desktop. The shell runs the whole flow in Rust (the system
// browser, a loopback redirect, the token exchange, asking the provider which account signed in)
// and holds the refresh token until the user approves that account in the Backups panel; then it
// goes to the OS credential store under the target's account, and this records the target. With
// no credential store the token comes back once and is sealed under the vault key, as S3 and
// WebDAV credentials are there. See docs/cloud-storage-backups.md "Google Drive".

import {
	applySignIn,
	type BackupTargetConfig,
	backupTargetsKeyFor,
	type PendingSignIn,
	sealedSecrets,
	type TargetCreds,
} from "@core/backup/config";
import { invoke } from "@tauri-apps/api/core";
import { desktopCrypto } from "./crypto";
import { desktopStorage } from "./storage";

type SignedIn = { id: string; account: string; held: boolean; refreshToken?: string };

/** The sign-in waiting for approval: in Rust when `creds` is OS-held, else sealed here. */
let pending: (PendingSignIn & { vaultId: string; creds: TargetCreds }) | null = null;
/** Sign-ins begun. One a newer one replaced keeps nothing, even if it finishes last. */
let begun = 0;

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
		const sealed = await desktopCrypto.encryptWithVek(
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
	if (!pending || !vaultId || pending.vaultId !== vaultId || pending.id !== signInId) {
		if (use) throw new Error("That sign-in is gone. Connect again.");
		return;
	}
	const signIn = pending;
	pending = null;
	const held = "wrap" in signIn.creds;
	if (!use) {
		if (held) await invoke("backup_oauth_drop", { signIn: signIn.id });
		return;
	}
	const key = backupTargetsKeyFor(vaultId);
	const list = (await desktopStorage.getMeta<BackupTargetConfig[]>(key)) ?? [];
	const id = signIn.targetId ?? globalThis.crypto.randomUUID();
	if (held) await invoke("backup_oauth_approve", { vaultId, signIn: signIn.id, targetId: id });
	await desktopStorage.setMeta(key, applySignIn(list, id, signIn));
}
