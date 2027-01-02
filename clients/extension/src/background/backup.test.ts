import type { BuildBackupInput } from "@core/backup/archive";
import { backupTargetsKeyFor, FOREIGN_CREDS_ERROR } from "@core/backup/config";
import type { ScheduledBackupDeps, VaultBackup } from "@core/backup/run";
import { setOverride } from "@core/dev-flags";
import { backupsNeedTwoFactor, vaultWithSettings } from "@core/test/vault-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The extension's scheduled run wires platform I/O around @core's runner; the runner and the
// upload are faked so only that wiring is under test.

const h = vi.hoisted(() => ({
	deps: null as ScheduledBackupDeps | null,
	/** The snapshot record each run was handed. */
	records: [] as unknown[],
	meta: new Map<string, unknown>(),
	/** What each run handed the planner. */
	planned: [] as BuildBackupInput[],
	/** Vaults whose key the crypto host holds. It only takes base64 off. */
	open: [] as string[],
	/** Vaults whose key opens nothing that was sealed before. */
	otherKey: [] as string[],
	hostDown: false,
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
	planBackup: async (input: BuildBackupInput) => {
		h.planned.push(input);
		return { fingerprint: "f", attachments: 0, body: async () => ({ size: 0 }) };
	},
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
vi.mock("./offscreen-client", () => ({
	sendToOffscreen: async (m: {
		type: string;
		vaultId: string;
		payload: { ciphertext: string };
	}) => {
		if (h.hostDown || !h.open.includes(m.vaultId)) return { ok: false };
		if (m.type === "CRYPTO_ENCRYPT_OUTER") return { ok: true, data: { iv: "", ciphertext: "" } };
		if (h.otherKey.includes(m.vaultId)) return { ok: false };
		return { ok: true, data: atob(m.payload.ciphertext) };
	},
}));
vi.mock("./session", () => ({ unlockedVaultIds: () => h.open, anyVaultOpen: () => true }));

const { runDueBackups } = await import("./backup");

beforeEach(() => {
	h.deps = null;
	h.records = [];
	h.planned = [];
	h.open = [];
	h.otherKey = [];
	h.hostDown = false;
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

describe("sealed credentials in the extension", () => {
	const creds = { iv: "IV", ciphertext: btoa("secret") };
	const open = async () => {
		await runDueBackups(() => true);
		return h.deps?.openCreds("v1", creds);
	};

	it("open with their vault's key, or another open vault's", async () => {
		h.open = ["v1"];
		expect(await open()).toEqual({ plaintext: "secret" });
		h.open = ["v1", "v2"];
		h.otherKey = ["v1"];
		expect(await open()).toEqual({ plaintext: "secret" });
	});

	it("fail when their vault is open and no key fits", async () => {
		h.open = ["v1", "v2"];
		h.otherKey = ["v1", "v2"];
		await expect(open()).rejects.toThrow(FOREIGN_CREDS_ERROR);
	});

	it("wait while their vault is locked, or the crypto host doesn't answer", async () => {
		h.open = ["v2"];
		h.otherKey = ["v2"];
		expect(await open()).toBeNull();
		h.open = ["v1"];
		h.hostDown = true;
		expect(await open()).toBeNull();
	});
});

describe("two-factor backups in the extension", () => {
	it("wait rather than go up without their second factor, and only with the feature on", async () => {
		const { planBackup } =
			await vi.importActual<typeof import("@core/backup/archive")>("@core/backup/archive");
		const vault = { ...VAULT, blob: vaultWithSettings(backupsNeedTwoFactor()) };
		h.open = ["v1"];
		const plan = async () => {
			await runDueBackups(() => true);
			// The runner's own order: which vaults there are, then what each looks like.
			await h.deps?.listVaults();
			await h.deps?.hashVault(vault);
			return planBackup({ ...h.planned.at(-1)!, listCache: undefined });
		};
		expect((await plan()).blocked).toBeUndefined();
		setOverride("twoFactor", true);
		expect((await plan()).blocked).toEqual({ reason: "two-factor", need: "factor" });
	});
});
