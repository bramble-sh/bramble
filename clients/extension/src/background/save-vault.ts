/// <reference types="chrome" />

import type { PromptVault, VaultLabel } from "@core/adapters/autofill";
import { api } from "../platform-api";
import { LAST_OPENED_VAULT_KEY } from "../session-keys";
import { extensionStorage } from "../storage";
import { openVaultIds, resolveActiveVaultId } from "./vek-store";

// Which vault a login or passkey saved from a page goes in. See docs/multiple-vaults.md
// "Corner prompts".

const FILLED_KEY_PREFIX = "autofill.filledFrom.";

/** The vault a tab was last filled from. In session: a worker rarely outlives a form. */
export async function noteFilledFrom(tabId: number | undefined, vaultId: string): Promise<void> {
	if (tabId === undefined) return;
	await api.storage.session.set({ [`${FILLED_KEY_PREFIX}${tabId}`]: vaultId }).catch(() => {});
}

async function filledFrom(tabId: number): Promise<string | null> {
	const key = `${FILLED_KEY_PREFIX}${tabId}`;
	const stored = await api.storage.session.get(key).catch(() => ({}));
	const vaultId = (stored as Record<string, unknown>)[key];
	return typeof vaultId === "string" && openVaultIds().includes(vaultId) ? vaultId : null;
}

api.tabs.onRemoved?.addListener((tabId) => {
	void Promise.resolve(api.storage.session.remove(`${FILLED_KEY_PREFIX}${tabId}`)).catch(() => {});
});

/** The vault on screen, or the one that was last. */
async function shownVault(): Promise<string | null> {
	const active = await resolveActiveVaultId();
	if (active !== null) return active;
	const last = await extensionStorage.getMeta(LAST_OPENED_VAULT_KEY).catch(() => null);
	return typeof last === "string" ? last : null;
}

/** The vault to suggest for a new login: of those `holding` one for the site (any vault, when none
 * does), the one this tab was last filled from, else the one on screen. */
export async function vaultForNew(
	labels: ReadonlyMap<string, VaultLabel>,
	tabId: number,
	holding: readonly string[],
): Promise<string | null> {
	const guesses = [await filledFrom(tabId), await shownVault()];
	const listed = [...labels.keys()];
	const among = holding.length > 0 ? holding : listed;
	if (among.length === 0) return guesses[1] ?? null;
	return guesses.find((id) => id !== null && among.includes(id)) ?? among[0] ?? null;
}

/** What a card needs to offer the choice, once there is one. */
export function vaultChoice(
	labels: ReadonlyMap<string, VaultLabel>,
	vaultId: string | null,
): { vaults?: PromptVault[]; vaultId?: string } {
	if (labels.size < 2 || vaultId === null) return {};
	const open = openVaultIds();
	return {
		vaults: [...labels].map(([id, label]) => ({ id, ...label, locked: !open.includes(id) })),
		vaultId,
	};
}
