/** @vitest-environment happy-dom */
import { act, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type BackupTargetConfig, backupTargetsKeyFor } from "../backup/config";
import type { Platform } from "../context/PlatformContext";
import { mountBackup } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

// Two targets of the same kind need a name of the user's to tell them apart (issue #353).

afterEach(cleanup);

const VAULT = "11111111-2222-4333-8444-555555555555";
const DAV = {
	providerId: "webdav",
	provider: "webdav" as const,
	serverUrl: "https://dav.example.org/files/",
};

function makePlatform() {
	const store = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: VAULT, label: "", createdAt: 1 }] }],
		[backupTargetsKeyFor(VAULT), []],
	]);
	const platform = {
		storage: {
			getMeta: vi.fn(async (k: string) => store.get(k)),
			setMeta: vi.fn(async (k: string, v: unknown) => {
				store.set(k, v);
			}),
			removeMeta: vi.fn(async (k: string) => {
				store.delete(k);
			}),
		},
		crypto: {
			encryptWithVek: vi.fn(async () => ({ iv: "IV", ciphertext: "CT" })),
			isLocked: vi.fn(async () => false),
		},
		shell: {},
	} as unknown as Platform;
	return { platform, store };
}

const stored = (store: Map<string, unknown>) =>
	(store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[])[0] as BackupTargetConfig;

it("keeps the name a target is given, trimmed, and drops a blank one on edit", async () => {
	const { platform, store } = makePlatform();
	const hook = mountBackup(platform);
	await act(async () => {});
	await act(async () => {
		await hook.current?.addTarget({
			...DAV,
			name: "  Home NAS ",
			secrets: { username: "a", password: "b" },
		});
	});
	expect(stored(store).name).toBe("Home NAS");

	await act(async () => {
		await hook.current?.updateTarget(stored(store).id, { ...DAV, name: "Office" });
	});
	expect(stored(store).name).toBe("Office");

	await act(async () => {
		await hook.current?.updateTarget(stored(store).id, { ...DAV, name: "   " });
	});
	expect(stored(store).name).toBeUndefined();
});
