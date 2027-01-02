import { useEffect, useRef } from "react";
import { applyResealed, type BackupTargetConfig, backupTargetsKeyFor } from "../../backup/config";
import { bindOldFormCreds } from "../../backup/old-form-creds";
import { changeTargets } from "../../backup/target-list";
import { usePlatform } from "../../context/PlatformContext";
import { useSyncedSettings } from "../../hooks/synced-settings";
import { useVaultCrypto } from "../../hooks/useVaultCrypto";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";

/**
 * Seal backup credentials from before addresses went in with them again, with their target's
 * address, while the vault is open: the one place that can tell them from a copy put back, as the
 * record of what was sealed again is in its synced settings (bindOldFormCreds). Every vault's list
 * is looked through, as a target carried over from the device-global list can hold credentials
 * sealed under this vault's key in another's. No backup takes that form meanwhile.
 */
export function useOldFormBackupCreds(): void {
	const { storage } = usePlatform();
	const crypto = useVaultCrypto();
	const { vaults } = useVaultRegistry();
	const { ready, settings, set } = useSyncedSettings();
	const busy = useRef(false);
	useEffect(() => {
		if (!ready || busy.current) return;
		busy.current = true;
		void (async () => {
			for (const { id } of vaults) {
				const key = backupTargetsKeyFor(id);
				const targets = (await storage.getMeta<BackupTargetConfig[]>(key)) ?? [];
				const { outcomes, keys } = await bindOldFormCreds(targets, {
					open: (c) => crypto.decryptWithVek(c.iv, c.ciphertext),
					seal: async (plaintext) => {
						const { iv, ciphertext } = await crypto.encryptWithVek(plaintext);
						return { iv, ciphertext };
					},
					resealed: (k) => settings?.[k]?.value === true,
				});
				if (outcomes.size === 0) continue;
				// To the list as it is by then, so a change made meanwhile wins over this.
				await changeTargets(storage, id, (latest) => applyResealed(latest, outcomes));
				// After the list: stopped between the two, the credentials sealed again are already
				// out of it, and nothing the user has is refused.
				for (const k of keys) await set(k, true);
			}
		})()
			.catch(() => {})
			.finally(() => {
				busy.current = false;
			});
	}, [ready, settings, set, vaults, storage, crypto]);
}
