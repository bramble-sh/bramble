import { parseVaultColor, type VaultColor } from "../vault/vault-colors";

// The app's tint is the shown vault's colour as a pastel (styles/theme.css, `data-tint`). Like the
// palette, the last one drawn is kept, so a launch paints in it before the vault list has loaded.

const LAST_KEY = "vault-tint-last";

/** Tint the app in a vault colour, or in Bramble's own (Old rose) for a vault with none. */
export function showTint(color: VaultColor | undefined): void {
	const root = document.documentElement;
	if (color) root.dataset.tint = color;
	else delete root.dataset.tint;
	try {
		if (color) localStorage.setItem(LAST_KEY, color);
		else localStorage.removeItem(LAST_KEY);
	} catch {
		// Storage can be unavailable (a private window); the tint is only a first-frame nicety.
	}
}

/** The tint last shown, if it was a vault's colour. */
export function lastTint(): VaultColor | undefined {
	try {
		return parseVaultColor(localStorage.getItem(LAST_KEY));
	} catch {
		// As above.
		return undefined;
	}
}

/** Paint with the tint last shown: before anything has loaded, or in a window of the app's own
 *  that has no vault of its own (the desktop's quick-access panel). */
export function showLastTint(): void {
	const color = lastTint();
	if (color) document.documentElement.dataset.tint = color;
	else delete document.documentElement.dataset.tint;
}
