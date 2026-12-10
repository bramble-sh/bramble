/** @vitest-environment happy-dom */
import { act, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { backupTargetsKeyFor, type PendingSignIn } from "../backup/config";
import type { Platform } from "../context/PlatformContext";
import { mountBackup } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

// A one-click sign-in ends as a pending one, which the panel names and the user approves or drops.
// Nothing is a target until then.

afterEach(cleanup);

const VAULT = "11111111-2222-4333-8444-555555555555";
const SIGN_IN: PendingSignIn = { id: "s1", provider: "gdrive", account: "alice@example.com" };

function makePlatform(pendingAtStart: PendingSignIn | null) {
	const store = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: VAULT, label: "", createdAt: 1 }] }],
		[backupTargetsKeyFor(VAULT), []],
	]);
	let pending = pendingAtStart;
	const shell = {
		connectBackupOAuth: vi.fn(async () => {
			pending = SIGN_IN;
		}),
		pendingBackupSignIn: vi.fn(async (vaultId?: string) => (vaultId === VAULT ? pending : null)),
		settleBackupSignIn: vi.fn(async (_id: string, use: boolean) => {
			if (use && pending) {
				store.set(backupTargetsKeyFor(VAULT), [
					{ id: "t1", providerId: "gdrive", provider: "gdrive", account: pending.account },
				]);
			}
			pending = null;
		}),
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
		crypto: { isLocked: vi.fn(async () => false) },
		shell,
	} as unknown as Platform;
	return { platform, shell };
}

it("shows a sign-in left waiting while the panel was closed", async () => {
	const { platform, shell } = makePlatform(SIGN_IN);
	const hook = mountBackup(platform);
	await act(async () => {});
	expect(hook.current?.pendingSignIn).toEqual(SIGN_IN);
	expect(shell.pendingBackupSignIn).toHaveBeenCalledWith(VAULT);
});

it("names the account a sign-in ends with, and adds the target only once approved", async () => {
	const { platform, shell } = makePlatform(null);
	const hook = mountBackup(platform);
	await act(async () => {});
	expect(hook.current?.pendingSignIn).toBeNull();

	await act(async () => {
		await hook.current?.connectOAuth("gdrive");
	});
	expect(hook.current?.pendingSignIn).toEqual(SIGN_IN);
	expect(hook.current?.targets).toEqual([]);

	await act(async () => {
		await hook.current?.settleSignIn("s1", true);
	});
	expect(shell.settleBackupSignIn).toHaveBeenCalledWith("s1", true, VAULT);
	expect(hook.current?.pendingSignIn).toBeNull();
	expect(hook.current?.targets?.[0]?.account).toBe("alice@example.com");
});

it("drops a sign-in turned down", async () => {
	const { platform, shell } = makePlatform(SIGN_IN);
	const hook = mountBackup(platform);
	await act(async () => {});
	await act(async () => {
		await hook.current?.settleSignIn("s1", false);
	});
	expect(shell.settleBackupSignIn).toHaveBeenCalledWith("s1", false, VAULT);
	expect(hook.current?.pendingSignIn).toBeNull();
	expect(hook.current?.targets).toEqual([]);
});
