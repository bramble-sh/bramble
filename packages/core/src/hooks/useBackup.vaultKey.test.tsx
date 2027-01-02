/** @vitest-environment happy-dom */
import { act, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
	type BackupTargetConfig,
	backupTargetsKeyFor,
	sealedSecrets,
	type WrappedCreds,
} from "../backup/config";
import type { Platform } from "../context/PlatformContext";
import { mountBackup } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { withVaultWriteLock } from "../vault/write-lock";
import type { SaveTargetInput } from "./useBackup";

// Phones and the desktop hold a key for each open vault, and a call that names no vault finds it
// locked. Everything here goes through the open vault's own.

const run = vi.hoisted(() => ({ during: async () => {}, uploads: 0 }));
vi.mock("../backup", async (importOriginal) => ({
	...(await importOriginal<typeof import("../backup")>()),
	createTarget: () => ({}),
	runBackup: async () => {
		await run.during();
		run.uploads++;
		return { record: { snapshots: ["bramble/new"], olderSnapshots: [] } };
	},
}));
vi.mock("../backup/archive", async (importOriginal) => ({
	...(await importOriginal<typeof import("../backup/archive")>()),
	planBackup: async (input: { decryptWithVek(iv: string, ct: string): Promise<string> }) => {
		const locked = await input.decryptWithVek("IV", "v1|").then(
			() => false,
			() => true,
		);
		return locked
			? { blocked: { reason: "locked" } }
			: { fingerprint: "f", body: async () => ({ size: 0 }) };
	},
}));

afterEach(() => {
	cleanup();
	run.during = async () => {};
	run.uploads = 0;
});

const DAV = { providerId: "webdav", provider: "webdav", serverUrl: "https://nas.example/dav" };
const SECRETS = { username: "me", password: "app password" };
const KEY = backupTargetsKeyFor("v1");

async function mount(targets: string[]) {
	let key = "v1";
	const cryptoOf = (vaultId?: string) => ({
		encryptWithVek: async (plaintext: string) => {
			if (vaultId !== "v1") throw new Error("vault is locked");
			return { iv: "IV", ciphertext: `${key}|${plaintext}` };
		},
		decryptWithVek: async (_iv: string, ciphertext: string) => {
			if (vaultId !== "v1") throw new Error("vault is locked");
			if (!ciphertext.startsWith(`${key}|`)) throw new Error("aead::Error");
			return ciphertext.slice(key.length + 1);
		},
		isLocked: async () => vaultId !== "v1",
	});
	const target = (id: string) => ({
		...{ ...DAV, id, frequency: "daily", keep: 30 },
		creds: { iv: "IV", ciphertext: `v1|${sealedSecrets(SECRETS, DAV as BackupTargetConfig)}` },
	});
	const store = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }] }],
		[KEY, targets.map(target)],
	]);
	const hook = mountBackup({
		storage: {
			getMeta: async (k: string) => store.get(k),
			setMeta: async (k: string, v: unknown) => void store.set(k, v),
			removeMeta: async (k: string) => void store.delete(k),
			readVaultBlob: async () => new Uint8Array(),
		},
		crypto: { ...cryptoOf(), withVault: cryptoOf },
		shell: {},
	} as unknown as Platform);
	await act(async () => {});
	const saved = () => store.get(KEY) as BackupTargetConfig[];
	return {
		hook: () => hook.current!,
		saved,
		write: (list: BackupTargetConfig[]) => void store.set(KEY, list),
		changeKey: () => {
			key = "next";
		},
		opens: async (i: number) => {
			const { iv, ciphertext } = saved()[i]!.creds as WrappedCreds;
			return cryptoOf("v1").decryptWithVek(iv, ciphertext);
		},
	};
}

const input = { ...DAV, secrets: SECRETS } as SaveTargetInput;

it("backs up now", async () => {
	const { hook, saved } = await mount(["t1"]);
	await act(() => hook().backupNow());
	expect(run.uploads).toBe(1);
	expect(saved()[0]?.waiting).toBeUndefined();
	expect(saved()[0]?.lastBackupAt).toBeGreaterThan(0);
});

it("saves a new target, and new credentials for one", async () => {
	const { hook, saved, opens } = await mount([]);
	await act(() => hook().addTarget(input));
	await act(() =>
		hook().updateTarget(saved()[0]!.id, {
			...input,
			secrets: { username: "me", password: "another" },
		}),
	);
	expect(saved()).toHaveLength(1);
	expect(await opens(0)).toContain("another");
});

it("seals credentials typed during a change of the key under the new one", async () => {
	const { hook, changeKey, opens } = await mount(["t1"]);
	let finish = () => {};
	const changing = withVaultWriteLock(() => new Promise<void>((done) => (finish = done)));
	let saving = Promise.resolve();
	await act(async () => {
		saving = hook().updateTarget("t1", input);
	});
	changeKey();
	finish();
	await act(() => Promise.all([changing, saving]).then(() => {}));
	expect(await opens(0)).toContain("app password");
});

it("changes the list as it is by then, not as this screen last read it", async () => {
	const { hook, saved, write } = await mount(["t1", "t2", "t3"]);
	const made = { lastBackupAt: 7, snapshots: ["bramble/one"] };
	write(saved().map((t) => ({ ...t, ...made })));
	await act(() => hook().setFrequency("t1", "weekly"));
	await act(() => hook().setOnSave("t2", true));
	await act(() => hook().updateTarget("t2", { ...input, secrets: undefined, name: "NAS" }));
	await act(() => hook().removeTarget("t3"));
	expect(saved()).toMatchObject([
		{ id: "t1", frequency: "weekly", ...made },
		{ id: "t2", onSave: true, name: "NAS", ...made },
	]);
	write(saved().slice(0, 1));
	await act(() => hook().addTarget(input));
	expect(saved()).toHaveLength(2);
});
