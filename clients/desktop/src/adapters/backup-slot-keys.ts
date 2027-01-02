import type { SlotMarkAdapter } from "@core/adapters/slot-marks";
import { invoke } from "@tauri-apps/api/core";

// The key that tags the slots a vault's two-factor backups are made with, in the OS credential
// store. That it is there also says they need two-factor, whatever the app's files say. See core
// backup/two-factor.
const key = (vaultId: string) => `backup.twoFactorKey.${vaultId}`;

export const desktopBackupSlotKeys: SlotMarkAdapter = {
	get: (vaultId) => invoke<string | null>("secure_get", { key: key(vaultId) }),
	set: (vaultId, value) => invoke<void>("secure_set", { key: key(vaultId), value }),
	remove: (vaultId) => invoke<void>("secure_delete", { key: key(vaultId) }),
};
