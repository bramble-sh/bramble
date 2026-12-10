// Moving entries between vaults across two unlocks: what the source seals before it locks, what
// says the target holds the copy, and what the source may then delete. See docs/multiple-vaults.md
// "Moving and copying entries between vaults".

import type { CryptoAdapter, VekEncrypted } from "../adapters/crypto";
import type { EntryData } from "../hooks/useVault";
import { formatHlc, type Hlc } from "../sync/hlc";
import { z } from "../zod";
import { entryContentKey } from "./entry-identity";

/** Sealed under the source vault's key: what is moving out, by id and the stamp it moved at. */
export const TRANSFER_OUT_KEY = (sourceId: string) => `transfer.out:${sourceId}`;
/** Plaintext: the ids of moves the target has verified it holds. Nothing else. */
export const TRANSFER_LANDED_KEY = (sourceId: string) => `transfer.landed:${sourceId}`;

const MoveOutSchema = z.object({
	id: z.string().min(1),
	into: z.string().min(1),
	entries: z.array(z.object({ id: z.string().min(1), hlc: z.string().min(1) })),
});
export type MoveOut = z.infer<typeof MoveOutSchema>;

const SealedSchema = z.object({ iv: z.string(), ciphertext: z.string() });

export function sealMoveOut(
	moves: readonly MoveOut[],
	crypto: Pick<CryptoAdapter, "encryptWithVek">,
): Promise<VekEncrypted> {
	return crypto.encryptWithVek(JSON.stringify({ moves }));
}

/** What a sealed list holds: nothing for garbage, null when the key wouldn't open it (try again
 * later, since what it names may still be due a delete). */
export async function openMoveOut(
	sealed: unknown,
	crypto: Pick<CryptoAdapter, "decryptWithVek">,
): Promise<MoveOut[] | null> {
	const parsed = SealedSchema.safeParse(sealed);
	if (!parsed.success) return [];
	let plain: string;
	try {
		plain = await crypto.decryptWithVek(parsed.data.iv, parsed.data.ciphertext);
	} catch {
		return null;
	}
	try {
		const list = z.object({ moves: z.array(MoveOutSchema) }).safeParse(JSON.parse(plain));
		return list.success ? list.data.moves : [];
	} catch {
		return [];
	}
}

export function parseLanded(raw: unknown): string[] {
	return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
}

/** Whether every carried entry is on the other vault's disk, by content. */
export function allLanded(onDisk: readonly EntryData[], carried: readonly EntryData[]): boolean {
	const held = new Set(onDisk.map(entryContentKey));
	return carried.every((e) => held.has(entryContentKey(e)));
}

/** The entries a landed move may delete: id to the stamp each must still have. */
export function removable(
	moves: readonly MoveOut[],
	landed: readonly string[],
	stamps: ReadonlyMap<string, Hlc>,
): Map<string, string> {
	const done = new Set(landed);
	const out = new Map<string, string>();
	for (const move of moves) {
		if (!done.has(move.id)) continue;
		for (const { id, hlc } of move.entries) {
			const now = stamps.get(id);
			if (now && formatHlc(now) === hlc) out.set(id, hlc);
		}
	}
	return out;
}
