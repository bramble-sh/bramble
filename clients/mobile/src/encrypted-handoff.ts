import {
	drainHandoff as drain,
	type EncryptedRecord,
	type HandoffBridge,
	returnToHandoff as putBack,
} from "@core/vault/encrypted-handoff";
import { cryptoFor } from "./adapters/crypto";

export type { EncryptedRecord, HandoffBridge };

/** The core drain with one vault's VEK, for the AutofillBridge handoffs. */
export function drainHandoff<T>(
	vaultId: string,
	bridge: HandoffBridge,
	read: (json: unknown) => T | null,
): Promise<T[]> {
	const crypto = cryptoFor(vaultId);
	return drain(bridge, (iv, ct) => crypto.decryptWithVek(iv, ct), read);
}

export function returnToHandoff(
	vaultId: string,
	bridge: HandoffBridge,
	items: readonly unknown[],
): Promise<void> {
	const crypto = cryptoFor(vaultId);
	return putBack(bridge, (plaintext) => crypto.encryptWithVek(plaintext), items);
}
