import { parseVaultColor, type VaultColor } from "../vault/vault-colors";

// The colour picked on the welcome screen, for the first vault, which doesn't exist yet: it is
// created on another screen (in the extension, another tab). Kept in this origin's localStorage
// until that vault first opens, when useVaultIdentitySync gives it the colour and drops this.

const KEY = "vault-first-color";

export function pendingFirstColor(): VaultColor | undefined {
	try {
		return parseVaultColor(localStorage.getItem(KEY));
	} catch {
		return undefined;
	}
}

export function setPendingFirstColor(color: VaultColor | undefined): void {
	try {
		if (color) localStorage.setItem(KEY, color);
		else localStorage.removeItem(KEY);
	} catch {
		// Storage can be unavailable (a private window); the vault keeps Bramble's colour then.
	}
}
