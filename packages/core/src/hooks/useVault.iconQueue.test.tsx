/** @vitest-environment happy-dom */
// A save adds the login to this device's list of icons to fetch, where fetching is on. See
// entry-icons/fetch-queue.
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { PREF_ICON_FETCH, queuedIconFetches } from "../entry-icons/fetch-queue";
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

const FETCHED = { source: "fetched", type: "image/png", data: "iVBORw0KGgo=" };
const shop = (over: object = {}) =>
	({
		type: "login",
		name: "Shop",
		urls: ["https://tiny-shop.example/login"],
		username: "u",
		password: "p",
		...over,
	}) as EntryData;

function makePlatform(fetching: boolean, first: EntryData) {
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "vault-1", label: "", createdAt: 1 }] }],
		[PREF_ICON_FETCH, fetching],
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
	return { platform, queued: () => queuedIconFetches(storage) };
}

async function open(fetching: boolean, first: EntryData = shop()) {
	const p = makePlatform(fetching, first);
	const m = mountVault(p.platform);
	await waitFor(() => expect(m.actions().unlock).toBeTypeOf("function"));
	await m.actions().unlock("pw");
	await waitFor(() => expect(m.state().entries.length).toBe(1));
	return { ...p, m };
}

it("queues a new login for a site the pack doesn't cover, and nothing else", async () => {
	const { m, queued } = await open(true);
	await m.actions().addEntry(shop({ name: "Second" }));
	await m.actions().addEntry(shop({ name: "GitHub", urls: ["https://github.com"] }));
	await m.actions().addEntry({ type: "note", name: "n", notes: "" } as EntryData);
	await waitFor(async () => {
		const added = m.state().entries.find((e) => e.name === "Second");
		expect(added).toBeDefined();
		expect(await queued()).toEqual([added?.id]);
	});
});

it("queues an edit when the login has no icon or moved to another site", async () => {
	const { m, queued } = await open(true, shop({ icon: FETCHED }));
	await m.actions().updateEntry("a", shop({ icon: FETCHED, password: "new" }));
	expect(await queued()).toEqual([]);
	await m.actions().updateEntry("a", shop({ icon: FETCHED, urls: ["https://other-shop.example"] }));
	await waitFor(async () => expect(await queued()).toEqual(["a"]));
});

it("queues nothing while fetching is off", async () => {
	const { m, queued } = await open(false);
	await m.actions().addEntry(shop({ name: "Second" }));
	await m.actions().updateEntry("a", shop({ password: "new" }));
	expect(await queued()).toEqual([]);
});
