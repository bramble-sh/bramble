/** @vitest-environment happy-dom */
// `vaultOpen` is what a screen reading the vault waits for: the selected vault unlocked AND loaded.
// Unlocked alone isn't it: selecting another vault under an unlocked screen leaves the last one's
// entries loaded until it opens.
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { mountVault } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

afterEach(cleanup);

vi.mock("../vault-format", async (importOriginal) => {
	const real = await importOriginal<typeof import("../vault-format")>();
	return {
		...real,
		decodeVaultBlob: () => ({
			slots: [
				{
					kind: real.SLOT_KIND_PASSWORD,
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
	};
});

function platform(): Platform {
	const meta = new Map<string, unknown>([
		[
			VAULT_REGISTRY_KEY,
			{
				vaults: [
					{ id: "vault-1", label: "Personal", createdAt: 1 },
					{ id: "vault-2", label: "Work", createdAt: 2 },
				],
				activeId: "vault-1",
			},
		],
	]);
	let locked = true;
	return {
		target: "ios",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVault: async () => true,
			readVaultBlob: async () => new Uint8Array([1]),
			writeVaultBlob: async () => {},
			restoreVaultFromBackup: async () => false,
			readQuarantine: async () => null,
			writeQuarantine: async () => {},
		},
		crypto: {
			isLocked: async () => locked,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			unwrapVekPassword: async () => {
				locked = false;
				return true;
			},
			decryptWithVek: async () => JSON.stringify({ entries: [], tombstones: [] }),
			decryptEntries: async () => [],
			lock: async () => {
				locked = true;
			},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
}

it("is open once the selected vault is unlocked and loaded, and not while another is", async () => {
	const m = mountVault(platform());
	await waitFor(() => expect(m.actions().unlock).toBeTypeOf("function"));
	expect(m.state().vaultOpen).toBe(false);

	await m.actions().unlock("pw");
	await waitFor(() => expect(m.state().vaultOpen).toBe(true));

	m.registry().selectVault("vault-2");
	await waitFor(() => expect(m.registry().activeId).toBe("vault-2"));
	expect(m.state().isLocked).toBe(false);
	expect(m.state().vaultOpen).toBe(false);

	await m.actions().lock();
	await waitFor(() => expect(m.state().isLocked).toBe(true));
	expect(m.state().vaultOpen).toBe(false);
});
