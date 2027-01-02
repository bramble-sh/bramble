/// <reference types="chrome" />

import type { VaultLabel } from "@core/adapters/autofill";
import { flagValue } from "@core/dev-flags";
import { parseVaultColor } from "@core/vault/vault-colors";
import {
	displayLabel,
	listedVaults,
	parseRegistry,
	VAULT_REGISTRY_KEY,
} from "@core/vault/vault-registry";
import { extensionStorage } from "../storage";
import { openVaultIds } from "./vek-store";

// Which vaults a page's autofill draws on, and what a row calls an entry when there are several.
// See docs/multiple-vaults.md "Autofill from every open vault".

/** An entry, and the vault it is in. */
export type EntryRef = Readonly<{ vaultId: string; entryId: string }>;

/** What a page calls an entry once more than one vault is open: a vault restored from a backup of
 * another has the same entry ids. With one open it is the entry's own id. */
export const vaultRowId = ({ vaultId, entryId }: EntryRef): string => `${vaultId}/${entryId}`;

/** The vault and entry a row's id names. No vault when it names none of `vaultIds` (the open ones). */
export function splitRowId(
	rowId: string,
	vaultIds: readonly string[] = openVaultIds(),
): { vaultId: string | null; entryId: string } {
	const vaultId = vaultIds.find((id) => rowId.startsWith(`${id}/`)) ?? null;
	return { vaultId, entryId: vaultId === null ? rowId : rowId.slice(vaultId.length + 1) };
}

/** Every vault on this device's lists, as the app shows them. None while `severalVaults` is off, so no
 * card names a vault or offers another. */
export async function listedVaultLabels(): Promise<Map<string, VaultLabel>> {
	if (!flagValue("severalVaults")) return new Map();
	const reg = parseRegistry(await extensionStorage.getMeta(VAULT_REGISTRY_KEY).catch(() => null));
	return new Map(
		listedVaults(reg).map((v, i) => {
			const color = parseVaultColor(v.color);
			return [v.id, { name: displayLabel(v, i), ...(color ? { color } : {}) }];
		}),
	);
}

/** The open vaults a page draws on, the one on screen first, then by last use. One folded into another
 * is on no list, so its rows would only repeat the other's. */
export function vaultsForPages(labels: ReadonlyMap<string, VaultLabel>): string[] {
	const open = openVaultIds();
	const listed = open.filter((id) => labels.has(id));
	return listed.length > 0 ? listed : open;
}
