import { Capacitor } from "@capacitor/core";
import type { ExternalLockCause } from "@core/adapters/crypto";
import { createVaultSession, keepOneOpen } from "@core/vault/vault-session";
import type { VaultCrypto } from "@core/wasm";
import { loadNativeCrypto } from "../native-crypto";
import { loadWasm } from "../wasm-loader";

// The vault session lifecycle, kept separate from crypto operations: the crypto adapter and the
// auto-lock report here, and the UI, sync, mailbox and backups listen (@core/vault/vault-session).

const session = createVaultSession();

export const {
	onExternalLock,
	onExternalChange,
	onVaultStateChange,
	onVaultOpened,
	onVaultClosed,
	opened,
	closed,
	changed,
} = session;

let onScreen: string | null = null;

/** The open vault the user is looking at, null on a locked screen. */
export const vaultOnScreen = (): string | null => onScreen;
export function setVaultOnScreen(vaultId: string | null): void {
	onScreen = vaultId;
}

// Native on device (no WASM under Lockdown Mode); WASM only in the dev browser.
const load = (): Promise<VaultCrypto> =>
	Capacitor.isNativePlatform() ? loadNativeCrypto() : loadWasm();

export const openVaults = async (): Promise<string[]> => (await load()).open_vaults();

/** With several open vaults turned off, opening one closes the rest. */
export const startKeepingOneOpen = (): (() => void) =>
	keepOneOpen(session, {
		openVaults,
		closeVault: async (vaultId) => (await load()).close_vault(vaultId),
	});

/** Close the key a joining device was sent, which has no vault yet. */
export const dropJoiningKey = async (): Promise<void> => (await load()).close_vault();

/** Auto-lock: close `vaultId`, or every vault without one, and tell the UI and sync. Distinct from
 * the UI-driven crypto adapter's own. `away` is a lock from leaving the app, whose unlock returns
 * to the screen the user left. */
export async function lockForLifecycle(why: ExternalLockCause, vaultId?: string): Promise<void> {
	const crypto = await load();
	if (vaultId === undefined) await crypto.lock();
	else await crypto.close_vault(vaultId);
	const othersOpen = vaultId !== undefined && (await crypto.open_vaults()).length > 0;
	closed({ vaultId, othersOpen, cause: "auto", external: why });
}
