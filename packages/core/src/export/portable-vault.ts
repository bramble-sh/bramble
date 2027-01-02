// Frame a sealed portable vault as a .bramble file, and take one apart again.
//
// The crypto lives in core-rust (`seal_portable_vault`), which returns the pieces rather
// than a finished file so the VLT1 container keeps exactly one implementation: the encode
// and decode below go through vault-format.ts, the same code the real vault uses. A reader
// therefore cannot tell a portable vault from any other .bramble, which is the point: the
// existing restore path already understands it.

import type { CryptoAdapter } from "../adapters/crypto";
import type { EntryData } from "../hooks/useVault";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { PART_STAMP_FIELDS } from "../vault/parts";
import {
	encodeVaultBlob,
	type PasswordSlot,
	SLOT_KIND_PASSWORD,
	type VaultBlob,
	verifierPrefix,
} from "../vault-format";
import type { PortableVaultBlob } from "../wasm";

/**
 * What a portable vault carries. Entries only: no stamps and no tombstones, because the
 * file is a snapshot to be merged into some other vault's history, not a sync participant.
 *
 * Ids are stripped, and that is load-bearing rather than tidiness. `importMany` builds each
 * entry as `{ id, ...data }` with a freshly minted id it has already stamped, so an `id` left
 * inside the data silently overwrites it and the entry arrives carrying a stamp that belongs
 * to a different id. The write then dies on "missing sync stamp for entry <id>". Ids are
 * vault-local anyway: the receiving vault mints its own.
 */
export interface PortableVaultPayload {
	entries: EntryData[];
}

/**
 * Drop the vault-local id and part stamps from an entry, leaving the content the file is meant to
 * carry. Part stamps name this vault's devices and when each field changed; the importer stamps
 * afresh anyway.
 */
export function withoutId(entry: EntryData & { id?: string }): EntryData {
	const { id: _id, ...data } = entry as unknown as Record<string, unknown>;
	for (const field of PART_STAMP_FIELDS) delete data[field];
	return data as unknown as EntryData;
}

/** Seal `entries` into .bramble bytes under a password chosen for the file. */
export async function sealPortableVaultFile(
	crypto: Pick<CryptoAdapter, "sealPortableVault">,
	// Takes entries WITH their ids, because that is what the vault holds, and strips them here
	// (see PortableVaultPayload). Narrowing this to EntryData would just move the strip to
	// every caller and invite one to forget.
	entries: readonly (EntryData & { id?: string })[],
	password: string,
): Promise<Uint8Array> {
	if (!crypto.sealPortableVault) throw new Error("Exporting a .bramble isn't available here.");
	const payload: PortableVaultPayload = { entries: entries.map(withoutId) };
	const sealed = await crypto.sealPortableVault({
		entriesJson: JSON.stringify(payload),
		password,
		magicVersion: verifierPrefix(),
	});
	return encodeVaultBlob({
		slots: [
			{
				kind: SLOT_KIND_PASSWORD,
				slotId: base64ToBytes(sealed.slotId),
				salt: base64ToBytes(sealed.salt),
				verifier: base64ToBytes(sealed.verifier),
				wrapIv: base64ToBytes(sealed.wrapIv),
				wrappedVek: base64ToBytes(sealed.wrappedVek),
			},
		],
		entriesIv: base64ToBytes(sealed.entriesIv),
		entriesCiphertext: base64ToBytes(sealed.entriesCiphertext),
	});
}

type PasswordShapedSlot = Pick<
	PasswordSlot,
	"slotId" | "salt" | "verifier" | "wrapIv" | "wrappedVek"
>;

/** A vault file as the pieces the core opens it from: through a slot that takes a password alone, or
 * a two-factor slot with its second half. */
export function portableVaultFile(
	blob: VaultBlob,
	slot: PasswordShapedSlot | null,
	twoFactor?: { payloadB64: string; secretB64: string },
): PortableVaultBlob {
	const part = (field: keyof PasswordShapedSlot) => (slot ? bytesToBase64(slot[field]) : "");
	return {
		slotId: part("slotId"),
		salt: part("salt"),
		verifier: part("verifier"),
		wrapIv: part("wrapIv"),
		wrappedVek: part("wrappedVek"),
		entriesIv: bytesToBase64(blob.entriesIv),
		entriesCiphertext: bytesToBase64(blob.entriesCiphertext),
		...(twoFactor
			? { twoFactor: { payload: twoFactor.payloadB64, secret: twoFactor.secretB64 } }
			: {}),
	};
}
