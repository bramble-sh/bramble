// Test-only: EntryMutations wired to a fake crypto/storage/autofill and an in-memory "disk" that
// round-trips through the real vault encode/decode. Shared by entry-mutations and the sync tests.

import {
	decodeEntriesPayload,
	type EntriesPayload,
	encodeEntriesPayload,
	type FileRecord,
	HybridClock,
} from "../sync";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	LEN_IV,
	LEN_SALT,
	LEN_SLOT_ID,
	LEN_VERIFIER,
	LEN_WRAP_IV,
	LEN_WRAPPED_VEK,
	type PasswordSlot,
	SLOT_KIND_PASSWORD,
} from "../vault-format";
import { createEntryMutations, vaultEntriesFromPayload } from "./entry-mutations";
import { type OpenEntriesDeps, openEntries } from "./open-vault";
import type { QuarantinedEntry } from "./quarantine";
import { withVaultWriteLock } from "./write-lock";

const te = new TextEncoder();
const td = new TextDecoder();

function fillBytes(length: number, base = 0): Uint8Array {
	const arr = new Uint8Array(length);
	for (let i = 0; i < length; i++) arr[i] = (base + i) & 0xff;
	return arr;
}

function passwordSlot(): PasswordSlot {
	return {
		kind: SLOT_KIND_PASSWORD,
		slotId: fillBytes(LEN_SLOT_ID, 0x10),
		salt: fillBytes(LEN_SALT, 0x20),
		verifier: fillBytes(LEN_VERIFIER, 0x30),
		wrapIv: fillBytes(LEN_WRAP_IV, 0x40),
		wrappedVek: fillBytes(LEN_WRAPPED_VEK, 0x50),
	};
}

function emptyVaultBytes(): Uint8Array {
	return encodeVaultBlob({
		slots: [passwordSlot()],
		entriesIv: fillBytes(LEN_IV, 0x70),
		entriesCiphertext: new Uint8Array(0),
	});
}

// Wires the module to a fake crypto/storage/autofill plus an in-memory "disk"
// that round-trips through the real encode/decode, so the persist primitive is
// exercised end to end. The clock is a real HybridClock with a frozen wall time,
// so stamps differ only by their monotonic counter.
/** One vault's bytes, which several harnesses can share as writers of the same vault, with the key
 * they all seal under, as an app's windows do, and what was set aside from it. */
export interface VaultDisk {
	bytes: Uint8Array;
	key: string;
	quarantine: string | null;
}

/** The key until `changeKey`: its outer layer is plain text, which tests read past. */
const FIRST_KEY = "ct";
const outerPrefix = (key: string) => (key === FIRST_KEY ? "" : `${key}|`);

export function vaultDisk(): VaultDisk {
	return { bytes: emptyVaultBytes(), key: FIRST_KEY, quarantine: null };
}

/** Whether an attachment opens: its record's key names the vault key it is under. */
export const fileOpens = (disk: VaultDisk) => (f: Pick<FileRecord, "wrappedFek">) =>
	f.wrappedFek.startsWith(`${disk.key}:`);

/**
 * What Rotate secret and Pair again do to the vault, under the lock they hold: a new key for every
 * window, then each version and attachment key that opened, sealed again at the stamp it had.
 */
export const changeKey = (disk: VaultDisk, key = "ct2") =>
	withVaultWriteLock(async () => {
		const blob = decodeVaultBlob(disk.bytes);
		const old = disk.key;
		const text = td.decode(blob.entriesCiphertext).slice(outerPrefix(old).length);
		const { conflicts, files, ...rest } = decodeEntriesPayload(text);
		const again = (sealed: string) =>
			sealed.startsWith(`${old}:`) ? `${key}${sealed.slice(old.length)}` : sealed;
		const version = <T extends { ciphertext: string }>(e: T) => ({
			...e,
			ciphertext: again(e.ciphertext),
		});
		const next: EntriesPayload = {
			...rest,
			entries: rest.entries.map(version),
			...(conflicts && { conflicts: conflicts.map(version) }),
			...(files && { files: files.map((f) => ({ ...f, wrappedFek: again(f.wrappedFek) })) }),
		};
		disk.key = key;
		disk.bytes = encodeVaultBlob({
			...blob,
			entriesCiphertext: te.encode(outerPrefix(key) + encodeEntriesPayload(next)),
		});
	});

export function harness(
	now: () => number = () => 1000,
	node = "device-a",
	disk: VaultDisk = vaultDisk(),
) {
	return harnessOn(disk, now, node);
}

/**
 * Two windows on one vault, as the extension's popup and a Settings window are: one disk and one
 * device, each with its own memory, its own record of what the disk held, and its own clock.
 */
export function twoWindows() {
	const disk = vaultDisk();
	const open = () => {
		let reloads = 0;
		const notified = { count: 0 };
		const duringIndex: { run: (() => Promise<unknown>) | null } = { run: null };
		const win = harnessOn(disk, () => 1000, "device-a", {
			duringIndex,
			onDiskMerged: () => {
				reloads++;
			},
			notifyExternalChange: () => {
				notified.count++;
			},
		});
		return {
			...win,
			notified,
			duringIndex,
			reloads: () => reloads,
			/** What opening the vault does: memory and its record of the disk, from one read. */
			load: async () => {
				const { blob } = decodeBlob(disk.bytes);
				const payload = await win.mutations.readEntriesPayload();
				const plaintexts = await win.crypto.decryptEntries(payload.entries);
				const decrypted = payload.entries.map((enc, i) => ({
					id: enc.id,
					...JSON.parse(plaintexts[i] as string),
				}));
				return {
					...vaultEntriesFromPayload(payload, decrypted),
					diskSeen: blob.entriesCiphertext,
				};
			},
		};
	};
	return { first: open(), second: open(), disk };
}

function decodeBlob(bytes: Uint8Array) {
	return { blob: decodeVaultBlob(bytes) };
}

/** Short, for a test that waits it out. */
const SAVE_WAIT = { ms: 20, refused: () => new Error("busy") };

function harnessOn(
	disk: VaultDisk,
	now: () => number,
	node: string,
	window?: {
		duringIndex: { run: (() => Promise<unknown>) | null };
		onDiskMerged: () => void;
		notifyExternalChange: () => void;
	},
) {
	let writes = 0;
	const indexCalls: unknown[][] = [];
	const crypto = {
		encryptEntry: async (json: string) => ({
			ciphertext: `${disk.key}:${json}`,
			iv: "iv",
			wrappedDek: "wd",
			dekIv: "di",
		}),
		encryptWithVek: async (plaintext: string) => ({
			iv: bytesToBase64(fillBytes(LEN_IV)),
			ciphertext: bytesToBase64(te.encode(outerPrefix(disk.key) + plaintext)),
		}),
		decryptWithVek: async (_iv: string, ciphertext: string) => {
			const text = td.decode(base64ToBytes(ciphertext));
			const prefix = outerPrefix(disk.key);
			if (!text.startsWith(`${prefix}{`)) throw new Error("wrong key");
			return text.slice(prefix.length);
		},
		decryptEntries: async (ps: { ciphertext: string }[]) =>
			ps.map((p) =>
				p.ciphertext.startsWith(`${disk.key}:`) ? p.ciphertext.slice(disk.key.length + 1) : null,
			),
		...(window ? { notifyExternalChange: window.notifyExternalChange } : {}),
	};
	const storage = {
		readVaultBlob: async () => disk.bytes,
		writeVaultBlob: async (bytes: Uint8Array) => {
			disk.bytes = bytes;
			writes++;
		},
		readQuarantine: async () => disk.quarantine,
		writeQuarantine: async (json: string) => {
			disk.quarantine = json;
		},
	};
	const sshKeyCalls: { id: string }[][] = [];
	const autofill = {
		setIndex: async (entries: { type: string }[]) => {
			indexCalls.push(entries);
			await window?.duringIndex.run?.();
		},
		setSshKeys: async (keys: { id: string }[]) => {
			sshKeyCalls.push(keys);
		},
	};
	const readDecodedBlob = async () => decodeBlob(disk.bytes);
	const c = new HybridClock(node, now);
	const mutations = createEntryMutations({
		crypto,
		storage,
		autofill,
		readDecodedBlob,
		clock: async () => c,
		...(window
			? {
					onDiskMerged: window.onDiskMerged,
					saveWait: SAVE_WAIT,
					checkFile: async (f) => {
						if (!fileOpens(disk)(f)) throw SAVE_WAIT.refused();
					},
				}
			: {}),
	});
	return {
		mutations,
		writes: () => writes,
		indexCalls,
		sshKeyCalls,
		crypto,
		clock: c,
		/** The vault opened as an app opens it. */
		open: () =>
			openEntries(
				{ crypto, storage, readDecodedBlob, clock: async () => c } as unknown as OpenEntriesDeps,
				"v1",
			),
		/** The entries set aside from it so far. */
		setAside: () => JSON.parse(disk.quarantine ?? "[]") as QuarantinedEntry[],
	};
}
