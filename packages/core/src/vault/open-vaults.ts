import type { CryptoAdapter } from "../adapters/crypto";
import { flagValue } from "../dev-flags";

type KeptOpen = CryptoAdapter & Required<Pick<CryptoAdapter, "closeVault">>;

/** One vault's own crypto where the platform keeps several open at once, else null: one key is held
 * there, and showing another vault locks the last. See docs/multiple-vaults.md "Keeping several
 * vaults open". */
export function keptOpen(crypto: CryptoAdapter, id: string): KeptOpen | null {
	const own = crypto.withVault?.(id);
	return own?.closeVault ? (own as KeptOpen) : null;
}

/** keptOpen, for whether showing or deleting another vault leaves this one open: never while
 * `severalVaults` is off. */
export function staysOpen(crypto: CryptoAdapter, id: string): KeptOpen | null {
	return flagValue("severalVaults") ? keptOpen(crypto, id) : null;
}

/** Whether a vault is open, on screen or behind the one that is. Always false with one key held. */
export async function isVaultOpen(crypto: CryptoAdapter, id: string): Promise<boolean> {
	const own = keptOpen(crypto, id);
	return own !== null && !(await own.isLocked().catch(() => true));
}
