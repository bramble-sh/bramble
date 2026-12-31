import type {
	DesktopEntryAction,
	DesktopEntryResult,
	DesktopEntryRow,
	DesktopVault,
} from "@core/adapters/desktop-entries";
import { noteSave } from "@core/backup/on-save";
import { flagValue } from "@core/dev-flags";
import type { Entry, EntryData } from "@core/hooks/useVault";
import { DEVICE_ID_KEY, ensureDeviceId, makeClock } from "@core/sync/device-clock";
import { syncKeyFor } from "@core/sync/sync-keys";
import { sameBytes } from "@core/util/bytes";
import { createEntriesBlobStore } from "@core/vault/entries-blob";
import { createEntryMutations, vaultEntriesFromPayload } from "@core/vault/entry-mutations";
import {
	entryDataSchema,
	KNOWN_ENTRY_TYPES,
	normalizeEntryData,
} from "@core/vault/entry-normalize";
import { makeVaultScopedStorage } from "@core/vault/scoped-storage";
import { makeSlotGuard } from "@core/vault/slot-mark";
import {
	displayLabel,
	listedVaults,
	parseRegistry,
	VAULT_REGISTRY_KEY,
} from "@core/vault/vault-registry";
import { decodeVaultBlob } from "@core/vault-format";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { desktopAutofill } from "./autofill";
import { cryptoFor } from "./crypto";
import { desktopSlotMarks } from "./slot-marks";
import { desktopStorage, writeDesktopVault } from "./storage";
import { changed } from "./vault-session";

interface Work {
	ticket: number;
	ids: string[];
	action: DesktopEntryAction;
}

export function desktopRow(entry: Entry): DesktopEntryRow[] {
	if (!KNOWN_ENTRY_TYPES.has(entry.type) || entry.type === "unlock-key") return [];
	const { id, name, type, tags, createdAt, updatedAt, lastUsedAt } = entry;
	const hosts =
		entry.type === "login"
			? entry.urls.flatMap((url) => {
					try {
						return [new URL(url.includes("://") ? url : `https://${url}`).hostname];
					} catch {
						return [];
					}
				})
			: [];
	const secondary =
		entry.type === "login" ? entry.username : entry.type === "card" ? (entry.brand ?? "") : "";
	return [
		{
			id,
			name,
			type,
			tags,
			createdAt,
			updatedAt,
			lastUsedAt,
			archived: entry.archivedAt !== undefined,
			secondary,
			hosts,
		},
	];
}

/** Entries used by the authenticator and its private keys never leave the desktop. */
export function editableData(raw: unknown): EntryData {
	const data = entryDataSchema.parse(raw);
	if (data.type === "unlock-key") throw new Error("unavailable");
	if (data.type === "login") {
		delete data.passkeys;
		delete data.passwordChangelog;
		delete data.breach;
		delete data.strength;
		delete data.riskAccepted;
	}
	delete data.createdAt;
	delete data.updatedAt;
	delete data.lastUsedAt;
	delete data.archivedAt;
	delete data.itemStamps;
	delete data.partStamps;
	delete data.partStampsAt;
	return data;
}

// Read without restoring a backup or modifying an unreadable vault on the browser's behalf.
async function snapshot(id: string, ticket: number, entryId?: string) {
	const crypto = cryptoFor(id);
	const scoped = makeVaultScopedStorage(
		{
			...desktopStorage,
			writeVaultBlob: (blob) => writeDesktopVault(blob, id, ticket),
		},
		id,
	);
	const guard = makeSlotGuard(scoped, desktopSlotMarks, id);
	const storage = guard.storage;
	const readDecodedBlob = async () => {
		const blob = decodeVaultBlob(await storage.readVaultBlob());
		await guard.check(blob);
		return { blob };
	};
	const source = await readDecodedBlob();
	const store = createEntriesBlobStore({ crypto, storage, readDecodedBlob: async () => source });
	const payload = await store.readEntriesPayload();
	const records = payload.entries.filter((item) => entryId === undefined || item.id === entryId);
	const plain = await crypto.decryptEntries(
		records.map(({ ciphertext, iv, wrappedDek, dekIv }) => ({ ciphertext, iv, wrappedDek, dekIv })),
	);
	const entries = records.map((record, i) => {
		if (!plain[i]) throw new Error("unavailable");
		return { ...normalizeEntryData(JSON.parse(plain[i]!)), id: record.id };
	});
	return {
		crypto,
		storage,
		payload,
		entries,
		readDecodedBlob,
		diskSeen: source.blob.entriesCiphertext,
	};
}

class Changed extends Error {}

export async function serveOperation({ ticket, ids, action }: Work): Promise<DesktopEntryResult> {
	if (!flagValue("severalVaults")) return { kind: "unavailable" };
	const registry = parseRegistry(await desktopStorage.getMeta(VAULT_REGISTRY_KEY));
	const vaults = listedVaults(registry)
		.map((v, i) => ({ id: v.id, name: displayLabel(v, i), color: v.color }))
		.filter((v) => ids.includes(v.id));
	if (action.kind === "list") {
		const list: DesktopVault[] = [];
		for (const vault of vaults) {
			const { entries } = await snapshot(vault.id, ticket);
			list.push({ ...vault, rows: entries.flatMap(desktopRow) });
		}
		return { kind: "list", vaults: list };
	}
	const id = action.vault;
	if (!vaults.some((v) => v.id === id)) return { kind: "unavailable" };
	const state = await snapshot(id, ticket, action.kind === "read" ? action.id : undefined);
	const { crypto, storage, payload, entries, diskSeen } = state;
	const before = vaultEntriesFromPayload(payload, entries);
	const old = action.kind === "add" ? undefined : entries.find((e) => e.id === action.id);
	if (action.kind !== "add") {
		if (!old || old.type === "unlock-key") return { kind: "changed" };
		const revision = JSON.stringify(before.stamps.get(action.id));
		if (action.kind === "read") {
			return {
				kind: "entry",
				revision,
				entry: {
					...editableData(old),
					id: old.id,
					createdAt: old.createdAt,
					updatedAt: old.updatedAt,
					archivedAt: old.archivedAt,
				},
			};
		}
		if (action.revision !== revision || before.conflicts.some((e) => e.id === action.id))
			return { kind: "changed" };
	}
	const data = editableData(action.data);
	if (old && old.type !== data.type) return { kind: "changed" };
	if (old?.type === "login" && data.type === "login") {
		data.passkeys = old.passkeys;
		if (old.password === data.password) {
			data.breach = old.breach;
			data.strength = old.strength;
			data.riskAccepted = old.riskAccepted;
		}
	}
	if (old) data.archivedAt = old.archivedAt;
	const key = syncKeyFor(DEVICE_ID_KEY, id);
	const clock = makeClock(
		await ensureDeviceId(
			() => storage.getMeta<string>(key),
			(_, value) => storage.setMeta(key, value),
		),
	);
	for (const item of [...payload.entries, ...(payload.conflicts ?? []), ...payload.tombstones]) {
		clock.witness(item.hlc);
		for (const stamp of Object.values(item.vv ?? {})) clock.witness(stamp);
	}
	for (const setting of Object.values(payload.settings ?? {})) clock.witness(setting.hlc);
	const mutations = createEntryMutations({
		crypto,
		storage,
		autofill: desktopAutofill.withVault!(id),
		clock: async () => clock,
		readDecodedBlob: async () => {
			const read = await state.readDecodedBlob();
			if (!sameBytes(read.blob.entriesCiphertext, diskSeen)) throw new Changed();
			return read;
		},
	});
	const current = { ...before, diskSeen };
	try {
		if (action.kind === "add") await mutations.add(current, data);
		else await mutations.update(current, action.id, data);
	} catch (e) {
		if (e instanceof Changed) return { kind: "changed" };
		throw e;
	}
	changed(id);
	await noteSave(storage, id).catch(() => {});
	return { kind: "saved" };
}

export async function serveDesktopEntries() {
	const take = async () => {
		const work = await invoke<Work | null>("desktop_entries_take");
		if (!work) return;
		const result = await serveOperation(work).catch(() => ({ kind: "unavailable" }));
		await invoke("desktop_entries_reply", { ticket: work.ticket, result });
	};
	const drain = () => void take().catch(() => {});
	const off = await listen("desktop-entries", drain);
	import.meta.hot?.dispose(off);
	drain();
}
