import { backupTargetsKeyFor } from "@core/backup/config";
import type { ScheduledBackupDeps, VaultBackup } from "@core/backup/run";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The extension's scheduled run wires platform I/O around @core's runner; the runner and the
// upload are faked so only that wiring is under test.

const h = vi.hoisted(() => ({
	deps: null as ScheduledBackupDeps | null,
	/** The snapshot record each run was handed. */
	records: [] as unknown[],
	meta: new Map<string, unknown>(),
}));

vi.mock("@core/backup", async (importOriginal) => ({
	...(await importOriginal<typeof import("@core/backup")>()),
	createTarget: () => ({}),
	signingTransport: () => undefined,
	runBackup: async (_target: unknown, _body: unknown, opts: { record?: unknown }) => {
		h.records.push(opts.record);
		return { record: { snapshots: ["bramble/new"], olderSnapshots: [] } };
	},
}));
vi.mock("@core/backup/archive", async (importOriginal) => ({
	...(await importOriginal<typeof import("@core/backup/archive")>()),
	planBackup: async () => ({ fingerprint: "f", attachments: 0, body: async () => ({ size: 0 }) }),
}));
vi.mock("@core/backup/run", async (importOriginal) => ({
	...(await importOriginal<typeof import("@core/backup/run")>()),
	runScheduledBackups: async (deps: ScheduledBackupDeps) => {
		h.deps = deps;
		return { attempted: 0, succeeded: [], failed: [], skipped: 0, waiting: 0 };
	},
}));
vi.mock("../files/idb", () => ({ idbBlobStore: () => ({}) }));
vi.mock("../platform-api", () => ({
	api: { runtime: { getPlatformInfo: async () => ({}) } },
}));
vi.mock("../storage", () => ({
	extensionStorage: {
		getMeta: async (key: string) => h.meta.get(key),
		setMeta: async (key: string, value: unknown) => void h.meta.set(key, value),
	},
}));
vi.mock("./host-http", () => ({ hostHttp: {} }));
vi.mock("./offscreen-client", () => ({ sendToOffscreen: async () => ({ ok: false }) }));
vi.mock("./session", () => ({ unlockedVaultIds: () => [], vaultLocked: () => false }));

const { runDueBackups } = await import("./backup");

beforeEach(() => {
	h.deps = null;
	h.records = [];
	h.meta.clear();
});

const VAULT: VaultBackup = { id: "v1", blob: new Uint8Array(), isDefault: true };

// The next prune deletes only what this record names, so it goes in and comes back out.
describe("a scheduled upload in the extension", () => {
	it("hands the run the target's snapshot record and returns the new one", async () => {
		await runDueBackups(() => true);
		if (!h.deps) throw new Error("the runner was never called");
		const target = {
			id: "t1",
			providerId: "s3",
			provider: "s3" as const,
			endpoint: "https://s3.example.com",
			bucket: "backups",
			frequency: "daily" as const,
			keep: 30,
			creds: { iv: "IV", ciphertext: "CT" },
			snapshots: ["bramble/old"],
			olderSnapshots: [],
		};
		const secrets = { accessKeyId: "k", secretAccessKey: "s" };
		const record = await h.deps.upload("v1", target, secrets, VAULT);
		expect(h.records[0]).toMatchObject({ snapshots: ["bramble/old"] });
		expect(record).toEqual({ snapshots: ["bramble/new"], olderSnapshots: [] });
	});

	// Auto-lock can land in the middle of an upload.
	it("starts nothing once the vault locks, but still records what went up", async () => {
		let unlocked = true;
		await runDueBackups(() => unlocked);
		if (!h.deps) throw new Error("the runner was never called");
		const key = backupTargetsKeyFor("v1");
		h.meta.set(key, [{ id: "t1" }]);
		unlocked = false;
		expect(await h.deps.listVaults()).toEqual([]);
		expect(await h.deps.openCreds("v1", { iv: "IV", ciphertext: "CT" })).toBeNull();
		const targets = await h.deps.loadTargets("v1");
		expect(targets).toHaveLength(1);
		await h.deps.saveTargets(
			"v1",
			targets.map((t) => ({ ...t, lastBackupAt: 5 })),
		);
		expect(h.meta.get(key)).toEqual([{ id: "t1", lastBackupAt: 5 }]);
	});
});
