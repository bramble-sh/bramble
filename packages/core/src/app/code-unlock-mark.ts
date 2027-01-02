// The vault last unlocked with its emergency code, until Settings has asked for a new master
// password or the vault locks. A restore unlocks on the setup screen and the app opens after it (in
// the extension, in another window), so the open provider's own state isn't enough. Kept in this
// origin's localStorage, like the first vault's colour.

const KEY = "vault-code-unlock";

export function markCodeUnlock(vaultId: string | null): void {
	try {
		if (vaultId) localStorage.setItem(KEY, vaultId);
	} catch {
		// Storage can be unavailable (a private window); only the reminder is lost.
	}
}

export function wasCodeUnlock(vaultId: string | null): boolean {
	try {
		return vaultId !== null && localStorage.getItem(KEY) === vaultId;
	} catch {
		return false;
	}
}

/** Settings has asked, or the vault locked. */
export function askedAfterCodeUnlock(): void {
	try {
		localStorage.removeItem(KEY);
	} catch {
		// Nothing was kept either.
	}
}
