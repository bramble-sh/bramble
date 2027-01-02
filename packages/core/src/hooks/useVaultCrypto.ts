import { useMemo } from "react";
import type { CryptoAdapter } from "../adapters/crypto";
import { usePlatform } from "../context/PlatformContext";
import { useVaultRegistry } from "./useVaultRegistry";

/** Crypto under the open vault's key. The platform's own names no vault, and where each open vault
 * has a key (phones, the desktop) a call that names none finds it locked. */
export function useVaultCrypto(): CryptoAdapter {
	const { crypto } = usePlatform();
	const { activeId } = useVaultRegistry();
	return useMemo(() => (activeId && crypto.withVault?.(activeId)) || crypto, [crypto, activeId]);
}
