import { backupTargetsKeyFor } from "@core/backup/config";
import type { ScheduledBackupDeps, VaultBackup } from "@core/backup/run";
import { sha256Hex } from "@core/backup/sigv4";
import { memoryBlobStore } from "@core/test/memory-blob-store";
import { fileRecord, testVaultBytes } from "@core/test/vault-fixtures";
import { base64ToBytes } from "@core/util/bytes";
import { VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The desktop backs up locked vaults, from the attachment list cached at each one's last unlock.
// That list sits in the app's plain settings file; what makes it count is a tag under a key kept
// in the OS credential store. Pinned here: that the key really comes from there.

const h = vi.hoisted(() => ({
	meta: new Map<string, unknown>(),
	secure: new Map<string, string>(),
	secureFails: false,
	unlocked: true,
	deps: null as ScheduledBackupDeps | null,
	blobs: null as unknown,
	disk: null as Uint8Array | null,
	written: (_vaultId: string) => {},
	/** The snapshot record each run was handed. */
	records: [] as unknown[],
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args: { key: string; value?: string }) => {
		if (cmd === "secure_get" || cmd === "secure_set") {
			if (h.secureFails) throw new Error("no credential store");
			if (cmd === "secure_get") return h.secure.get(args.key) ?? null;
			h.secure.set(args.key, args.value ?? "");
		}
		return null;
	},
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./adapters/storage", () => ({
	desktopStorage: {
		getMeta: async (key: string) => h.meta.get(key),
		setMeta: async (key: string, value: unknown) => {
			h.meta.set(key, value);
		},
		readVaultBlob: async () => h.disk,
	},
	onVaultWritten: (cb: (vaultId: string) => void) => {
		h.written = cb;
		return () => {};
	},
}));
vi.mock("./adapters/crypto", () => ({
	desktopCrypto: {
		decryptWithVek: async (_iv: string, ct: string) => {
			if (!h.unlocked) throw new Error("aes decrypt: aead::Error");
			return new TextDecoder().decode(base64ToBytes(ct));
		},
	},
}));
vi.mock("./adapters/files", () => ({
	desktopFiles: { forVault: () => ({ blobs: h.blobs }) },
}));
vi.mock("./adapters/backup-creds", () => ({
	desktopBackupCreds: { transport: () => ({}), transportWithSecrets: () => ({}) },
}));
vi.mock("@core/backup", async (importOriginal) => ({
	...(await importOriginal<typeof import("@core/backup")>()),
	createTarget: () => ({}),
	runBackup: async (_target: unknown, _body: unknown, opts: { record?: unknown }) => {
		h.records.push(opts.record);
		return { record: { snapshots: ["bramble/new"], olderSnapshots: [] } };
	},
}));
vi.mock("@core/backup/run", async (importOriginal) => ({
	...(await importOriginal<typeof import("@core/backup/run")>()),
	runScheduledBackups: async (deps: ScheduledBackupDeps) => {
		h.deps = deps;
		return { attempted: 0, succeeded: [], failed: [], skipped: 0, waiting: 0 };
	},
}));

// Fresh per test: the module keeps the key it read for as long as the app runs.
let runDueBackups: () => Promise<void>;

/** The runner's `blocked` for `vault`, from a fresh run. */
async function blocked(vault: VaultBackup) {
	await runDueBackups();
	if (!h.deps?.blocked) throw new Error("the runner was never called");
	return h.deps.blocked(vault);
}

async function vaultWithAttachment(): Promise<VaultBackup> {
	const bytes = new Uint8Array([1, 2, 3, 4]);
	const hash = await sha256Hex(bytes);
	const { store } = memoryBlobStore();
	await store.put(hash, bytes);
	h.blobs = store;
	const payload = { entries: [], tombstones: [], files: [fileRecord({ id: "f1", hash, size: 4 })] };
	return {
		id: "v1",
		blob: testVaultBytes(new TextEncoder().encode(JSON.stringify(payload))),
		isDefault: true,
	};
}

beforeEach(async () => {
	vi.resetModules();
	({ runDueBackups } = await import("./backup"));
	h.meta.clear();
	h.secure.clear();
	h.secureFails = false;
	h.unlocked = true;
	h.deps = null;
	h.records = [];
});

// The next prune deletes only what this record names, so it goes in and comes back out.
describe("a scheduled upload on the desktop", () => {
	it("hands the run the target's snapshot record and returns the new one", async () => {
		const vault = await vaultWithAttachment();
		await runDueBackups();
		if (!h.deps) throw new Error("the runner was never called");
		const target = {
			id: "t1",
			providerId: "s3",
			provider: "s3" as const,
			endpoint: "https://s3.example.com",
			bucket: "backups",
			frequency: "daily" as const,
			keep: 30,
			creds: { wrap: "os" as const },
			snapshots: ["bramble/old"],
			olderSnapshots: [],
		};
		const record = await h.deps.upload("v1", target, null, vault);
		expect(h.records[0]).toMatchObject({ snapshots: ["bramble/old"] });
		expect(record).toEqual({ snapshots: ["bramble/new"], olderSnapshots: [] });
	});
});

describe("a locked vault's list on the desktop", () => {
	it("stands in for the vault under the key in the credential store, and only as written", async () => {
		const vault = await vaultWithAttachment();
		expect(await blocked(vault)).toBeUndefined();
		expect([...h.secure.keys()]).toEqual(["backup.attachmentListKey"]);

		h.unlocked = false;
		expect(await blocked(vault)).toBeUndefined();

		const [key, list] = [...h.meta].find(([k]) => k.startsWith("backup.attachments:"))!;
		h.meta.set(key, { ...(list as object), hashes: [] });
		expect(await blocked(vault)).toEqual({ reason: "locked" });
	});

	it("is not kept without a credential store, so a locked vault waits", async () => {
		h.secureFails = true;
		const vault = await vaultWithAttachment();
		expect(await blocked(vault)).toBeUndefined();
		expect([...h.meta.keys()].some((k) => k.startsWith("backup.attachments:"))).toBe(false);
		h.unlocked = false;
		expect(await blocked(vault)).toEqual({ reason: "locked" });
	});
});

describe("a save on the desktop", () => {
	// A run is what caches the list otherwise, and a save in the cooldown gets none before a lock.
	it.each([true, false])(
		"can go up after a lock when it's backed up on save (%s)",
		async (onSave) => {
			const { startBackupSchedule } = await import("./backup");
			h.meta.set(backupTargetsKeyFor("v1"), [{ id: "t1", frequency: "daily", onSave }]);
			const vault = await vaultWithAttachment();
			const stop = startBackupSchedule();
			h.disk = vault.blob;
			h.written("v1");
			if (onSave)
				await vi.waitFor(() => expect([...h.meta.keys()].join()).toContain("attachments"));
			h.unlocked = false;
			expect(await blocked(vault)).toEqual(onSave ? undefined : { reason: "locked" });
			stop();
		},
	);

	it("starts a run without waiting for the shell's tick", async () => {
		const { startBackupSchedule } = await import("./backup");
		const { noteSave } = await import("@core/backup/on-save");
		const { desktopStorage } = await import("./adapters/storage");
		h.meta.set(VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }] });
		h.meta.set(backupTargetsKeyFor("v1"), [{ id: "t1", frequency: "off", onSave: true }]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const stop = startBackupSchedule();
		try {
			await noteSave(desktopStorage, "v1");
			expect(h.deps).toBeNull();
			await vi.runAllTimersAsync();
			await vi.waitFor(() => expect(h.deps).not.toBeNull());
			expect(await h.deps?.savedAt?.("v1")).toBeTypeOf("number");
		} finally {
			stop();
			vi.useRealTimers();
		}
	});
});
