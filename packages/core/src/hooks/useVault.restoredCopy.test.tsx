/** @vitest-environment happy-dom */
// A damaged vault file is replaced by the copy saved before it, and the vault says its last change
// may be missing. Two windows read the damaged file at once, and only one restores it: the other
// reads the restored copy, which opens fine. Each still has to say so, since the one that restored
// it may not be the one the user unlocks in.
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { passwordSlot, testVaultBlob } from "../test/vault-fixtures";
import { mountVault } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { encodeVaultBlob } from "../vault-format";

afterEach(cleanup);

const GOOD = new Uint8Array([2, 2]);
const hlc = { wall: 1, counter: 0, node: "n" };
const PAYLOAD = JSON.stringify({
	entries: [{ id: "e1", wrappedDek: "w", dekIv: "d", ciphertext: "c1", iv: "i", hlc }],
	tombstones: [],
});

/** One device: a damaged live file over a good saved copy, and settings every window shares. */
function device() {
	const files: { live: Uint8Array; bak: Uint8Array } = {
		live: new Uint8Array([0, 1, 2]),
		bak: encodeVaultBlob({ ...testVaultBlob(GOOD), slots: [passwordSlot()] }),
	};
	const restores: (string | undefined)[] = [];
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }], activeId: "v1" }],
	]);
	const listeners = new Map<string, Set<() => void>>();
	const changed = (k: string) => {
		for (const l of listeners.get(k) ?? []) l();
	};
	const storage = {
		getMeta: async (k: string) => meta.get(k),
		setMeta: async (k: string, v: unknown) => {
			meta.set(k, v);
			changed(k);
		},
		removeMeta: async (k: string) => {
			meta.delete(k);
			changed(k);
		},
		subscribeMeta: (k: string, l: () => void) => {
			const set = listeners.get(k) ?? new Set();
			set.add(l);
			listeners.set(k, set);
			return () => set.delete(l);
		},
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
		readVaultBackup: async () => files.bak,
		readQuarantine: async () => null,
		writeQuarantine: async () => {},
	};
	let unlocked = false;
	const window = () =>
		({
			target: "chromium",
			storage,
			crypto: {
				isLocked: async () => !unlocked,
				onExternalLock: () => () => {},
				onExternalChange: () => () => {},
				unwrapVekPassword: async () => {
					unlocked = true;
					return true;
				},
				decryptWithVek: async (_iv: string, ct: string) => {
					if (ct !== bytesToBase64(GOOD)) throw new Error("aead");
					return PAYLOAD;
				},
				decryptEntries: async (ps: unknown[]) => ps.map(() => '{"type":"login","name":"Kept"}'),
				lock: async () => {
					unlocked = false;
				},
			},
			biometric: {
				isEnabled: async () => false,
				isAvailable: async () => ({ available: false }),
				disable: async () => {},
			},
			autofill: { clearIndex: async () => {}, setIndex: async () => {} },
			shell: {
				setActiveVault: async () => {},
				onSyncStatus: () => () => {},
				flushPendingCornerCapture: async () => false,
			},
			clipboard: {},
		}) as unknown as Platform;
	return { window, files, restores };
}

it("says a copy was restored in a window that didn't restore it, until either dismisses it", async () => {
	const { window, files, restores } = device();
	const first = mountVault(window());
	await waitFor(() => expect(first.state().restoredCopy).toBe(true));
	expect(restores).toEqual(["v1"]);
	expect(files.live).toEqual(files.bak);

	// The file opens now, so this window restores nothing of its own.
	const second = mountVault(window());
	await waitFor(() => expect(second.actions().unlock).toBeTypeOf("function"));
	await act(() => second.actions().unlock("pw"));
	expect(second.state().entries.map((e) => e.name)).toEqual(["Kept"]);
	expect(restores).toEqual(["v1"]);
	await waitFor(() => expect(second.state().restoredCopy).toBe(true));

	act(() => second.actions().dismissRestoredCopy());
	expect(second.state().restoredCopy).toBe(false);
	await waitFor(() => expect(first.state().restoredCopy).toBe(false));
});

it("still says so when the window is opened again", async () => {
	const { window } = device();
	const first = mountVault(window());
	await waitFor(() => expect(first.state().restoredCopy).toBe(true));
	cleanup();

	const reopened = mountVault(window());
	await waitFor(() => expect(reopened.state().restoredCopy).toBe(true));
});
