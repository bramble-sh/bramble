import { namedLock } from "../vault/write-lock";
import { type BackupMetaStore, type BackupTargetConfig, backupTargetsKeyFor } from "./config";

/** One change to a list of targets at a time, across windows: a run's outcomes, an edit and a change
 * of the vault's key each write the whole list. May be taken inside the vault's write lock, never
 * the other way round. */
export const withTargetsLock = namedLock("bramble:backup-targets");

/** Change a vault's targets, from the list as it is stored now. Resolves with the list after it. */
export function changeTargets(
	store: Pick<BackupMetaStore, "getMeta" | "setMeta">,
	vaultId: string,
	change: (targets: BackupTargetConfig[]) => BackupTargetConfig[],
): Promise<BackupTargetConfig[]> {
	return withTargetsLock(async () => {
		const key = backupTargetsKeyFor(vaultId);
		const next = change((await store.getMeta<BackupTargetConfig[]>(key)) ?? []);
		await store.setMeta(key, next);
		return next;
	});
}
