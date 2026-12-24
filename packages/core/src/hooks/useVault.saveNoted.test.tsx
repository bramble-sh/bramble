/** @vitest-environment happy-dom */
// What counts as a save for backups made after one: what the user adds or changes, and never a
// use, a check or a deletion. See backup/on-save.
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { backupTargetsKeyFor } from "../backup/config";
import { savedAtKeyFor } from "../backup/on-save";
import type { Platform } from "../context/PlatformContext";
import type { EntriesPayload } from "../sync";
import { mountVault } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import type { EntryData } from "./useVault";

afterEach(cleanup);

vi.mock("../vault-format", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault-format")>()),
	decodeVaultBlob: () => ({
		slots: [
			{
				kind: 0x01,
				slotId: new Uint8Array(16),
				salt: new Uint8Array(16),
				verifier: new Uint8Array(32),
				wrapIv: new Uint8Array(12),
				wrappedVek: new Uint8Array(32),
			},
		],
		entriesIv: new Uint8Array(12),
		entriesCiphertext: new Uint8Array([1]),
	}),
	encodeVaultBlob: () => new Uint8Array([1, 2, 3]),
}));

const shop = (over: object = {}) =>
	({
		type: "login",
		name: "Shop",
		urls: ["https://tiny-shop.example/login"],
		username: "u",
		password: "p",
		...over,
	}) as EntryData;

function makePlatform(first: EntryData) {
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "vault-1", label: "", createdAt: 1 }] }],
		[backupTargetsKeyFor("vault-1"), [{ id: "t", frequency: "off", onSave: true }]],
	]);
	const initial: EntriesPayload = {
		entries: [
			{
				id: "a",
				wrappedDek: "w",
				dekIv: "d",
				iv: "i",
				ciphertext: `ct:${JSON.stringify(first)}`,
				hlc: { wall: 20, counter: 0, node: "laptop" },
				vv: { laptop: { wall: 20, counter: 0, node: "laptop" } },
			},
		],
		tombstones: [],
	} as EntriesPayload;
	let disk = JSON.stringify(initial);
	const storage = {
		getMeta: async <T,>(k: string) => meta.get(k) as T | undefined,
		setMeta: async <T,>(k: string, v: T) => void meta.set(k, v),
		removeMeta: async (k: string) => void meta.delete(k),
		hasVault: async () => true,
		readVaultBlob: async () => new Uint8Array([1]),
		writeVaultBlob: async () => {},
		restoreVaultFromBackup: async () => false,
		readQuarantine: async () => null,
		writeQuarantine: async () => {},
	};
	const platform = {
		target: "chromium",
		storage,
		crypto: {
			isLocked: async () => false,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			unwrapVekPassword: async () => true,
			decryptWithVek: async () => disk,
			encryptWithVek: async (plaintext: string) => {
				disk = plaintext;
				return { iv: "AAAAAAAAAAAAAAAA", ciphertext: "AA==" };
			},
			encryptEntry: async (json: string) => ({
				ciphertext: `ct:${json}`,
				iv: "i",
				wrappedDek: "w",
				dekIv: "d",
			}),
			decryptEntries: async (ps: { ciphertext: string }[]) =>
				ps.map((p) => (p.ciphertext.startsWith("ct:") ? p.ciphertext.slice(3) : null)),
			lock: async () => {},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	/** Whether a save was noted since the last call. */
	const noted = () => meta.delete(savedAtKeyFor("vault-1"));
	return { platform, noted };
}

async function open() {
	const p = makePlatform(shop());
	const m = mountVault(p.platform);
	await waitFor(() => expect(m.actions().unlock).toBeTypeOf("function"));
	await m.actions().unlock("pw");
	await waitFor(() => expect(m.state().entries.length).toBe(1));
	return { ...p, m };
}

it("notes what the user adds or changes", async () => {
	const { m, noted } = await open();
	expect(noted()).toBe(false);
	await m.actions().addEntry(shop({ name: "Second" }));
	expect(noted()).toBe(true);
	await m.actions().updateEntry("a", shop({ password: "new" }));
	expect(noted()).toBe(true);
	await m.actions().setEntriesTags(["a"], { add: ["work"] });
	expect(noted()).toBe(true);
	await m.actions().setEntriesArchived(["a"], true);
	expect(noted()).toBe(true);
	await m.actions().importEntries([shop({ name: "Third" })]);
	expect(noted()).toBe(true);
});

it("notes nothing for a use, a check, a deletion, or a save that changed nothing", async () => {
	const { m, noted } = await open();
	await m.actions().touchEntry("a");
	await m
		.actions()
		.setEntriesBreach([{ id: "a", password: "p", breach: { count: 0, checkedAt: 1 } } as never]);
	await m.actions().updateEntry("a", shop());
	await m.actions().deleteEntry("a");
	expect(noted()).toBe(false);
});
