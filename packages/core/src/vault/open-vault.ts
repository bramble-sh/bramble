// Reading and opening a vault, headless: the steps every app takes between "the vault's file" and
// "its entries on screen". useVault binds these to its state; the command-line app (clients/cli)
// calls them as they are. Moved out of hooks/useVault.tsx unchanged; see docs/cli.md.

import type { CryptoAdapter } from "../adapters/crypto";
import type { StorageAdapter } from "../adapters/storage";
import type { Entry } from "../hooks/useVault";
import {
	COMBINE_CONCURRENT_EDITS,
	combinePayload,
	decodeEntriesPayload,
	type EntriesPayload,
	emptyEntriesPayload,
	type HybridClock,
	keepOpenable,
	mergeEntriesPayload,
} from "../sync";
import { sealOf } from "../sync/entry-version";
import { UserFacingError } from "../util/user-facing-error";
import { decodeVaultBlob, type EncryptedEntry, type VaultBlob } from "../vault-format";
import { createEntriesBlobStore } from "./entries-blob";
import { normalizeEntryData } from "./entry-normalize";
import { quarantineEntries } from "./quarantine";
import { decryptEntriesOrRecover, type KeyFromSlot } from "./recover-entries";
import { OlderVaultFileError, type SlotGuard } from "./slot-mark";
import { vaultWriteLockHeldHere, withVaultWriteLock } from "./write-lock";

export interface ReadVaultDeps {
	storage: Pick<StorageAdapter, "readVaultBlob" | "restoreVaultFromBackup">;
	slotGuard: Pick<SlotGuard, "check">;
	/** The live file didn't decode and its snapshot was put back. */
	onRestored?: () => void;
	/** Turns an OlderVaultFileError into what the caller throws (the UI's own message). */
	olderFile?: (e: unknown) => unknown;
	/** The file read and its slots passed the check. */
	onRead?: () => void;
}

/** Read+decode the vault, falling back to the backup snapshot on decode failure. */
export function makeReadDecodedBlob(
	deps: ReadVaultDeps,
): () => Promise<{ bytes: Uint8Array; blob: VaultBlob }> {
	const { storage, slotGuard } = deps;
	const olderFile = deps.olderFile ?? ((e: unknown) => e);
	const sawRestoredCopy = () => deps.onRestored?.();
	return async () => {
		const tryDecode = async () => {
			const bytes = await storage.readVaultBlob();
			return { bytes, blob: decodeVaultBlob(bytes) };
		};
		let read: Awaited<ReturnType<typeof tryDecode>>;
		try {
			read = await tryDecode();
		} catch (firstError) {
			// Under the write lock, and only if the file is still damaged: a save since the read is
			// kept. A writer here may be this read's own caller, so then it goes back without it.
			const restore = async () => {
				try {
					return await tryDecode();
				} catch {}
				const restored = await storage.restoreVaultFromBackup().catch((e: unknown) => {
					if (e instanceof OlderVaultFileError) throw olderFile(e);
					return false;
				});
				if (!restored) throw firstError;
				sawRestoredCopy();
				return tryDecode();
			};
			read = vaultWriteLockHeldHere() ? await restore() : await withVaultWriteLock(restore);
		}
		await slotGuard.check(read.blob).catch((e: unknown) => {
			throw olderFile(e);
		});
		deps.onRead?.();
		return read;
	};
}

export interface OpenEntriesDeps {
	crypto: CryptoAdapter;
	storage: StorageAdapter;
	readDecodedBlob: () => Promise<{ blob: VaultBlob }>;
	/** This device's clock, advanced past every stamp read so its next write orders after them. */
	clock: () => Promise<HybridClock>;
	/** The vault was recovered from its snapshot. */
	onRestored?: () => void;
	/** As in ReadVaultDeps. */
	olderFile?: (e: unknown) => unknown;
}

export interface OpenedEntries {
	/** The entries ciphertext this open read, for a later save to merge against. */
	diskSeen: Uint8Array;
	/** Null for a vault that has never held an entry. */
	payload: EntriesPayload | null;
	decrypted: Entry[];
}

/** Far more than one key change needs: past this, something else is wrong. */
const MAX_READS = 5;

/**
 * Decrypt a vault's entries: recover a file that decodes but won't decrypt, combine versions that
 * changed different parts (and write that back), advance the clock, decrypt in one call, and set
 * aside entries this key can't open. Null when `superseded` says the caller has moved on.
 */
export async function openEntries(
	deps: OpenEntriesDeps,
	targetId: string | null | undefined,
	superseded?: () => boolean,
	keyFromSlot: KeyFromSlot = false,
): Promise<OpenedEntries | null> {
	for (let read = 0; read < MAX_READS; read++) {
		const opened = await readOnce(deps, targetId, superseded, keyFromSlot);
		if (opened !== "changed") return opened;
	}
	throw new Error("the vault kept changing while it was being opened");
}

/** One read of the file. "changed": its key changed meanwhile, so what it read is out of date. */
async function readOnce(
	deps: OpenEntriesDeps,
	targetId: string | null | undefined,
	superseded: (() => boolean) | undefined,
	keyFromSlot: KeyFromSlot,
): Promise<OpenedEntries | null | "changed"> {
	const { crypto, storage, readDecodedBlob } = deps;
	const ensureClock = deps.clock;
	const sawRestoredCopy = deps.onRestored;
	const olderFile = deps.olderFile ?? ((e: unknown) => e);
	const { blob } = await readDecodedBlob();
	const diskSeen = blob.entriesCiphertext;
	if (diskSeen.length === 0) return { diskSeen, payload: null, decrypted: [] as Entry[] };
	// A blob that decodes but won't decrypt is the issue-#27 signature; recover from the
	// verified snapshot where one exists. See vault/recover-entries.
	const outerJson = await decryptEntriesOrRecover(
		{ crypto, storage, onRestored: sawRestoredCopy, keyFromSlot },
		blob,
	).catch((e: unknown) => {
		throw olderFile(e);
	});
	// The blob decrypted, so the key is right; a decode failure here means the
	// payload shape is from an incompatible (older) format. Surface an actionable
	// message instead of leaking raw decoder/zod internals to the unlock screen.
	let payload: EntriesPayload;
	try {
		// Canonical before anything reads it: a quarantine can leave siblings with nothing shown.
		payload = mergeEntriesPayload(decodeEntriesPayload(outerJson), emptyEntriesPayload());
	} catch (e) {
		console.error("[vault] entries payload failed to decode:", e);
		throw new UserFacingError(
			"This vault was created by an incompatible version and can't be opened. Its data format has changed.",
		);
	}
	// Siblings that changed different parts open as one version, written back so peers
	// converge on it. A failure leaves them a conflict, as before combining.
	if (COMBINE_CONCURRENT_EDITS) {
		const opens = async (entries: EncryptedEntry[]) =>
			(await crypto.decryptEntries(entries.map(sealOf))).map((p) => p != null);
		try {
			const combined = await combinePayload(payload, crypto);
			if (combined.stamps.length > 0) {
				const store = createEntriesBlobStore({
					crypto,
					storage,
					readDecodedBlob,
				});
				// Into what's on disk now, under the vault write lock: another context may have
				// saved while this combined, and none can save between this read and the write.
				payload = await withVaultWriteLock(async () => {
					const disk = await store.readEntriesPayload();
					const current = mergeEntriesPayload(
						disk,
						await keepOpenable(combined.payload, disk, opens),
					);
					await store.writeEntriesBlob(current);
					return current;
				});
			}
		} catch (e) {
			console.warn("[vault] combining siblings on load failed; keeping the conflict:", e);
		}
	}
	// Advance this device's clock past every stamp it just read, so the next
	// local write is causally ordered after them.
	const clock = await ensureClock();
	for (const v of [...payload.entries, ...(payload.conflicts ?? []), ...payload.tombstones]) {
		clock.witness(v.hlc);
		for (const stamp of Object.values(v.vv ?? {})) clock.witness(stamp);
	}
	for (const rec of Object.values(payload.settings ?? {})) clock.witness(rec.hlc);
	// One decrypt call for the whole vault: on the extension that is a single
	// offscreen round-trip instead of one per entry (~1s -> a fraction on large
	// vaults). Plaintexts come back in the same order as the entries.
	const plaintexts = await crypto.decryptEntries(payload.entries.map(sealOf));
	if (superseded?.()) return null;
	// Decode everything readable BEFORE any write: a failed open must leave the vault as it was.
	const unreadable: EncryptedEntry[] = [];
	const decrypted: Entry[] = [];
	payload.entries.forEach((enc, i) => {
		const plaintext = plaintexts[i];
		if (plaintext == null) {
			unreadable.push(enc);
			return;
		}
		decrypted.push({ id: enc.id, ...normalizeEntryData(JSON.parse(plaintext)) });
	});
	if (unreadable.length > 0) {
		const { readQuarantine, writeQuarantine } = storage;
		if (!targetId || !readQuarantine || !writeQuarantine) {
			throw new Error("no quarantine store for this vault");
		}
		const setAside = await quarantineEntries(
			{
				crypto,
				storage: { readQuarantine, writeQuarantine },
				store: createEntriesBlobStore({
					crypto,
					storage,
					readDecodedBlob,
				}),
				vaultId: targetId,
			},
			unreadable,
		);
		if (setAside > 0) {
			console.warn(`[vault] set aside ${setAside} entries this vault can't decrypt`);
		}
		if (setAside < unreadable.length) return "changed";
	}
	return { diskSeen, payload, decrypted };
}
