export interface EncryptedRecord {
	iv: string;
	ciphertext: string;
}

/** The native side of a provider handoff (iOS/Android AutofillBridge, the macOS app's commands). */
export interface HandoffBridge {
	consume(): Promise<{ pending: EncryptedRecord[] }>;
	restore(o: { keep: EncryptedRecord[] }): Promise<void>;
}

/**
 * Drain a provider -> app handoff: each pending record decrypted with one vault's VEK and
 * passed to `read` (null drops it). A record another vault sealed goes back for that vault. The
 * native side clears and restores under the provider's own lock, so an append meanwhile survives.
 */
export async function drainHandoff<T>(
	bridge: HandoffBridge,
	decrypt: (iv: string, ciphertext: string) => Promise<string>,
	read: (json: unknown) => T | null,
): Promise<T[]> {
	const pending = (await bridge.consume().catch(() => null))?.pending ?? [];
	const out: T[] = [];
	const keep: EncryptedRecord[] = [];
	for (const record of pending) {
		let plaintext: string;
		try {
			plaintext = await decrypt(record.iv, record.ciphertext);
		} catch {
			keep.push(record);
			continue;
		}
		try {
			const item = read(JSON.parse(plaintext));
			if (item !== null) out.push(item);
		} catch {
			// Decrypted but unreadable: no vault could use it, so it isn't put back.
		}
	}
	if (keep.length) await bridge.restore({ keep }).catch(() => {});
	return out;
}

/** Queue drained items again, sealed as the provider had them. */
export async function returnToHandoff(
	bridge: HandoffBridge,
	encrypt: (plaintext: string) => Promise<EncryptedRecord>,
	items: readonly unknown[],
): Promise<void> {
	const keep = await Promise.all(items.map((item) => encrypt(JSON.stringify(item))));
	if (keep.length) await bridge.restore({ keep });
}
