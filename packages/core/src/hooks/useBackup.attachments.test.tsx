/** @vitest-environment happy-dom */
import { act, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { runBackup } from "../backup";
import { backupFingerprint, openBackup, restoreAttachments } from "../backup/archive";
import { type BackupTargetConfig, backupTargetsKeyFor, sealedSecrets } from "../backup/config";
import { savedAtKeyFor } from "../backup/on-save";
import { keptSlotsKeyFor } from "../backup/two-factor";
import type { Platform } from "../context/PlatformContext";
import { clearOverrides, setOverride } from "../dev-flags";
import { memoryBlobStore, sha256Hex } from "../test/memory-blob-store";
import { fileRecord, fill, testVaultBytes } from "../test/vault-fixtures";
import { mountBackup } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

// "Back up now" packs a vault the same way the scheduler does, and records the same
// fingerprint. If it recorded the uploaded body's hash instead, the scheduler's comparison
// would never match it and every manual backup of a vault with attachments would be redone.

type Body = { size: number; read(offset: number, length: number): Promise<Uint8Array> };
const uploaded = vi.hoisted(() => [] as Body[]);
const handed = vi.hoisted(() => [] as unknown[]);
vi.mock("../backup", async (importOriginal) => ({
	...(await importOriginal<typeof import("../backup")>()),
	runBackup: vi.fn(async (_target: unknown, body: Body, opts: { record?: unknown }) => {
		uploaded.push(body);
		handed.push(opts.record);
		const record = { snapshots: ["bramble/new", "bramble/old"], olderSnapshots: [] };
		return { key: "k", hash: "h", uploaded: body.size, prunedKeys: [], record };
	}),
}));

afterEach(() => {
	cleanup();
	uploaded.length = 0;
	handed.length = 0;
});

const VAULT = "11111111-2222-4333-8444-555555555555";

const TARGET: BackupTargetConfig = {
	id: "t1",
	providerId: "s3",
	provider: "s3",
	endpoint: "https://s3.example.com",
	bucket: "backups",
	frequency: "daily",
	keep: 30,
	creds: { iv: "IV", ciphertext: "CREDS" },
};

async function makePlatform() {
	const attachment = fill(90, 4);
	const hash = await sha256Hex(attachment);
	const payloadCt = fill(32, 8);
	const blob = testVaultBytes(payloadCt);
	const payload = JSON.stringify({
		entries: [],
		tombstones: [],
		files: [fileRecord({ hash, size: attachment.length })],
	});
	const { store: blobs } = memoryBlobStore();
	await blobs.put(hash, attachment);

	const store = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: VAULT, label: "", createdAt: 1 }] }],
		[backupTargetsKeyFor(VAULT), [TARGET]],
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
			readVaultBlob: vi.fn(async () => blob),
		},
		crypto: {
			// The vault's payload opens to its attachment list; anything else is the credential.
			decryptWithVek: vi.fn(async (_iv: string, ct: string) =>
				ct === bytesToBase64(payloadCt)
					? payload
					: sealedSecrets({ accessKeyId: "k", secretAccessKey: "s" }, TARGET),
			),
			encryptWithVek: vi.fn(async () => ({ iv: "IV2", ciphertext: "CT2" })),
		},
		shell: {},
		files: { forVault: () => ({ blobs }), deleteVault: async () => {} },
	} as unknown as Platform;
	return { platform, store, blob, attachment, hash };
}

it("uploads one archive with the vault and its attachments, and records the fingerprint", async () => {
	const { platform, store, blob, attachment, hash } = await makePlatform();
	const hook = mountBackup(platform);
	await act(async () => {});

	await act(async () => {
		await hook.current?.backupNow();
	});

	const body = uploaded[0] as Body;
	const read = await openBackup(body);
	if (read.kind !== "archive") throw new Error("expected an archive");
	expect(read.vault).toEqual(blob);
	const back = memoryBlobStore().store;
	await restoreAttachments(back, body, read.attachments);
	expect(await back.read(hash)).toEqual(attachment);

	const saved = (store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[])[0];
	expect(saved?.lastError).toBeUndefined();
	// The scheduler's value, not the uploaded body's hash, so the two never disagree.
	expect(saved?.lastVaultHash).toBe(await backupFingerprint(blob, [hash]));
	expect(saved?.waiting).toBeUndefined();
});

// The next prune deletes only what this record names (see SnapshotRecord), so a manual backup
// hands the run the target's record and keeps the one the run returns.
it("hands the run the target's snapshot record and keeps the one it returns", async () => {
	const { platform, store } = await makePlatform();
	store.set(backupTargetsKeyFor(VAULT), [
		{ ...TARGET, snapshots: ["bramble/old"], olderSnapshots: [] },
	]);
	const hook = mountBackup(platform);
	await act(async () => {});

	await act(async () => {
		await hook.current?.backupNow();
	});

	expect(handed[0]).toMatchObject({ snapshots: ["bramble/old"], olderSnapshots: [] });
	const saved = (store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[])[0];
	expect(saved).toMatchObject({ snapshots: ["bramble/new", "bramble/old"], olderSnapshots: [] });
});

// Dated from before the vault was read, so a save made during the upload is newer than it and
// still goes up.
it("dates a manual backup from its start", async () => {
	const { platform, store } = await makePlatform();
	const hook = mountBackup(platform);
	await act(async () => {});
	const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
	vi.mocked(runBackup).mockImplementationOnce(async () => {
		clock.mockReturnValue(9000);
		return { key: "k", hash: "h", uploaded: 1, prunedKeys: [], record: {} };
	});
	await act(async () => {
		await hook.current?.backupNow();
	});
	clock.mockRestore();
	const saved = (store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[])[0];
	expect(saved?.lastBackupAt).toBe(1000);
});

// The desktop's shell rejects with a plain string, which has no message to read.
it("records a manual backup rejected with a plain string as failed", async () => {
	const { platform, store } = await makePlatform();
	const last = { lastBackupAt: 111, lastVaultHash: "OLD" };
	store.set(backupTargetsKeyFor(VAULT), [{ ...TARGET, ...last }]);
	const hook = mountBackup(platform);
	await act(async () => {});
	vi.mocked(runBackup).mockRejectedValueOnce("request failed: dns error");
	await act(async () => {
		await hook.current?.backupNow();
	});
	const saved = (store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[])[0];
	expect(saved).toMatchObject({ ...last, lastError: "request failed: dns error", failures: 1 });
});

it("turning on backups after a save counts as one", async () => {
	const { platform, store } = await makePlatform();
	const hook = mountBackup(platform);
	await act(async () => {});
	await act(async () => {
		await hook.current?.setOnSave("t1", true);
	});
	const saved = (store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[])[0];
	expect(saved).toMatchObject({ onSave: true, frequency: "daily" });
	expect(store.get(savedAtKeyFor(VAULT))).toBeTypeOf("number");
});

it("makes no manual backup without the second factor this device was told it needs", async () => {
	const { platform, store } = await makePlatform();
	store.set(keptSlotsKeyFor(VAULT), {});
	const hook = mountBackup(platform);
	await act(async () => {});
	setOverride("twoFactor", true);
	await act(async () => {
		await hook.current?.backupNow();
	});
	clearOverrides();
	expect(uploaded).toEqual([]);
	const saved = (store.get(backupTargetsKeyFor(VAULT)) as BackupTargetConfig[])[0];
	expect(saved?.waiting).toEqual({ reason: "two-factor", need: "factor" });
});
