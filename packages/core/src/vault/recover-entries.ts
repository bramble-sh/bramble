// Verified snapshot recovery for an entries blob that won't decrypt.
//
// Issue #27: a vault whose slots and entries ended up sealed under different keys DECODES fine —
// it fails later, on the outer AEAD — and both the master password and the recovery code hit that
// same wall, because they wrap the same key. The blob writer snapshots the previous bytes before
// truncating, so the copy from before the bad write is usually still good.
//
// Pure and adapter-shaped so it can be tested directly. Only an unlock that unwrapped its key from
// the file's own slot (password, emergency code, security key) recovers: a key held from before
// (biometric, another window's unlock, this session's) may be older than the file, and the copy it
// opens is then the older file.

import type { CryptoAdapter } from "../adapters/crypto";
import type { StorageAdapter } from "../adapters/storage";
import { bytesToBase64, sameBytes } from "../util/bytes";
import {
	decodeVaultBlob,
	encodeSlots,
	type PasswordSlot,
	type RecoverySlot,
	type Slot,
	type VaultBlob,
} from "../vault-format";
import { slotOpens } from "./two-factor";
import { withVaultWriteLock } from "./write-lock";

/**
 * The slot of this file that the key was just unwrapped from, or false for a key held from before. The
 * file must still have it: a slot from before a key change holds the key from before it, and that key
 * opens a copy which would undo the change. An older Bramble keeps two-factor slots through one, so for
 * "two-factor" the copy must have the file's own slots.
 */
export type KeyFromSlot = Slot | "two-factor" | false;

export interface RecoverEntriesDeps {
	crypto: Pick<CryptoAdapter, "decryptWithVek">;
	storage: Pick<StorageAdapter, "readVaultBlob" | "restoreVaultFromBackup"> &
		Partial<Pick<StorageAdapter, "readVaultBackup">>;
	/** Reported when a snapshot is actually used, so the swap is never silent. */
	onRestored?: () => void;
	/** Nothing is recovered without it. */
	keyFromSlot?: KeyFromSlot;
}

const outer = (crypto: RecoverEntriesDeps["crypto"], blob: VaultBlob) =>
	crypto.decryptWithVek(bytesToBase64(blob.entriesIv), bytesToBase64(blob.entriesCiphertext));

/** A stored copy's slots, and its payload if that opens under the key held. */
async function openStored(
	crypto: RecoverEntriesDeps["crypto"],
	read: () => Promise<Uint8Array | null>,
): Promise<{ slots: Slot[]; payload: string | null }> {
	let slots: Slot[] = [];
	try {
		const bytes = await read();
		if (!bytes) return { slots, payload: null };
		const blob = decodeVaultBlob(bytes);
		slots = blob.slots;
		// An empty copy proves nothing and would silently blank the vault.
		if (blob.entriesCiphertext.length === 0) return { slots, payload: null };
		return { slots, payload: await outer(crypto, blob) };
	} catch {
		return { slots, payload: null }; // unreadable, undecodable, or equally unopenable
	}
}

const sameSlots = (a: Slot[], b: Slot[]) => sameBytes(encodeSlots(a), encodeSlots(b));

/**
 * Decrypt the outer entries payload, falling back to the recovery snapshot when the live blob
 * won't open under the key already held.
 *
 * The snapshot must PROVE itself first: restoring is destructive (it overwrites the live file,
 * which is the user's only other copy), so a snapshot that is equally unopenable, unreadable, or
 * absent leaves everything untouched and the original error is rethrown unchanged.
 */
export async function decryptEntriesOrRecover(
	{ crypto, storage, onRestored, keyFromSlot }: RecoverEntriesDeps,
	blob: VaultBlob,
): Promise<string> {
	try {
		return await outer(crypto, blob);
	} catch (err) {
		const { readVaultBackup } = storage;
		if (!readVaultBackup || !keyFromSlot) throw err; // no snapshot store, or a key from before
		// Under the vault write lock, and from a fresh read: a save that replaced the live file
		// since the caller read it is kept, and none can land before the restore.
		return withVaultWriteLock(async () => {
			const readLive = () => openStored(crypto, () => storage.readVaultBlob());
			const readSaved = () => openStored(crypto, () => readVaultBackup());
			let live = await readLive();
			if (live.payload !== null) return live.payload;
			const saved = await readSaved();
			if (saved.payload === null) throw err;
			// The key is loaded now. For the first look it may not have been: a lock and an unlock in other
			// windows can come right before.
			live = await readLive();
			if (live.payload !== null) return live.payload;
			// Nor for this one, if the vault was locked again: then the copy doesn't open any more either.
			if ((await readSaved()).payload === null) throw err;
			const own =
				keyFromSlot === "two-factor"
					? sameSlots(live.slots, saved.slots)
					: live.slots.some((slot) => sameSlots([slot], [keyFromSlot]));
			if (!own) throw err;
			// Refused or gone by now (vault/slot-mark): nothing was swapped, so nothing opens.
			if (!(await storage.restoreVaultFromBackup())) throw err;
			onRestored?.();
			return saved.payload;
		});
	}
}

/**
 * Take back the last write where all it did was put in `dead`, a slot that `secret` opens to another
 * key than the file's. An older version of the extension could write one after a window closed in
 * the middle of changing the vault's key. The copy from before that write has the slot it replaced,
 * so what opened the vault then does again.
 */
export async function undoDeadSlot(
	{
		crypto,
		storage,
	}: {
		crypto: Pick<CryptoAdapter, "openPortableVault" | "verifyPasswordSlot">;
		storage: RecoverEntriesDeps["storage"];
	},
	dead: PasswordSlot | RecoverySlot,
	secret: string,
): Promise<boolean> {
	return withVaultWriteLock(async () => {
		const bytes = await storage.readVaultBackup?.();
		if (!bytes) return false;
		const [live, saved] = [decodeVaultBlob(await storage.readVaultBlob()), decodeVaultBlob(bytes)];
		const holds = (blob: VaultBlob) =>
			blob.slots.some((s) => "slotId" in s && sameBytes(s.slotId, dead.slotId));
		const onlySlots =
			sameBytes(live.entriesIv, saved.entriesIv) &&
			sameBytes(live.entriesCiphertext, saved.entriesCiphertext);
		if (!onlySlots || !holds(live) || holds(saved)) return false;
		if (await slotOpens(crypto, live, dead, secret)) return false;
		return storage.restoreVaultFromBackup();
	});
}
