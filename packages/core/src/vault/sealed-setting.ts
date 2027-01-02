// A synced setting's value sealed under the vault's key, with the setting's own name inside. Settings
// are carried as they are by devices and windows that may hold another key, and anyone in the sync
// group can write them without one: what the vault's key doesn't open, or was copied from another
// name, says nothing.

import type { CryptoAdapter } from "../adapters/crypto";
import { z } from "../zod";

const SealedSchema = z.object({ v: z.literal(1), iv: z.string(), ciphertext: z.string() });
const NamedSchema = z.object({ name: z.string(), value: z.unknown() });

export type Seal = Pick<CryptoAdapter, "encryptWithVek">;
export type Open = Pick<CryptoAdapter, "decryptWithVek">;

export async function sealSetting(crypto: Seal, name: string, value: unknown) {
	const { iv, ciphertext } = await crypto.encryptWithVek(JSON.stringify({ name, value }));
	return { v: 1 as const, iv, ciphertext };
}

/** Undefined unless the key loaded now sealed it, for this name. */
export async function openSetting(crypto: Open, name: string, stored: unknown): Promise<unknown> {
	const sealed = SealedSchema.safeParse(stored);
	if (!sealed.success) return undefined;
	try {
		const { iv, ciphertext } = sealed.data;
		const named = NamedSchema.parse(JSON.parse(await crypto.decryptWithVek(iv, ciphertext)));
		return named.name === name ? named.value : undefined;
	} catch {
		return undefined;
	}
}
