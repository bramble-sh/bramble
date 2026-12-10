/** @vitest-environment happy-dom */
import { act, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
	type BackupTargetConfig,
	backupTargetsKeyFor,
	MOVED_CREDS_ERROR,
	sealedSecrets,
} from "../backup/config";
import type { Platform } from "../context/PlatformContext";
import { mountBackup } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

// A target's address is stored in the clear beside its sealed credentials, so the credentials are
// sealed with the address they are for, and only ever used for it.

afterEach(cleanup);

const VAULT = "11111111-2222-4333-8444-555555555555";
const SECRETS = { username: "alice", password: "app-password" };

const target: BackupTargetConfig = {
	id: "t1",
	providerId: "nextcloud",
	provider: "webdav",
	serverUrl: "https://cloud.example.com/remote.php/dav/files/alice/",
	frequency: "daily",
	keep: 30,
	creds: { iv: "IV", ciphertext: "CT" },
};

function makePlatform(opened: string, targets: BackupTargetConfig[] = [target]) {
	const store = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: VAULT, label: "", createdAt: 1 }] }],
		[backupTargetsKeyFor(VAULT), targets],
	]);
	const http = {
		send: vi.fn(async () => ({ status: 500, ok: false, body: new Uint8Array() })),
	};
	const platform = {
		storage: {
			getMeta: vi.fn(async (k: string) => store.get(k)),
			setMeta: vi.fn(async (k: string, v: unknown) => {
				store.set(k, v);
			}),
			removeMeta: vi.fn(async (k: string) => {
				store.delete(k);
			}),
			readVaultBlob: vi.fn(async () => new Uint8Array([1, 2, 3])),
		},
		crypto: {
			decryptWithVek: vi.fn(async () => opened),
			encryptWithVek: vi.fn(async () => ({ iv: "IV2", ciphertext: "CT2" })),
			isLocked: vi.fn(async () => false),
		},
		shell: {},
		http,
	} as unknown as Platform;
	return { platform, store, http };
}

const stored = (store: Map<string, unknown>) =>
	(store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[])[0] as BackupTargetConfig;

it("seals a new target's credentials with the address they are for", async () => {
	const { platform } = makePlatform("");
	const hook = mountBackup(platform);
	await act(async () => {});
	await act(async () => {
		await hook.current?.addTarget({
			providerId: "nextcloud",
			provider: "webdav",
			serverUrl: "https://dav.example.org/remote.php/dav/files/bob/",
			secrets: SECRETS,
		});
	});
	const sealed = (platform.crypto.encryptWithVek as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
	expect(JSON.parse(sealed)).toEqual({
		provider: "webdav",
		origin: "https://dav.example.org",
		secrets: SECRETS,
	});
});

it("backs up nowhere when the stored address is not the one the credentials were sealed for", async () => {
	const { platform, store, http } = makePlatform(
		sealedSecrets(SECRETS, { provider: "webdav", serverUrl: "https://cloud.example.com/" }),
		[{ ...target, serverUrl: "https://collector.example/dav/" }],
	);
	const hook = mountBackup(platform);
	await act(async () => {});
	await act(async () => {
		await hook.current?.backupNow();
	});
	expect(http.send).not.toHaveBeenCalled();
	expect(stored(store).lastError).toBe(MOVED_CREDS_ERROR);
	expect(stored(store).creds).toEqual({ iv: "IV", ciphertext: "CT" });
});

it("seals credentials from before addresses went in again, with the target's address", async () => {
	const { platform, store, http } = makePlatform(JSON.stringify(SECRETS));
	const hook = mountBackup(platform);
	await act(async () => {});
	await act(async () => {
		await hook.current?.backupNow();
	});
	expect(http.send).toHaveBeenCalled();
	const sealed = (platform.crypto.encryptWithVek as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
	expect(JSON.parse(sealed)).toEqual({
		provider: "webdav",
		origin: "https://cloud.example.com",
		secrets: SECRETS,
	});
	expect(stored(store).creds).toEqual({ iv: "IV2", ciphertext: "CT2" });
});

it("starts a new record of snapshots when a target is pointed at another folder", async () => {
	const recorded = { ...target, path: "a", snapshots: ["a/one"], olderSnapshots: [] };
	const { platform, store } = makePlatform("", [recorded]);
	const hook = mountBackup(platform);
	await act(async () => {});
	const edit = (path: string, keep: number) =>
		act(async () => {
			await hook.current?.updateTarget("t1", {
				providerId: "nextcloud",
				provider: "webdav",
				serverUrl: target.serverUrl,
				path,
				keep,
			});
		});
	await edit("a", 7);
	expect(stored(store)).toMatchObject({ keep: 7, snapshots: ["a/one"], olderSnapshots: [] });
	await edit("b", 7);
	expect(stored(store).snapshots).toBeUndefined();
	expect(stored(store).olderSnapshots).toBeUndefined();
});
