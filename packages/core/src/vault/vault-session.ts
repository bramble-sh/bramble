// What an app hears about its vaults opening, closing and changing, for the apps whose native core
// keeps a key per open vault (desktop and phones). The crypto adapter and the auto-lock report;
// nothing here reaches into either. See docs/multiple-vaults.md, "Keeping several vaults open".

import type { ExternalLockCause } from "../adapters/crypto";
import { flagValue } from "../dev-flags";

/** "auto" is a lock nobody asked for: a vault's own auto-lock timeout, or another opening where one
 * is open at a time. "user" is every other (a Lock button, a delete). */
export type LockCause = "user" | "auto";

export interface VaultClosed {
	/** Which vault, or none when every one closed at once. */
	vaultId?: string;
	/** Some are still open. */
	othersOpen?: boolean;
	cause?: LockCause;
	/** Why, where the shell locked it rather than the user: an unlock may return to the screen. */
	external?: ExternalLockCause;
}

export interface VaultSession {
	/** The vault closed, so its window drops what it decrypted. Without an id, any vault. */
	onExternalLock(cb: (cause?: ExternalLockCause) => void, vaultId?: string): () => void;
	/** Something other than this window opened a vault. */
	onExternalUnlock(cb: (vaultId: string) => void): () => void;
	/** The vault's file changed out of band, as by a sync merge. */
	onExternalChange(cb: () => void, vaultId?: string): () => void;
	/** `false` each time a vault opens; `true` once none is open, with the vault whose closing left
	 * none, or no id when everything was locked. */
	onVaultStateChange(
		cb: (locked: boolean, cause?: LockCause, vaultId?: string) => void,
	): () => void;
	/** A vault opened, or one already open became the one to sync. */
	onVaultOpened(cb: (vaultId?: string) => void): () => void;
	/** One vault closed while others stay open. */
	onVaultClosed(cb: (vaultId: string, cause: LockCause) => void): () => void;

	opened(vaultId?: string): void;
	openedElsewhere(vaultId: string): void;
	closed(how?: VaultClosed): void;
	changed(vaultId?: string): void;
}

export function createVaultSession(): VaultSession {
	const locks = new Set<{ cb: (cause?: ExternalLockCause) => void; vaultId?: string }>();
	const unlocks = new Set<(vaultId: string) => void>();
	const changes = new Set<{ cb: () => void; vaultId?: string }>();
	const states = new Set<(locked: boolean, cause?: LockCause, vaultId?: string) => void>();
	const opens = new Set<(vaultId?: string) => void>();
	const closes = new Set<(vaultId: string, cause: LockCause) => void>();

	const listen = <T>(to: Set<T>, listener: T) => {
		to.add(listener);
		return () => {
			to.delete(listener);
		};
	};
	/** Either side naming no vault means all of them. */
	const concerns = (a?: string, b?: string) => a === undefined || b === undefined || a === b;

	const session: VaultSession = {
		onExternalLock: (cb, vaultId) => listen(locks, { cb, vaultId }),
		onExternalUnlock: (cb) => listen(unlocks, cb),
		onExternalChange: (cb, vaultId) => listen(changes, { cb, vaultId }),
		onVaultStateChange: (cb) => listen(states, cb),
		onVaultOpened: (cb) => listen(opens, cb),
		onVaultClosed: (cb) => listen(closes, cb),

		opened(vaultId) {
			for (const cb of opens) cb(vaultId);
			for (const cb of states) cb(false);
		},
		openedElsewhere(vaultId) {
			session.opened(vaultId);
			for (const cb of unlocks) cb(vaultId);
		},
		closed({ vaultId, othersOpen, cause = "user", external } = {}) {
			if (vaultId !== undefined && othersOpen) for (const cb of closes) cb(vaultId, cause);
			else for (const cb of states) cb(true, cause, vaultId);
			for (const l of locks) if (concerns(vaultId, l.vaultId)) l.cb(external);
		},
		changed(vaultId) {
			for (const l of changes) if (concerns(vaultId, l.vaultId)) l.cb();
		},
	};
	return session;
}

/** While `severalVaults` is off: opening a vault closes the others. Switching locks first, but a
 * vault made, joined or unlocked in AutoFill opens beside the one already open. */
export function keepOneOpen(
	session: VaultSession,
	keys: { openVaults(): Promise<string[]>; closeVault(vaultId: string): Promise<unknown> },
): () => void {
	let last: string | undefined;
	return session.onVaultOpened((vaultId) => {
		if (vaultId === undefined) return;
		last = vaultId;
		if (flagValue("severalVaults")) return;
		void (async () => {
			for (const id of await keys.openVaults()) {
				if (id === last) continue;
				await keys.closeVault(id);
				session.closed({ vaultId: id, othersOpen: true, cause: "auto" });
			}
		})().catch((e) => console.error("[vault] could not close the vault left behind:", e));
	});
}
