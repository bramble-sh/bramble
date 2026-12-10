import type { SlotMarkAdapter } from "@core/adapters/slot-marks";
import { invoke } from "@tauri-apps/api/core";

// In the OS credential store, which a process writing the vault's file can't simply write too
// (on macOS: the item belongs to this app). See core vault/slot-mark.
const key = (vaultId: string) => `vault.slotMark.${vaultId}`;

export const desktopSlotMarks: SlotMarkAdapter = {
	get: (vaultId) => invoke<string | null>("secure_get", { key: key(vaultId) }),
	set: (vaultId, mark) => invoke<void>("secure_set", { key: key(vaultId), value: mark }),
	remove: (vaultId) => invoke<void>("secure_delete", { key: key(vaultId) }),
};
