// A vault's unlock methods (its slots) sit in its file in the clear, and nothing in the file says
// how recent they are. An older copy put back over it, or the copy saved before the last save
// restored over a damaged file, would bring back a master password, security key or recovery code
// the user replaced. So this device keeps a mark of the slots it last wrote outside the file, in
// the platform's protected store, and refuses a file holding any others. Slots never sync, so every
// change to them is made on this device, through here. See "Older files" in docs/vault-format.md.

import type { SlotMarkAdapter } from "../adapters/slot-marks";
import type { StorageAdapter } from "../adapters/storage";
import { sha256Hex } from "../util/hash";
import { decodeVaultBlob, encodeSlots, type VaultBlob } from "../vault-format";

/** Which copy holds slots this device didn't last write: the live file, or the copy saved before it. */
export type OlderCopy = "live" | "snapshot";

export class OlderVaultFileError extends Error {
	constructor(
		readonly copy: OlderCopy,
		message = "This vault's file is older than the last one saved on this device.",
	) {
		super(message);
		this.name = "OlderVaultFileError";
	}
}

/** The slots last written, and the ones a write in progress is putting in. Digests only: a
 * Windows credential holds 2560 bytes. */
interface Mark {
	slots: string;
	next?: string;
}

/** SHA-256 of a vault's slots, encoded as they are in its file. */
export const slotDigest = (blob: Pick<VaultBlob, "slots">): Promise<string> =>
	sha256Hex(encodeSlots(blob.slots));

const digestOf = async (bytes: Uint8Array) => slotDigest(decodeVaultBlob(bytes));

function parse(raw: string | null): Mark | null {
	if (!raw) return null;
	try {
		const m = JSON.parse(raw) as Partial<Mark>;
		if (typeof m.slots !== "string") return null;
		return typeof m.next === "string" ? { slots: m.slots, next: m.next } : { slots: m.slots };
	} catch {
		return null;
	}
}

/** The mark; null when none is kept yet; undefined when the store can't be read here or now (a
 * Linux desktop with no keyring, a locked phone), and nothing is checked. */
async function readMark(marks: SlotMarkAdapter, vaultId: string): Promise<Mark | null | undefined> {
	try {
		return parse(await marks.get(vaultId));
	} catch {
		return undefined;
	}
}

const holds = (mark: Mark, digest: string) => digest === mark.slots || digest === mark.next;

const markOf = (mark: Mark) => JSON.stringify(mark);

/** Best effort: a later check settles it again. */
const settle = (marks: SlotMarkAdapter, vaultId: string, digest: string) =>
	marks.set(vaultId, markOf({ slots: digest })).catch(() => {});

/**
 * Throws OlderVaultFileError unless `blob` holds the slots this device last wrote. The first check
 * of a vault with no mark keeps its slots: a vault from before the mark, or a new one.
 */
export async function checkSlotMark(
	marks: SlotMarkAdapter | undefined,
	vaultId: string | null | undefined,
	blob: Pick<VaultBlob, "slots">,
	copy: OlderCopy = "live",
): Promise<void> {
	if (!marks || !vaultId) return;
	const mark = await readMark(marks, vaultId);
	if (mark === undefined) return;
	const digest = await slotDigest(blob);
	if (mark !== null && !holds(mark, digest)) throw new OlderVaultFileError(copy);
	if (mark === null || mark.next !== undefined) await settle(marks, vaultId, digest);
}

export interface SlotGuard {
	/** The vault's storage, keeping the mark up to date with every write that changes slots. */
	storage: StorageAdapter;
	/** Throws OlderVaultFileError unless `blob` holds the slots this device last wrote. */
	check(blob: Pick<VaultBlob, "slots">): Promise<void>;
	/** Put back the copy from before this device's own write, which just failed, and the mark with
	 * it. Only a copy holding `before`'s slots, the ones read before that write: any other copy is
	 * not the one that write saved. */
	undoWrite(before: Pick<VaultBlob, "slots">): Promise<boolean>;
	/** The user chose to open an older file anyway: its slots become the ones kept to. */
	accept(copy: OlderCopy): Promise<void>;
}

/** `storage` addressing `vaultId` when a call names none, as makeVaultScopedStorage does. */
export function makeSlotGuard(
	storage: StorageAdapter,
	marks: SlotMarkAdapter | undefined,
	vaultId: string | null | undefined,
): SlotGuard {
	const check = (blob: Pick<VaultBlob, "slots">) => checkSlotMark(marks, vaultId, blob);
	const guarded: StorageAdapter = !marks
		? storage
		: {
				...storage,
				async writeVaultBlob(bytes, id) {
					const target = id ?? vaultId;
					const mark = target ? await readMark(marks, target) : undefined;
					if (!target || mark === undefined) return storage.writeVaultBlob(bytes, id);
					const digest = await digestOf(bytes);
					if (mark?.slots === digest && mark.next === undefined) {
						return storage.writeVaultBlob(bytes, id);
					}
					if (mark !== null && !holds(mark, digest)) {
						// New slots replace the ones this device last wrote, never an older file's.
						const onDisk = await storage
							.readVaultBlob(id)
							.then(digestOf)
							.catch(() => null);
						if (onDisk !== null && !holds(mark, onDisk)) throw new OlderVaultFileError("live");
						// Before the write, or a file holding them would be refused as older. A store that
						// can't take it stops the write for the same reason.
						await marks.set(target, markOf({ slots: mark.slots, next: digest }));
					}
					await storage.writeVaultBlob(bytes, id);
					await settle(marks, target, digest);
				},
				async restoreVaultFromBackup(id) {
					const target = id ?? vaultId;
					const mark = target ? await readMark(marks, target) : undefined;
					if (mark && storage.readVaultBackup) {
						const saved = await storage.readVaultBackup(id);
						const digest = saved && (await digestOf(saved).catch(() => null));
						// A copy that won't decode isn't worth the live file it would replace.
						if (!digest) return false;
						if (!holds(mark, digest)) throw new OlderVaultFileError("snapshot");
					}
					return storage.restoreVaultFromBackup(id);
				},
				async deleteVaultBlob(id) {
					await storage.deleteVaultBlob(id);
					await marks.remove(id).catch(() => {});
				},
			};
	return {
		storage: guarded,
		check,
		async undoWrite(before) {
			const expected = await slotDigest(before);
			const holdsExpected = (bytes: Promise<Uint8Array | null>) =>
				bytes
					.then((b) => b && digestOf(b))
					.then((digest) => digest === expected)
					.catch(() => false);
			if (storage.readVaultBackup && !(await holdsExpected(storage.readVaultBackup()))) {
				return false;
			}
			if (!(await storage.restoreVaultFromBackup())) return false;
			// Checked again once it's back, as the copy could have been swapped in between.
			if (!(await holdsExpected(storage.readVaultBlob()))) return false;
			if (marks && vaultId) await settle(marks, vaultId, expected);
			return true;
		},
		async accept(copy) {
			if (copy === "snapshot" && !(await storage.restoreVaultFromBackup())) {
				throw new Error("the saved copy is gone");
			}
			const digest = await digestOf(await storage.readVaultBlob());
			if (marks && vaultId) await marks.set(vaultId, markOf({ slots: digest }));
		},
	};
}
