import { describe, expect, it, vi } from "vitest";
import type { SlotMarkAdapter } from "../adapters/slot-marks";
import type { StorageAdapter } from "../adapters/storage";
import { fill, passwordSlot } from "../test/vault-fixtures";
import { encodeVaultBlob, LEN_IV, LEN_WRAPPED_VEK, type VaultBlob } from "../vault-format";
import { checkSlotMark, makeSlotGuard, OlderVaultFileError, slotDigest } from "./slot-mark";

const ID = "v1";

/** A vault whose password slot is told apart by `tag`, holding `entries`. */
function vault(tag: number, entries = new Uint8Array([1])): VaultBlob {
	return {
		slots: [{ ...passwordSlot(), wrappedVek: fill(LEN_WRAPPED_VEK, tag) }],
		entriesIv: fill(LEN_IV, 0x70),
		entriesCiphertext: entries,
	};
}
const bytes = (tag: number, entries?: Uint8Array<ArrayBuffer>) =>
	encodeVaultBlob(vault(tag, entries));

function markStore(initial: Record<string, string> = {}) {
	const kept = new Map(Object.entries(initial));
	const log: string[] = [];
	const marks = {
		get: vi.fn(async (id: string) => kept.get(id) ?? null),
		set: vi.fn(async (id: string, mark: string) => {
			log.push(`mark ${mark}`);
			kept.set(id, mark);
		}),
		remove: vi.fn(async (id: string) => void kept.delete(id)),
	} satisfies SlotMarkAdapter;
	return { marks, kept, log, mark: () => JSON.parse(kept.get(ID) ?? "null") };
}

/** A vault file and the copy saved before each write, as every platform keeps them. */
function fileStore(live: Uint8Array | null, log: string[] = []) {
	const files = { live, bak: null as Uint8Array | null };
	const storage = {
		readVaultBlob: vi.fn(async () => {
			if (!files.live) throw new Error("no vault stored");
			return files.live;
		}),
		writeVaultBlob: vi.fn(async (b: Uint8Array) => {
			log.push("write");
			files.bak = files.live;
			files.live = b;
		}),
		restoreVaultFromBackup: vi.fn(async () => {
			if (!files.bak) return false;
			files.live = files.bak;
			return true;
		}),
		readVaultBackup: vi.fn(async () => files.bak),
		deleteVaultBlob: vi.fn(async () => {
			files.live = null;
		}),
		getMeta: vi.fn(),
	} as unknown as StorageAdapter & { readVaultBackup: () => Promise<Uint8Array | null> };
	return { storage, files };
}

const digest = (tag: number) => slotDigest(vault(tag));
const marked = async (tag: number, next?: number) =>
	JSON.stringify(
		next === undefined
			? { slots: await digest(tag) }
			: { slots: await digest(tag), next: await digest(next) },
	);

describe("slotDigest", () => {
	it("tells slots apart, and ignores the entries", async () => {
		expect(await digest(1)).not.toBe(await digest(2));
		expect(await slotDigest(vault(1, new Uint8Array([9, 9])))).toBe(await digest(1));
		expect(await digest(1)).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("checkSlotMark", () => {
	it("checks nothing without a store or a vault id", async () => {
		const { marks } = markStore({ [ID]: await marked(2) });
		await checkSlotMark(undefined, ID, vault(1));
		await checkSlotMark(marks, undefined, vault(1));
		expect(marks.get).not.toHaveBeenCalled();
	});

	it("keeps the slots it first sees", async () => {
		const s = markStore();
		await checkSlotMark(s.marks, ID, vault(1));
		expect(s.mark()).toEqual({ slots: await digest(1) });
		await checkSlotMark(s.marks, ID, vault(1));
		expect(s.marks.set).toHaveBeenCalledTimes(1);
	});

	it("refuses other slots than the ones marked", async () => {
		const s = markStore({ [ID]: await marked(2) });
		const err = await checkSlotMark(s.marks, ID, vault(1)).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OlderVaultFileError);
		expect((err as OlderVaultFileError).copy).toBe("live");
		await expect(checkSlotMark(s.marks, ID, vault(1), "snapshot")).rejects.toMatchObject({
			copy: "snapshot",
		});
		expect(s.mark()).toEqual({ slots: await digest(2) });
	});

	it("checks nothing when the store can't be read", async () => {
		const s = markStore({ [ID]: await marked(2) });
		s.marks.get.mockRejectedValue(new Error("no credential store on this system"));
		await checkSlotMark(s.marks, ID, vault(1));
		expect(s.marks.set).not.toHaveBeenCalled();
	});

	it("starts again from a damaged mark", async () => {
		for (const damaged of ["{", '{"next":"x"}', '{"slots":5}']) {
			const s = markStore({ [ID]: damaged });
			await checkSlotMark(s.marks, ID, vault(1));
			expect(s.mark()).toEqual({ slots: await digest(1) });
		}
	});

	it("settles a write that stopped between the mark and the file", async () => {
		// The file got the new slots, the mark never heard.
		const landed = markStore({ [ID]: await marked(1, 2) });
		await checkSlotMark(landed.marks, ID, vault(2));
		expect(landed.mark()).toEqual({ slots: await digest(2) });
		// The file never got them.
		const never = markStore({ [ID]: await marked(1, 2) });
		await checkSlotMark(never.marks, ID, vault(1));
		expect(never.mark()).toEqual({ slots: await digest(1) });
		// Either way the slots from before both are still refused.
		await expect(checkSlotMark(landed.marks, ID, vault(1))).rejects.toThrow(OlderVaultFileError);
	});
});

describe("makeSlotGuard", () => {
	it("is the storage itself where no mark is kept", () => {
		const { storage } = fileStore(bytes(1));
		expect(makeSlotGuard(storage, undefined, ID).storage).toBe(storage);
	});

	it("writes entries without touching the mark", async () => {
		const s = markStore({ [ID]: await marked(1) });
		const { storage, files } = fileStore(bytes(1));
		await makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(1, new Uint8Array([5])));
		expect(files.live).toEqual(bytes(1, new Uint8Array([5])));
		expect(s.marks.set).not.toHaveBeenCalled();
	});

	it("settles a mark left pending when a write keeps the marked slots", async () => {
		const s = markStore({ [ID]: await marked(1, 2) });
		const { storage } = fileStore(bytes(1));
		await makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(1, new Uint8Array([2])));
		expect(s.mark()).toEqual({ slots: await digest(1) });
	});

	it("marks new slots before writing them, then settles", async () => {
		const s = markStore({ [ID]: await marked(1) });
		const { storage, files } = fileStore(bytes(1), s.log);
		await makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(2));
		expect(files.live).toEqual(bytes(2));
		expect(s.log).toEqual([`mark ${await marked(1, 2)}`, "write", `mark ${await marked(2)}`]);
	});

	it("marks an explicitly named vault, not the bound one", async () => {
		const s = markStore();
		const { storage } = fileStore(null);
		await makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(3), "new");
		expect(JSON.parse(s.kept.get("new") ?? "null")).toEqual({ slots: await digest(3) });
		expect(s.kept.has(ID)).toBe(false);
	});

	it("won't write new slots over a file holding older ones", async () => {
		const s = markStore({ [ID]: await marked(2) });
		const { storage, files } = fileStore(bytes(1));
		await expect(
			makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(3)),
		).rejects.toThrow(OlderVaultFileError);
		expect(files.live).toEqual(bytes(1));
		expect(s.marks.set).not.toHaveBeenCalled();
	});

	it("writes new slots over a file that won't decode", async () => {
		const s = markStore({ [ID]: await marked(1) });
		const { storage, files } = fileStore(new Uint8Array([0]));
		await makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(2));
		expect(files.live).toEqual(bytes(2));
		expect(s.mark()).toEqual({ slots: await digest(2) });
	});

	it("doesn't write slots it couldn't mark", async () => {
		const s = markStore({ [ID]: await marked(1) });
		s.marks.set.mockRejectedValue(new Error("keychain"));
		const { storage, files } = fileStore(bytes(1));
		await expect(
			makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(2)),
		).rejects.toThrow("keychain");
		expect(files.live).toEqual(bytes(1));
	});

	it("leaves the next check to settle a mark it couldn't", async () => {
		const s = markStore({ [ID]: await marked(1) });
		let calls = 0;
		s.marks.set.mockImplementation(async (id: string, mark: string) => {
			if (++calls > 1) throw new Error("keychain");
			s.kept.set(id, mark);
		});
		const { storage } = fileStore(bytes(1));
		await makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(2));
		expect(s.mark()).toEqual({ slots: await digest(1), next: await digest(2) });
		await checkSlotMark(s.marks, ID, vault(2));
	});

	it("writes and marks a vault with no mark yet", async () => {
		const s = markStore();
		const { storage, files } = fileStore(bytes(1));
		await makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(2));
		expect(files.live).toEqual(bytes(2));
		expect(s.mark()).toEqual({ slots: await digest(2) });
	});

	it("writes as before when the store can't be read", async () => {
		const s = markStore();
		s.marks.get.mockRejectedValue(new Error("locked"));
		const { storage, files } = fileStore(bytes(1));
		await makeSlotGuard(storage, s.marks, ID).storage.writeVaultBlob(bytes(2));
		expect(files.live).toEqual(bytes(2));
		expect(s.marks.set).not.toHaveBeenCalled();
	});

	describe("restoring the copy saved before", () => {
		it("restores a copy holding the marked slots", async () => {
			const s = markStore({ [ID]: await marked(1) });
			const { storage, files } = fileStore(bytes(1));
			await storage.writeVaultBlob(new Uint8Array([0]));
			expect(await makeSlotGuard(storage, s.marks, ID).storage.restoreVaultFromBackup()).toBe(true);
			expect(files.live).toEqual(bytes(1));
		});

		it("refuses a copy holding older slots, and keeps the live file", async () => {
			const s = markStore({ [ID]: await marked(2) });
			const { storage, files } = fileStore(bytes(1));
			await storage.writeVaultBlob(new Uint8Array([0]));
			await expect(
				makeSlotGuard(storage, s.marks, ID).storage.restoreVaultFromBackup(),
			).rejects.toMatchObject({ copy: "snapshot" });
			expect(files.live).toEqual(new Uint8Array([0]));
		});

		it("keeps the live file over a copy that won't decode, or none", async () => {
			const s = markStore({ [ID]: await marked(1) });
			const guard = makeSlotGuard(fileStore(bytes(1)).storage, s.marks, ID);
			expect(await guard.storage.restoreVaultFromBackup()).toBe(false);
			const { storage, files } = fileStore(new Uint8Array([7]));
			await storage.writeVaultBlob(new Uint8Array([8]));
			expect(await makeSlotGuard(storage, s.marks, ID).storage.restoreVaultFromBackup()).toBe(
				false,
			);
			expect(files.live).toEqual(new Uint8Array([8]));
		});

		it("restores as before where no mark is kept yet", async () => {
			const s = markStore();
			const { storage, files } = fileStore(bytes(1));
			await storage.writeVaultBlob(new Uint8Array([0]));
			expect(await makeSlotGuard(storage, s.marks, ID).storage.restoreVaultFromBackup()).toBe(true);
			expect(files.live).toEqual(bytes(1));
		});
	});

	it("undoes its own write, slots and mark together", async () => {
		const s = markStore({ [ID]: await marked(1) });
		const { storage, files } = fileStore(bytes(1));
		const guard = makeSlotGuard(storage, s.marks, ID);
		await guard.storage.writeVaultBlob(bytes(2));
		expect(await guard.undoWrite(vault(1))).toBe(true);
		expect(files.live).toEqual(bytes(1));
		expect(s.mark()).toEqual({ slots: await digest(1) });
		await guard.check(vault(1));
	});

	it("puts back only a copy holding the unlock methods read before the write", async () => {
		const s = markStore({ [ID]: await marked(1) });
		const { storage, files } = fileStore(bytes(1));
		const guard = makeSlotGuard(storage, s.marks, ID);
		// An older copy in place of the saved one, and an unmarked file live: the write is refused.
		files.bak = bytes(9);
		files.live = bytes(8);
		await expect(guard.storage.writeVaultBlob(bytes(2))).rejects.toThrow(OlderVaultFileError);
		expect(await guard.undoWrite(vault(1))).toBe(false);
		expect(files.live).toEqual(bytes(8));
		expect(s.mark()).toEqual({ slots: await digest(1) });
	});

	it("doesn't keep to a copy swapped in as it's put back", async () => {
		const s = markStore({ [ID]: await marked(1) });
		const { storage, files } = fileStore(bytes(1));
		const guard = makeSlotGuard(storage, s.marks, ID);
		await guard.storage.writeVaultBlob(bytes(2));
		storage.restoreVaultFromBackup = vi.fn(async () => {
			files.live = bytes(9);
			return true;
		});
		expect(await guard.undoWrite(vault(1))).toBe(false);
		expect(s.mark()).toEqual({ slots: await digest(2) });
		await expect(guard.check(vault(9))).rejects.toThrow(OlderVaultFileError);
	});

	it("opens an older file when the user says so", async () => {
		const live = markStore({ [ID]: await marked(2) });
		const one = fileStore(bytes(1));
		const guard = makeSlotGuard(one.storage, live.marks, ID);
		await expect(guard.check(vault(1))).rejects.toThrow(OlderVaultFileError);
		await guard.accept("live");
		await guard.check(vault(1));

		// The copy saved before, over a live file that won't decode.
		const snap = markStore({ [ID]: await marked(2) });
		const two = fileStore(bytes(1));
		await two.storage.writeVaultBlob(new Uint8Array([0]));
		await makeSlotGuard(two.storage, snap.marks, ID).accept("snapshot");
		expect(two.files.live).toEqual(bytes(1));
		expect(snap.mark()).toEqual({ slots: await digest(1) });
	});

	it("says so when there's no saved copy to open", async () => {
		const s = markStore({ [ID]: await marked(2) });
		const { storage } = fileStore(bytes(1));
		await expect(makeSlotGuard(storage, s.marks, ID).accept("snapshot")).rejects.toThrow();
		expect(s.mark()).toEqual({ slots: await digest(2) });
	});

	it("forgets the mark with the vault", async () => {
		const s = markStore({ [ID]: await marked(1), other: await marked(2) });
		const { storage } = fileStore(bytes(1));
		await makeSlotGuard(storage, s.marks, "other").storage.deleteVaultBlob(ID);
		expect(s.kept.has(ID)).toBe(false);
		expect(s.kept.has("other")).toBe(true);
	});

	it("refuses a file put back after a password change, and the copy saved before it", async () => {
		const s = markStore();
		const { storage, files } = fileStore(bytes(1));
		const guard = makeSlotGuard(storage, s.marks, ID);
		await guard.check(vault(1)); // the first open after the update keeps these
		const old = files.live;
		await guard.storage.writeVaultBlob(bytes(2)); // the password changes
		await guard.storage.writeVaultBlob(bytes(2, new Uint8Array([4]))); // a save after

		files.live = old; // an older copy goes back
		await expect(guard.check(vault(1))).rejects.toThrow(OlderVaultFileError);

		// Damaged, right after the change, so the copy saved before holds the old slots.
		files.live = bytes(2);
		await guard.storage.writeVaultBlob(bytes(3));
		files.live = new Uint8Array([0]);
		files.bak = old;
		await expect(guard.storage.restoreVaultFromBackup()).rejects.toThrow(OlderVaultFileError);
	});
});
