// A vault restored from a backup that needed a second factor. Where only its backups need one, the
// file's two-factor slots aren't the vault's own: left there, the vault itself would ask for one from
// now on. The restore notes that it wrote them, and the first time the master password is typed the
// vault gets its own slot for it back. Both are needed: this device's note, and the vault's own word,
// sealed under its key, that only its backups ask. Neither alone makes a vault open with less.

import type { CryptoAdapter } from "../adapters/crypto";
import type { StorageAdapter } from "../adapters/storage";
import type { SyncedSettings } from "../sync/entries-payload";
import { type VaultBuildCrypto, wrapPasswordSlot } from "../vault/build-vault";
import { slotOpens } from "../vault/two-factor";
import { readBackupSwitch, UNLOCK_TWO_FACTOR } from "../vault/two-factor-records";
import { factorIdOf, isShared, isTwoFactor, twoFactorPayloads } from "../vault/two-factor-slot";
import type { VaultBlob } from "../vault-format";

/** Where the note is: `backup.restored:<vaultId>`, naming the factors of the slots it wrote. */
export const restoredSlotsKeyFor = (vaultId: string): string => `backup.restored:${vaultId}`;

type Meta = Pick<StorageAdapter, "getMeta" | "setMeta" | "removeMeta">;

const factorsIn = (vault: VaultBlob): string =>
	JSON.stringify(twoFactorPayloads(vault).map(factorIdOf).sort());

export async function noteRestored(
	meta: Pick<Meta, "setMeta">,
	vaultId: string,
	vault: VaultBlob,
): Promise<void> {
	if (vault.slots.some(isTwoFactor)) {
		await meta.setMeta(restoredSlotsKeyFor(vaultId), factorsIn(vault));
	}
}

/**
 * With the vault open and `password` its master password: how to make its slots its own again, or
 * null where they are. Apply it to the vault as it is then, and only then `settled`.
 */
export async function ownSlotsAgain(
	deps: {
		meta: Meta;
		crypto: VaultBuildCrypto &
			Pick<CryptoAdapter, "decryptWithVek" | "openPortableVault" | "verifyPasswordSlot">;
	},
	vaultId: string,
	vault: VaultBlob,
	settings: SyncedSettings | undefined,
	password: string,
): Promise<{ apply(now: VaultBlob): VaultBlob; settled(): Promise<void> } | null> {
	const key = restoredSlotsKeyFor(vaultId);
	const noted = await deps.meta.getMeta<unknown>(key);
	if (noted === undefined || noted === null) return null;
	const settled = () => deps.meta.removeMeta(key);
	const onlyBackupsAsk =
		// Where several people open it, a second factor is that person's own.
		!isShared(vault) &&
		noted === factorsIn(vault) &&
		!settings?.[UNLOCK_TWO_FACTOR]?.value &&
		(await readBackupSwitch(deps.crypto, settings)) === true;
	if (!onlyBackupsAsk) {
		await settled();
		return null;
	}
	const slot = await wrapPasswordSlot(deps.crypto, password);
	const apply = (now: VaultBlob): VaultBlob => ({
		...now,
		slots: [slot, ...now.slots.filter((s) => !isTwoFactor(s))],
	});
	if (!(await slotOpens(deps.crypto, vault, slot, password))) return null;
	return { apply, settled };
}
