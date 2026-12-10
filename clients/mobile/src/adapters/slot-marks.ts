import type { SlotMarkAdapter } from "@core/adapters/slot-marks";
import { secureStorage } from "../secure-storage";

// In the Keychain or Keystore, which nothing writing the app's files can write too. See core
// vault/slot-mark.
const key = (vaultId: string) => `vault.slotMark.${vaultId}`;

export const mobileSlotMarks: SlotMarkAdapter = {
	get: (vaultId) => secureStorage.get<string>(key(vaultId)),
	set: (vaultId, mark) => secureStorage.set(key(vaultId), mark),
	remove: (vaultId) => secureStorage.remove(key(vaultId)),
};
