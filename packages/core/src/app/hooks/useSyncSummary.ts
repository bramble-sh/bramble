import { useEffect, useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { SYNC_LAST_SYNCED_KEY } from "../../sync";
import { type VaultSyncSummary, vaultSyncSummary } from "../../vault/sync-summary";

/** The open vault's sync, as the status bar states it, kept current where the platform reports
 * changes to the stored group, last-synced stamp and why sync didn't start. */
export function useSyncSummary(): VaultSyncSummary | undefined {
	const { storage } = usePlatform();
	const { syncKey } = useVaultRegistry();
	const [summary, setSummary] = useState<VaultSyncSummary>();
	useEffect(() => {
		const groupKey = syncKey("sync.group");
		const atKey = syncKey(SYNC_LAST_SYNCED_KEY);
		const stoppedKey = syncKey("sync.stopped");
		let live = true;
		const read = () =>
			void Promise.all([
				storage.getMeta(groupKey).catch(() => undefined),
				storage.getMeta(atKey).catch(() => undefined),
				storage.getMeta(stoppedKey).catch(() => undefined),
			]).then(([group, at, stopped]) => {
				if (live) setSummary(vaultSyncSummary(group, at, stopped));
			});
		read();
		const offs = [groupKey, atKey, stoppedKey].map((k) => storage.subscribeMeta?.(k, read));
		return () => {
			live = false;
			for (const off of offs) off?.();
		};
	}, [storage, syncKey]);
	return summary;
}
