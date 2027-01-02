import { useEffect, useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { SYNC_LAST_SYNCED_KEY } from "../../sync";
import { mailboxStatusKey } from "../../sync/mailbox";
import { type VaultSyncSummary, vaultSyncSummary } from "../../vault/sync-summary";

/** The open vault's sync, as the status bar states it, kept current where the platform reports
 * changes to the stored group, last-synced stamp, why sync didn't start and the mailbox's last
 * round. */
export function useSyncSummary(): VaultSyncSummary | undefined {
	const { storage } = usePlatform();
	const { syncKey, activeId } = useVaultRegistry();
	const [summary, setSummary] = useState<VaultSyncSummary>();
	useEffect(() => {
		const groupKey = syncKey("sync.group");
		const atKey = syncKey(SYNC_LAST_SYNCED_KEY);
		const stoppedKey = syncKey("sync.stopped");
		const mailboxKey = activeId ? mailboxStatusKey(activeId) : null;
		let live = true;
		const read = () =>
			void Promise.all([
				storage.getMeta(groupKey).catch(() => undefined),
				storage.getMeta(atKey).catch(() => undefined),
				storage.getMeta(stoppedKey).catch(() => undefined),
				mailboxKey ? storage.getMeta(mailboxKey).catch(() => undefined) : undefined,
			]).then(([group, at, stopped, mailbox]) => {
				if (live) setSummary(vaultSyncSummary(group, at, stopped, mailbox));
			});
		read();
		const offs = [groupKey, atKey, stoppedKey, mailboxKey].map((k) =>
			k ? storage.subscribeMeta?.(k, read) : undefined,
		);
		return () => {
			live = false;
			for (const off of offs) off?.();
		};
	}, [storage, syncKey, activeId]);
	return summary;
}
