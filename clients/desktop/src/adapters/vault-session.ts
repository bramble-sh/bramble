// The vault session lifecycle, kept separate from crypto operations: the crypto adapter, Touch ID and
// the shell's events report here, and the UI, sync, mailbox and files listen
// (@core/vault/vault-session).

import { createVaultSession, keepOneOpen } from "@core/vault/vault-session";
import { invoke } from "@tauri-apps/api/core";

const session = createVaultSession();

export const {
	onExternalLock,
	onExternalUnlock,
	onExternalChange,
	onVaultStateChange,
	onVaultClosed,
	opened,
	openedElsewhere,
	closed,
	changed,
} = session;

/** With several open vaults turned off, opening one closes the rest. */
export const startKeepingOneOpen = (): (() => void) =>
	keepOneOpen(session, {
		openVaults: () => invoke<string[]>("crypto_open_vaults"),
		closeVault: (vaultId) => invoke("crypto_close_vault", { vaultId }),
	});

let onScreen: string | null = null;

/** The open vault the main window shows, null on a locked screen. */
export const vaultOnScreen = (): string | null => onScreen;
export function setVaultOnScreen(vaultId: string | null): void {
	onScreen = vaultId;
}
