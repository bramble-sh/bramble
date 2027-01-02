import { describe, expect, it, vi } from "vitest";
import { emptyEntriesPayload } from "../sync/entries-payload";
import { fakeVaultCrypto } from "../test/fake-vault-crypto";
import { fill, passwordSlot, testVaultBlob } from "../test/vault-fixtures";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { encodeVaultBlob, SLOT_KIND_TWO_FACTOR, type VaultBlob } from "../vault-format";
import { wrapPasswordSlot } from "./build-vault";
import { decryptEntriesOrRecover, type KeyFromSlot, undoDeadSlot } from "./recover-entries";
import { withVaultWriteLock } from "./write-lock";

// Issue #27 recovery. Restoring is destructive — it overwrites the live file, the user's only
// other copy — so the snapshot has to prove it opens under the key we already hold. "Restore
// whatever .bak is there" would turn a recoverable vault into a lost one.

const LIVE = new Uint8Array([1, 1, 1, 1]);
const SNAPSHOT = new Uint8Array([2, 2, 2, 2]);
const PAYLOAD = JSON.stringify(emptyEntriesPayload());

/** `opens` is the set of ciphertexts the loaded key can decrypt; anything else throws like the
 * Rust core does, so live and snapshot can disagree — which is the whole point. */
function deps(opts: {
	opens: Uint8Array[];
	backup?: Uint8Array | null;
	hasBackupApi?: boolean;
	/** What the live file holds now, if a write replaced it after the caller's read. */
	live?: Uint8Array;
	beforeBackup?: () => Promise<void>;
	/** Default: the file's own password slot, the unlock recovery exists for. */
	keyFromSlot?: KeyFromSlot;
}) {
	const crypto = {
		decryptWithVek: vi.fn(async (_iv: string, ct: string) => {
			if (!opts.opens.some((c) => bytesToBase64(c) === ct)) {
				throw new Error("aes decrypt: aead::Error");
			}
			return PAYLOAD;
		}),
	};
	const backup = () =>
		opts.backup === undefined ? encodeVaultBlob(testVaultBlob(SNAPSHOT)) : opts.backup;
	let live = encodeVaultBlob(testVaultBlob(opts.live ?? LIVE));
	const storage = {
		readVaultBlob: vi.fn(async () => live),
		restoreVaultFromBackup: vi.fn(async () => {
			const bytes = backup();
			if (bytes) live = bytes;
			return bytes !== null;
		}),
		...(opts.hasBackupApi === false
			? {}
			: {
					readVaultBackup: vi.fn(async () => {
						await opts.beforeBackup?.();
						return backup();
					}),
				}),
	};
	const onRestored = vi.fn();
	const setLive = (ct: Uint8Array) => {
		live = encodeVaultBlob(testVaultBlob(ct));
	};
	const keyFromSlot = opts.keyFromSlot ?? passwordSlot();
	return { crypto, storage, onRestored, keyFromSlot, live: () => live, setLive };
}

describe("decryptEntriesOrRecover", () => {
	it("returns the live payload without touching the snapshot when it decrypts", async () => {
		const d = deps({ opens: [LIVE] });

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).resolves.toBe(PAYLOAD);

		expect(d.storage.readVaultBackup).not.toHaveBeenCalled();
		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("restores the snapshot once it verifies under the loaded key", async () => {
		const d = deps({ opens: [SNAPSHOT] });

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).resolves.toBe(PAYLOAD);

		expect(d.storage.restoreVaultFromBackup).toHaveBeenCalledTimes(1);
		expect(d.onRestored).toHaveBeenCalledTimes(1); // never a silent swap
	});

	it("verifies BEFORE restoring, so a bad snapshot can't clobber the live file", async () => {
		const d = deps({ opens: [SNAPSHOT] });
		const order: string[] = [];
		d.crypto.decryptWithVek.mockImplementation(async (_iv: string, ct: string) => {
			order.push("decrypt");
			if (ct !== bytesToBase64(SNAPSHOT)) throw new Error("aes decrypt: aead::Error");
			return PAYLOAD;
		});
		d.storage.restoreVaultFromBackup.mockImplementation(async () => {
			order.push("restore");
			return true;
		});

		await decryptEntriesOrRecover(d, testVaultBlob(LIVE));

		// The caller's copy, the live file read again under the lock, the snapshot, then those two once
		// more.
		expect(order).toEqual(["decrypt", "decrypt", "decrypt", "decrypt", "decrypt", "restore"]);
	});

	it("opens the live file when its key arrives after the first look", async () => {
		// A lock and an unlock in other windows, while this one opens the vault.
		const d = deps({ opens: [] });
		d.crypto.decryptWithVek
			.mockRejectedValueOnce(new Error("vault locked"))
			.mockRejectedValueOnce(new Error("vault locked"))
			.mockImplementation(async (_iv: string, ct: string) => ct);

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).resolves.toBe(
			bytesToBase64(LIVE),
		);

		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
		expect(d.onRestored).not.toHaveBeenCalled();
	});

	it("restores nothing when the key was gone at every look at the live file", async () => {
		const d = deps({ opens: [LIVE, SNAPSHOT] });
		const locked = () => new Error("vault locked");
		d.crypto.decryptWithVek
			.mockRejectedValueOnce(locked())
			.mockRejectedValueOnce(locked())
			.mockResolvedValueOnce(PAYLOAD) // the snapshot, in a moment it was unlocked
			.mockRejectedValue(locked());

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow("vault locked");

		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("rethrows the original error when the snapshot is equally unopenable", async () => {
		const d = deps({ opens: [] });

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow(/aead::Error/);

		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("rethrows when there is no snapshot at all", async () => {
		const d = deps({ opens: [], backup: null });

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow(/aead::Error/);

		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("rethrows when the snapshot bytes don't even decode", async () => {
		const d = deps({ opens: [], backup: new Uint8Array([0, 1, 2]) });

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow(/aead::Error/);

		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("refuses an empty snapshot rather than silently blanking the vault", async () => {
		// An empty entries blob "opens" trivially; restoring it would present a vault with
		// nothing in it as a successful recovery.
		const d = deps({ opens: [], backup: encodeVaultBlob(testVaultBlob(new Uint8Array(0))) });

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow(/aead::Error/);

		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("restores nothing with a key held from before, which may be older than the file", async () => {
		// A biometric or session key from before a key change opens the copy from before it: that
		// copy would undo the change.
		const d = deps({ opens: [SNAPSHOT], keyFromSlot: false });
		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow(/aead::Error/);
		expect(d.storage.readVaultBackup).not.toHaveBeenCalled();
		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
		expect(d.onRestored).not.toHaveBeenCalled();
	});

	it("doesn't undo a key change with a slot the file no longer has", async () => {
		// Read before the change, and opened after it: a security key tapped late.
		const old = { ...passwordSlot(), slotId: fill(16, 1) };
		const d = deps({
			opens: [SNAPSHOT],
			backup: encodeVaultBlob({ ...testVaultBlob(SNAPSHOT), slots: [old] }),
			keyFromSlot: old,
		});
		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow(/aead::Error/);
		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("recovers with a two-factor slot's key from a copy that has the same slots", async () => {
		const d = deps({ opens: [SNAPSHOT], keyFromSlot: "two-factor" });
		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).resolves.toBe(PAYLOAD);
		expect(d.onRestored).toHaveBeenCalledTimes(1);
	});

	it("doesn't undo a key change with a two-factor slot that kept the old key", async () => {
		const before = testVaultBlob(SNAPSHOT);
		before.slots.push({ kind: SLOT_KIND_TWO_FACTOR, payload: fill(200, 1) });
		const d = deps({
			opens: [SNAPSHOT],
			backup: encodeVaultBlob(before),
			keyFromSlot: "two-factor",
		});
		// The caller read the file from before the change, and the copy's slots match that one.
		for (const read of [testVaultBlob(LIVE), { ...before, entriesCiphertext: LIVE }]) {
			await expect(decryptEntriesOrRecover(d, read)).rejects.toThrow(/aead::Error/);
		}
		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("self-disables where the platform has no snapshot store", async () => {
		const d = deps({ opens: [], hasBackupApi: false });

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow(/aead::Error/);

		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("opens nothing, and reports nothing, when the restore itself is refused", async () => {
		const d = deps({ opens: [SNAPSHOT] });
		d.storage.restoreVaultFromBackup.mockImplementation(async () => {
			throw new Error("refused");
		});
		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow("refused");
		expect(d.onRestored).not.toHaveBeenCalled();

		d.storage.restoreVaultFromBackup.mockImplementation(async () => false);
		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).rejects.toThrow(/aead/);
		expect(d.onRestored).not.toHaveBeenCalled();
	});

	it("keeps a save that replaced the live file after the caller read it", async () => {
		const SAVED = new Uint8Array([3, 3, 3, 3]);
		const d = deps({ opens: [SAVED, SNAPSHOT], live: SAVED });

		await expect(decryptEntriesOrRecover(d, testVaultBlob(LIVE))).resolves.toBe(PAYLOAD);

		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("restores under the vault write lock, so a save can't land before the restore", async () => {
		const SAVED = new Uint8Array([3, 3, 3, 3]);
		let release = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let arrive = () => {};
		const reached = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		const d = deps({
			opens: [SAVED, SNAPSHOT],
			beforeBackup: async () => {
				arrive();
				await released;
			},
		});

		const recovering = decryptEntriesOrRecover(d, testVaultBlob(LIVE));
		await reached;
		const saving = withVaultWriteLock(async () => d.setLive(SAVED));
		await new Promise((resolve) => setTimeout(resolve, 10));
		release();
		await Promise.all([recovering, saving]);

		expect(d.live()).toEqual(encodeVaultBlob(testVaultBlob(SAVED)));
	});
});

describe("undoDeadSlot", () => {
	const NEW_PW = "a new password";

	/** A vault whose last write changed the password, with another key loaded than the file's. */
	async function badWrite() {
		const crypto = fakeVaultCrypto();
		await crypto.generateVek();
		const sealed = await crypto.encryptWithVek(PAYLOAD);
		const before: VaultBlob = {
			slots: [await wrapPasswordSlot(crypto, "the password")],
			entriesIv: base64ToBytes(sealed.iv),
			entriesCiphertext: base64ToBytes(sealed.ciphertext),
		};
		const good = await wrapPasswordSlot(crypto, NEW_PW);
		const later = await crypto.encryptWithVek("what a later save wrote");
		await crypto.rotateVek();
		const dead = await wrapPasswordSlot(crypto, NEW_PW);
		const files: { live: VaultBlob; saved: VaultBlob | null } = {
			live: { ...before, slots: [dead] },
			saved: before,
		};
		const storage = {
			readVaultBlob: async () => encodeVaultBlob(files.live),
			readVaultBackup: async () => files.saved && encodeVaultBlob(files.saved),
			restoreVaultFromBackup: vi.fn(async () => true),
		};
		return { crypto, storage, files, before, good, dead, later };
	}

	it("puts back the copy from before the write that put it in", async () => {
		const d = await badWrite();
		expect(await undoDeadSlot(d, d.dead, NEW_PW)).toBe(true);
		expect(d.storage.restoreVaultFromBackup).toHaveBeenCalledTimes(1);
	});

	it.each<[string, (d: Awaited<ReturnType<typeof badWrite>>) => void]>([
		["there is no copy", (d) => (d.files.saved = null)],
		["the copy has the slot too", (d) => (d.files.saved = { ...d.before, slots: [d.dead] })],
		["the file no longer has the slot", (d) => (d.files.live = { ...d.before, slots: [d.good] })],
		[
			"entries were written since",
			(d) => (d.files.live.entriesCiphertext = base64ToBytes(d.later.ciphertext)),
		],
	])("leaves the file alone when %s", async (_when, tweak) => {
		const d = await badWrite();
		tweak(d);
		expect(await undoDeadSlot(d, d.dead, NEW_PW)).toBe(false);
		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});

	it("leaves the file alone when the slot opens it after all", async () => {
		const d = await badWrite();
		d.files.live = { ...d.before, slots: [d.good] };
		expect(await undoDeadSlot(d, d.good, NEW_PW)).toBe(false);
		expect(d.storage.restoreVaultFromBackup).not.toHaveBeenCalled();
	});
});
