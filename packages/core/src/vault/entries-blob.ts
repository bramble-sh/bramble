// The single reader/writer of the on-disk entries format for the adapter context
// (the React app and the mobile sync runtime). Outer-encrypts the EntriesPayload
// under the VEK, preserves the slot list, and encodes the vault blob — all the
// format knowledge lives here, behind a two-method interface, so EntryMutations,
// the sync-enrollment path, and the roster-sync VaultSyncPort can't each drift a
// copy. See CONTEXT.md (EntriesBlobStore). The extension *background* uses a
// different transport (offscreen IPC + a write-queue) and stays a separate writer.

import type { CryptoAdapter } from "../adapters/crypto";
import type { StorageAdapter } from "../adapters/storage";
import {
	decodeEntriesPayload,
	type EntriesPayload,
	emptyEntriesPayload,
	encodeEntriesPayload,
} from "../sync/entries-payload";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { encodeVaultBlob, type VaultBlob } from "../vault-format";

export interface EntriesBlobDeps {
	crypto: Pick<CryptoAdapter, "encryptWithVek" | "decryptWithVek">;
	storage: Pick<StorageAdapter, "writeVaultBlob">;
	/** The current decoded vault blob (for the slot list + outer ciphertext). */
	readDecodedBlob: () => Promise<{ blob: VaultBlob }>;
}

export interface EntriesBlobStore {
	/** Decrypt the on-disk entries payload (empty for a fresh vault). */
	readEntriesPayload(): Promise<EntriesPayload>;
	/** Encrypt + write an entries payload under the VEK, preserving the slot list.
	 * Does not touch the autofill index or any in-memory state. Rejects, writing nothing, when the
	 * loaded VEK can't open the entries already on disk: a file whose slots and entries are under
	 * different keys opens with no password or recovery code (issue #27). That costs two decrypts per
	 * write, about 20 ms each at 2,000 logins. */
	writeEntriesBlob(
		payload: EntriesPayload,
		options?: {
			/** Whether the key loaded now opens what the caller sealed for this write. Asked once that
			 * key is known to be the file's, and a no writes nothing. */
			opensSealed?: () => Promise<boolean>;
			/** Handed the entries ciphertext once it is on disk. */
			onWritten?: (entriesCiphertext: Uint8Array) => void;
		},
	): Promise<void>;
}

/** Whether the key loaded now opens this file's entries. A file that never held any passes: nothing
 * in it can tell. */
export async function loadedKeyFits(
	crypto: Pick<CryptoAdapter, "decryptWithVek">,
	blob: Pick<VaultBlob, "entriesIv" | "entriesCiphertext">,
): Promise<boolean> {
	if (blob.entriesCiphertext.length === 0) return true;
	return crypto
		.decryptWithVek(bytesToBase64(blob.entriesIv), bytesToBase64(blob.entriesCiphertext))
		.then(
			() => true,
			() => false,
		);
}

export function createEntriesBlobStore({
	crypto,
	storage,
	readDecodedBlob,
}: EntriesBlobDeps): EntriesBlobStore {
	return {
		async readEntriesPayload() {
			const { blob } = await readDecodedBlob();
			if (blob.entriesCiphertext.length === 0) return emptyEntriesPayload();
			const json = await crypto.decryptWithVek(
				bytesToBase64(blob.entriesIv),
				bytesToBase64(blob.entriesCiphertext),
			);
			return decodeEntriesPayload(json);
		},
		// Order is load-bearing: read, then seal, then verify, then write. The slot list and the key
		// that seals are two snapshots, and a key change whose window closed can load its key between
		// them (docs/vault-key-rotation.md), and an unlock put the file's back. So the key loaded once
		// the new entries are sealed has to open the old ones, the new ones, and what the caller
		// sealed before that.
		async writeEntriesBlob(payload, { opensSealed, onWritten } = {}) {
			const { blob } = await readDecodedBlob();
			const { iv, ciphertext } = await crypto.encryptWithVek(encodeEntriesPayload(payload));
			const entries = {
				entriesIv: base64ToBytes(iv),
				entriesCiphertext: base64ToBytes(ciphertext),
			};
			if (
				!(await loadedKeyFits(crypto, blob)) ||
				!(await loadedKeyFits(crypto, entries)) ||
				(await opensSealed?.()) === false
			) {
				// One of them is under another key, so writing would leave a file no slot opens.
				// Abort before writing: a bad write here is unrecoverable, and refusing costs one
				// dropped write (a save says so, and a peer sends its merge again).
				throw new Error(
					"Refusing to write: the loaded key doesn't match this vault's existing entries.",
				);
			}
			await storage.writeVaultBlob(encodeVaultBlob({ slots: blob.slots, ...entries }));
			onWritten?.(entries.entriesCiphertext);
		},
	};
}
