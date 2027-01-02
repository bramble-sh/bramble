// Entries a vault can't decrypt are set aside here instead of failing the whole vault. They stay
// sealed as they arrived, are never synced or shown, and are kept until the vault is deleted, so
// a later rescue can still reach them. See docs/sync-vault-pinning-and-quarantine.md.

import type { CryptoAdapter } from "../adapters/crypto";
import type { StorageAdapter } from "../adapters/storage";
import { entryVersionKey, sealOf } from "../sync/entry-version";
import type { EncryptedEntry } from "../vault-format";
import type { EntriesBlobStore } from "./entries-blob";
import { withVaultWriteLock } from "./write-lock";

export type QuarantinedEntry = EncryptedEntry & { quarantinedAt: number };
/** A previous store this code couldn't read, kept raw rather than overwritten or blocking the open. */
export type UnreadableStore = { unreadableStore: string; quarantinedAt: number };
/** A mailbox message that failed to verify or open, or came from a revoked device, kept whole. */
export type QuarantinedMessage = {
	/** The body as it arrived, base64. */
	mailboxMessage: string;
	mailboxId: string;
	messageId: string;
	sender: string;
	reason: "malformed" | "bad_signature" | "unopenable" | "bad_plaintext" | "revoked_sender";
	quarantinedAt: number;
};
export type QuarantineRecord = QuarantinedEntry | UnreadableStore | QuarantinedMessage;
export type QuarantineStore = Required<Pick<StorageAdapter, "readQuarantine" | "writeQuarantine">>;
type QuarantineDeps = { storage: QuarantineStore; vaultId: string; now?: number };

type EntryCrypto = Pick<CryptoAdapter, "encryptEntry" | "decryptEntries">;

/**
 * Set aside entries this vault can't open, then rewrite the vault without them. Each is tried once
 * more as the file has it by then: a key change since it was read seals it again under the key now
 * loaded. Returns how many it set aside.
 */
export async function quarantineEntries(
	deps: QuarantineDeps & { store: EntriesBlobStore; crypto: EntryCrypto },
	unreadable: EncryptedEntry[],
): Promise<number> {
	// Under the vault write lock: no save, other quarantine or key change lands between a read and
	// its write.
	return withVaultWriteLock(async () => {
		// Re-read so a merge that landed since the load survives the rewrite.
		const current = await deps.store.readEntriesPayload();
		const suspects = new Set(unreadable.map(entryVersionKey));
		const strays = await unopenable(
			deps.crypto,
			// Siblings too: one is shown when its displayed version was set aside before.
			[...current.entries, ...(current.conflicts ?? [])].filter((e) =>
				suspects.has(entryVersionKey(e)),
			),
		);
		if (strays.length === 0) return 0;
		// Store first: a failed rewrite then leaves a copy in both places, never in neither.
		await addRecords(deps, strays, []);
		const drop = new Set(strays.map(entryVersionKey));
		const keep = (e: EncryptedEntry) => !drop.has(entryVersionKey(e));
		await deps.store.writeEntriesBlob({
			...current,
			entries: current.entries.filter(keep),
			...(current.conflicts ? { conflicts: current.conflicts.filter(keep) } : {}),
		});
		return drop.size;
	});
}

/** Those of `entries` that don't open. The outer layer opened under this key, so failures are stray
 * entries unless this device can't decrypt entries at all: a fresh probe tells the two apart. */
async function unopenable(
	crypto: EntryCrypto,
	entries: EncryptedEntry[],
): Promise<EncryptedEntry[]> {
	if (entries.length === 0) return [];
	const probe = await crypto.encryptEntry("{}");
	const [probed, ...opened] = await crypto.decryptEntries([probe, ...entries.map(sealOf)]);
	if (probed == null) throw new Error("entry decryption is failing on this device");
	return entries.filter((_, i) => opened[i] == null);
}

/** Add records without touching the vault: for things that never landed in it. */
export async function appendQuarantine(
	deps: QuarantineDeps,
	add: { entries?: EncryptedEntry[]; messages?: Omit<QuarantinedMessage, "quarantinedAt">[] },
): Promise<void> {
	await withVaultWriteLock(() => addRecords(deps, add.entries ?? [], add.messages ?? []));
}

async function addRecords(
	deps: QuarantineDeps,
	entries: EncryptedEntry[],
	messages: Omit<QuarantinedMessage, "quarantinedAt">[],
): Promise<void> {
	const now = deps.now ?? Date.now();
	const kept = parseStore(await deps.storage.readQuarantine(deps.vaultId), now);
	const known = new Set([
		...kept.filter(isEntryRecord).map(entryVersionKey),
		...kept.filter(isMessageRecord).map(messageKey),
	]);
	const fresh = (key: string) => {
		if (known.has(key)) return false;
		known.add(key);
		return true;
	};
	const added = [
		...entries.filter((e) => fresh(entryVersionKey(e))),
		...messages.filter((m) => fresh(messageKey(m))),
	].map((r) => ({ ...r, quarantinedAt: now }));
	if (added.length > 0) {
		await deps.storage.writeQuarantine(JSON.stringify([...kept, ...added]), deps.vaultId);
	}
}

const isEntryRecord = (r: unknown): r is QuarantinedEntry =>
	typeof r === "object" && r !== null && "id" in r && "hlc" in r;

const isMessageRecord = (r: unknown): r is QuarantinedMessage =>
	typeof r === "object" && r !== null && "mailboxMessage" in r;

const messageKey = (m: { mailboxId: string; messageId: string }) =>
	`message|${m.mailboxId}|${m.messageId}`;

/** The stored records, or a damaged store carried forward whole so nothing in it is lost. */
function parseStore(raw: string | null, now: number): unknown[] {
	if (raw === null) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (Array.isArray(parsed)) return parsed;
	} catch {}
	return [{ unreadableStore: raw, quarantinedAt: now }];
}
