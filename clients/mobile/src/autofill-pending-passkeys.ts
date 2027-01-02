import { registerPlugin } from "@capacitor/core";
import type { PasskeyCredential } from "@core/hooks/useVault";
import {
	drainHandoff,
	type EncryptedRecord,
	type HandoffBridge,
	returnToHandoff,
} from "./encrypted-handoff";

interface PendingPasskeysPlugin {
	consumePendingPasskeys(): Promise<{ pending: EncryptedRecord[] }>;
	restorePendingPasskeys(o: { keep: EncryptedRecord[] }): Promise<void>;
}
const Bridge = registerPlugin<PendingPasskeysPlugin>("AutofillBridge");

const handoff: HandoffBridge = {
	consume: () => Bridge.consumePendingPasskeys(),
	restore: (o) => Bridge.restorePendingPasskeys(o),
};

export function consumePendingPasskeys(vaultId: string): Promise<PasskeyCredential[]> {
	return drainHandoff(vaultId, handoff, (json) => json as PasskeyCredential);
}

export function returnPendingPasskeys(
	vaultId: string,
	passkeys: PasskeyCredential[],
): Promise<void> {
	return returnToHandoff(vaultId, handoff, passkeys);
}
