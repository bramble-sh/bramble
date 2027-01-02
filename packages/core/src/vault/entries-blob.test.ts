import { describe, expect, it, vi } from "vitest";
import { emptyEntriesPayload } from "../sync/entries-payload";
import { fill, passwordSlot, testVaultBlob } from "../test/vault-fixtures";
import { bytesToBase64 } from "../util/bytes";
import { encodeVaultBlob, LEN_IV } from "../vault-format";
import { createEntriesBlobStore } from "./entries-blob";

// Issue #27: this writer married a ciphertext sealed under the loaded VEK to a slot list read
// separately, with nothing checking the two belonged together. On mobile, where one process-global
// VEK serves every vault, that could leave a file whose slots wrap key A holding entries sealed
// under key B — unopenable by the master password AND the recovery code, since both wrap A.

function harness(opts: {
	existing: Uint8Array;
	canDecrypt?: boolean;
	/** Another key is loaded right before the new entries are sealed. */
	keyChanges?: boolean;
	/** It is, and the file's own key is back once they are sealed. */
	keyComesBack?: boolean;
}) {
	const calls: string[] = [];
	const blob = testVaultBlob(opts.existing);
	const crypto = {
		encryptWithVek: vi.fn(async () => {
			calls.push("encrypt");
			return { iv: bytesToBase64(fill(LEN_IV, 0x80)), ciphertext: bytesToBase64(fill(8, 0x90)) };
		}),
		decryptWithVek: vi.fn(async (_iv: string, ciphertext: string) => {
			calls.push("decrypt");
			if (
				opts.canDecrypt === false ||
				(opts.keyChanges && calls.includes("encrypt")) ||
				(opts.keyComesBack && ciphertext === bytesToBase64(fill(8, 0x90)))
			) {
				throw new Error("aes decrypt: aead::Error");
			}
			return JSON.stringify(emptyEntriesPayload());
		}),
	};
	const storage = {
		writeVaultBlob: vi.fn(async (_blob: Uint8Array) => {
			calls.push("write");
		}),
	};
	const store = createEntriesBlobStore({
		crypto,
		storage,
		readDecodedBlob: async () => {
			calls.push("read");
			return { blob };
		},
	});
	return { store, crypto, storage, calls };
}

describe("writeEntriesBlob ordering", () => {
	it("reads the existing blob, seals, and checks the key once it has sealed", async () => {
		// The key is taken at one instant and the slot list at another: the check comes last, so that
		// it says which key sealed.
		const { store, calls } = harness({ existing: fill(8, 0x01) });

		await store.writeEntriesBlob(emptyEntriesPayload(), {
			opensSealed: async () => {
				calls.push("open sealed");
				return true;
			},
		});

		expect(calls).toEqual(["read", "encrypt", "decrypt", "decrypt", "open sealed", "write"]);
	});
});

describe("the key check before a write", () => {
	it("aborts without writing when the loaded key can't open the existing entries", async () => {
		const { store, storage } = harness({ existing: fill(8, 0x01), canDecrypt: false });

		await expect(store.writeEntriesBlob(emptyEntriesPayload())).rejects.toThrow(
			/doesn't match this vault's existing entries/i,
		);

		// Nothing hit the disk: the point is that a bad write never happens.
		expect(storage.writeVaultBlob).not.toHaveBeenCalled();
	});

	it("aborts when another key is loaded right before it seals", async () => {
		const { store, storage } = harness({ existing: fill(8, 0x01), keyChanges: true });

		await expect(store.writeEntriesBlob(emptyEntriesPayload())).rejects.toThrow(
			/doesn't match this vault's existing entries/i,
		);
		expect(storage.writeVaultBlob).not.toHaveBeenCalled();
	});

	it("aborts when the file's key is back, but another one sealed", async () => {
		const { store, storage } = harness({ existing: fill(8, 0x01), keyComesBack: true });

		await expect(store.writeEntriesBlob(emptyEntriesPayload())).rejects.toThrow(
			/doesn't match this vault's existing entries/i,
		);
		expect(storage.writeVaultBlob).not.toHaveBeenCalled();
	});

	it("aborts when that key doesn't open what the caller sealed for it", async () => {
		const { store, storage } = harness({ existing: fill(8, 0x01) });

		await expect(
			store.writeEntriesBlob(emptyEntriesPayload(), { opensSealed: async () => false }),
		).rejects.toThrow(/doesn't match this vault's existing entries/i);
		expect(storage.writeVaultBlob).not.toHaveBeenCalled();
	});

	it("checks only what it sealed on a fresh vault, which has no ciphertext to verify against", async () => {
		// A first write has nothing to prove the key against; step 1's id pinning covers this case.
		const { store, crypto, storage } = harness({ existing: new Uint8Array(0) });

		await store.writeEntriesBlob(emptyEntriesPayload());

		expect(crypto.decryptWithVek).toHaveBeenCalledTimes(1);
		expect(storage.writeVaultBlob).toHaveBeenCalledTimes(1);
	});
});

describe("writeEntriesBlob output", () => {
	it("preserves the slot list from the file it read", async () => {
		const { store, storage } = harness({ existing: fill(8, 0x01) });

		await store.writeEntriesBlob(emptyEntriesPayload());

		const written = storage.writeVaultBlob.mock.calls[0]?.[0];
		// Round-trips through the real encoder, so the slots must have survived intact.
		expect(written).toEqual(
			encodeVaultBlob({
				slots: [passwordSlot()],
				entriesIv: fill(LEN_IV, 0x80),
				entriesCiphertext: fill(8, 0x90),
			}),
		);
	});
});
