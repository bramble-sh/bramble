/** @vitest-environment happy-dom */
import { act, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type BackupTargetConfig, backupTargetsKeyFor, sealedSecrets } from "../backup/config";
import { backupKey } from "../backup/orchestrator";
import type { Platform } from "../context/PlatformContext";
import { mountBackup } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { BackupsNotDeletedError, type SaveTargetInput } from "./useBackup";

// Backups from before they needed a second factor, deleted or kept from the target's card.

const removed = vi.hoisted(() => ({ keys: [] as string[], refuse: "" }));
vi.mock("../backup", async (importOriginal) => ({
	...(await importOriginal<typeof import("../backup")>()),
	createTarget: () => ({
		remove: async (key: string) => {
			if (key === removed.refuse) throw new Error("403");
			removed.keys.push(key);
		},
	}),
}));

afterEach(() => {
	cleanup();
	removed.keys = [];
	removed.refuse = "";
});

const VAULT = "11111111-2222-4333-8444-555555555555";
const named = (day: number) =>
	backupKey("bramble", `2026010${day}T000000Z`, String(day).repeat(64), VAULT);
const [NEW, B, A, OLDER] = [named(4), named(3), named(2), named(1)] as [
	string,
	string,
	string,
	string,
];

async function mount() {
	const target = {
		...{ id: "t1", providerId: "s3", provider: "s3", frequency: "daily", keep: 30 },
		...{ endpoint: "https://s3.example.com", bucket: "backups", prefix: "bramble" },
		creds: { iv: "IV", ciphertext: "CREDS" },
		snapshots: [NEW, B, A],
		olderSnapshots: [OLDER],
		passwordOnly: [B, A, OLDER],
	} as BackupTargetConfig;
	const store = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: VAULT, label: "", createdAt: 1 }] }],
		[backupTargetsKeyFor(VAULT), [target, { ...target, id: "t2" }]],
	]);
	const hook = mountBackup({
		storage: {
			getMeta: async (k: string) => store.get(k),
			setMeta: async (k: string, v: unknown) => void store.set(k, v),
			removeMeta: async (k: string) => void store.delete(k),
		},
		crypto: {
			decryptWithVek: async () => sealedSecrets({ accessKeyId: "k", secretAccessKey: "s" }, target),
		},
		shell: {},
	} as unknown as Platform);
	await act(async () => {});
	const saved = () => store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[];
	return { hook: () => hook.current!, saved, before: target };
}

it("deletes them from the target and its record", async () => {
	const { hook, saved, before } = await mount();
	await act(() => hook().deletePasswordOnly("t1"));
	expect(removed.keys).toEqual([B, A, OLDER]);
	expect(saved()[0]).toMatchObject({ snapshots: [NEW], olderSnapshots: [], passwordOnly: [] });
	expect(saved()[1]).toEqual({ ...before, id: "t2" });
});

it("says how many are left, and still offers those", async () => {
	const { hook, saved } = await mount();
	removed.refuse = A;
	let error: unknown;
	await act(async () => {
		error = await hook()
			.deletePasswordOnly("t1")
			.catch((e: unknown) => e);
	});
	expect(error).toBeInstanceOf(BackupsNotDeletedError);
	expect((error as BackupsNotDeletedError).left).toBe(1);
	expect(saved()[0]).toMatchObject({ snapshots: [NEW, A], passwordOnly: [A] });
});

it("keeps them, and stops offering", async () => {
	const { hook, saved } = await mount();
	await act(() => hook().keepPasswordOnly("t1"));
	expect(removed.keys).toEqual([]);
	expect(saved()[0]).toMatchObject({ snapshots: [NEW, B, A], passwordOnly: [] });
});

it("starts over in another folder", async () => {
	const { hook, saved, before } = await mount();
	const { providerId, provider, endpoint, bucket } = before;
	const input = { providerId, provider, endpoint, bucket } as SaveTargetInput;
	await act(() => hook().updateTarget("t1", { ...input, prefix: "bramble", name: "Mine" }));
	expect(saved()[0]!.passwordOnly).toEqual([B, A, OLDER]);
	await act(() => hook().updateTarget("t1", { ...input, prefix: "elsewhere" }));
	expect(saved()[0]!.passwordOnly).toBeUndefined();
});
