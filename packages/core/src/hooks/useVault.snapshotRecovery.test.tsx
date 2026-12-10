/** @vitest-environment happy-dom */
// A vault whose entries won't open under the key its slots unwrap (issue #27) opens from the copy
// saved before the bad write, when that copy opens. This runs through the active vault's storage
// view, which once left out the snapshot read and so switched the recovery off.
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { testVaultBytes } from "../test/vault-fixtures";
import { mountVault } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

afterEach(cleanup);

const hlc = { wall: 1, counter: 0, node: "n" };
const GOOD = new Uint8Array([2, 2]);
const PAYLOAD = JSON.stringify({
	entries: [{ id: "e1", wrappedDek: "w", dekIv: "d", ciphertext: "c1", iv: "i", hlc }],
	tombstones: [],
});

function platform(withBackup: boolean) {
	const files = { live: testVaultBytes(new Uint8Array([1, 1])), bak: testVaultBytes(GOOD) };
	const restores: (string | undefined)[] = [];
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }], activeId: "v1" }],
	]);
	const storage = {
		getMeta: async (k: string) => meta.get(k),
		setMeta: async (k: string, v: unknown) => void meta.set(k, v),
		removeMeta: async (k: string) => void meta.delete(k),
		hasVaultHandle: async () => true,
		readVaultBlob: async () => files.live,
		writeVaultBlob: async (b: Uint8Array) => {
			files.bak = files.live;
			files.live = b;
		},
		restoreVaultFromBackup: async (id?: string) => {
			restores.push(id);
			files.live = files.bak;
			return true;
		},
		...(withBackup ? { readVaultBackup: async () => files.bak } : {}),
		readQuarantine: async () => null,
		writeQuarantine: async () => {},
	};
	const p = {
		target: "chromium",
		storage,
		crypto: {
			isLocked: async () => false,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			unwrapVekPassword: async () => true,
			decryptWithVek: async (_iv: string, ct: string) => {
				if (ct !== bytesToBase64(GOOD)) throw new Error("aead");
				return PAYLOAD;
			},
			decryptEntries: async (ps: unknown[]) => ps.map(() => '{"type":"login","name":"Kept"}'),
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
	return { platform: p, files, restores };
}

it("opens from the saved copy when the live file's entries won't open", async () => {
	const { platform: p, files, restores } = platform(true);
	const { actions, state } = mountVault(p);
	await waitFor(() => expect(actions().unlock).toBeTypeOf("function"));
	await actions().unlock("pw");
	await waitFor(() => expect(state().isLocked).toBe(false));
	expect(state().entries.map((e) => e.name)).toEqual(["Kept"]);
	expect(restores).toEqual(["v1"]);
	expect(files.live).toEqual(files.bak);
	// Never a silent swap: the vault says its last save may be missing.
	expect(state().restoredCopy).toBe(true);
});

it("touches nothing where the platform keeps no copy", async () => {
	const { platform: p, restores } = platform(false);
	const { actions, state } = mountVault(p);
	await waitFor(() => expect(actions().unlock).toBeTypeOf("function"));
	await expect(actions().unlock("pw")).rejects.toThrow();
	expect(state().isLocked).toBe(true);
	expect(restores).toEqual([]);
});
