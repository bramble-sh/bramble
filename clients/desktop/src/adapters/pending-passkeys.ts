// Passkeys the macOS AutoFill extension created: it cannot write the vault, so it leaves them
// VEK-encrypted in the App Group and the app merges them (core's usePendingHandoffs).

import type { PasskeyCredential } from "@core/hooks/useVault";
import {
	drainHandoff,
	type EncryptedRecord,
	type HandoffBridge,
	returnToHandoff,
} from "@core/vault/encrypted-handoff";
import { invoke } from "@tauri-apps/api/core";
import { cryptoFor } from "./crypto";

const handoff: HandoffBridge = {
	consume: async () => ({
		pending: await invoke<EncryptedRecord[]>("autofill_consume_pending_passkeys"),
	}),
	restore: ({ keep }) => invoke<void>("autofill_restore_pending_passkeys", { keep }),
};

export function consumePendingPasskeys(vaultId: string): Promise<PasskeyCredential[]> {
	const crypto = cryptoFor(vaultId);
	return drainHandoff(
		handoff,
		(iv, ct) => crypto.decryptWithVek(iv, ct),
		(json) => json as PasskeyCredential,
	);
}

export function returnPendingPasskeys(
	vaultId: string,
	passkeys: PasskeyCredential[],
): Promise<void> {
	const crypto = cryptoFor(vaultId);
	return returnToHandoff(handoff, (plaintext) => crypto.encryptWithVek(plaintext), passkeys);
}
