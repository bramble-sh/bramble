import { describe, expect, it, vi } from "vitest";
import {
	type BackupFrequency,
	type BackupSecrets,
	type BackupTargetConfig,
	FOREIGN_CREDS_ERROR,
	MOVED_CREDS_ERROR,
	sealedSecrets,
} from "./config";
import { runScheduledBackups, type ScheduledBackupDeps, type VaultBackup } from "./run";
import { SAVE_COOLDOWN_MS } from "./schedule";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

function target(
	id: string,
	frequency: BackupFrequency,
	extra: Partial<BackupTargetConfig> = {},
): BackupTargetConfig {
	return {
		id,
		providerId: "s3",
		provider: "s3",
		frequency,
		keep: 30,
		creds: { iv: id, ciphertext: "x" }, // iv == id, so fakes can key off it
		...extra,
	};
}

const ONE_VAULT: VaultBackup[] = [{ id: "v1", blob: new Uint8Array([1, 2, 3]), isDefault: true }];

// In-memory fakes. `byVault` is each vault's own target list; `uploadFail` and `locked` are keyed
// by target id and vault id. `hash` is per vault, defaulting to "CUR".
function harness(
	byVault: Record<string, BackupTargetConfig[]>,
	opts: {
		hashes?: Record<string, string>;
		vaults?: VaultBackup[];
		uploadFail?: Set<string>;
		locked?: Set<string>;
		/** What a target's credentials open to, by target id; sealed for a bare S3 target if absent. */
		sealed?: Record<string, string>;
		savedAt?: Record<string, number>;
	} = {},
) {
	const store: Record<string, BackupTargetConfig[]> = { ...byVault };
	const uploaded: { vaultId: string; id: string; blob: Uint8Array }[] = [];
	const secretsOf: Record<string, unknown> = {};
	const deps: ScheduledBackupDeps = {
		listVaults: async () => opts.vaults ?? ONE_VAULT,
		loadTargets: async (vaultId) => store[vaultId] ?? [],
		saveTargets: async (vaultId, targets) => {
			store[vaultId] = targets;
		},
		savedAt: async (vaultId) => opts.savedAt?.[vaultId],
		hashVault: async (v) => opts.hashes?.[v.id] ?? "CUR",
		openCreds: async (vaultId, creds) =>
			opts.locked?.has(vaultId)
				? null
				: {
						plaintext:
							opts.sealed?.[creds.iv] ??
							sealedSecrets({ accessKeyId: "k", secretAccessKey: "s" }, { provider: "s3" }),
					},
		upload: async (vaultId, t, secrets, vault) => {
			if (opts.uploadFail?.has(t.id)) throw new Error("upload boom");
			uploaded.push({ vaultId, id: t.id, blob: vault.blob });
			secretsOf[t.id] = secrets;
			return { snapshots: [`snap-${uploaded.length}`, ...(t.snapshots ?? [])], olderSnapshots: [] };
		},
	};
	return {
		deps,
		uploaded,
		secretsOf,
		current: (vaultId: string) => store[vaultId] ?? [],
	};
}

const TWO_VAULTS: VaultBackup[] = [
	{ id: "a", blob: new Uint8Array([1]), isDefault: true },
	{ id: "b", blob: new Uint8Array([2]), isDefault: false },
];

describe("runScheduledBackups", () => {
	it("uploads a due+changed target and records success", async () => {
		const h = harness({ v1: [target("a", "daily", { lastVaultHash: "OLD" })] });
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded.map((u) => u.id)).toEqual(["a"]);
		expect(res).toEqual({
			attempted: 1,
			succeeded: [{ vaultId: "v1", id: "a" }],
			failed: [],
			skipped: 0,
			waiting: 0,
		});
		const saved = h.current("v1")[0];
		expect(saved?.lastBackupAt).toBe(NOW);
		expect(saved?.lastVaultHash).toBe("CUR");
		expect(saved?.lastError).toBeUndefined();
	});

	it("backs up only the vault that was saved, and only the target that asks for it", async () => {
		const last = { lastBackupAt: NOW - DAY / 2, lastVaultHash: "OLD" };
		const h = harness(
			{
				a: [target("a1", "off", { ...last, onSave: true }), target("a2", "daily", last)],
				b: [target("b1", "off", { ...last, onSave: true })],
			},
			{ vaults: TWO_VAULTS, savedAt: { a: NOW - 1 } },
		);
		await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded.map((u) => u.id)).toEqual(["a1"]);
		// The save is covered now, so nothing is due until the next one.
		expect((await runScheduledBackups(h.deps, NOW + DAY / 4)).attempted).toBe(0);
	});

	it("says when a save made during the upload, or the cooldown, may go up", async () => {
		const savedAt = { v1: NOW - 1 };
		const h = harness({ v1: [target("a", "off", { onSave: true })] }, { savedAt });
		const upload = h.deps.upload;
		h.deps.upload = async (...args) => {
			savedAt.v1 = NOW + 5000;
			return upload(...args);
		};
		const next = NOW + SAVE_COOLDOWN_MS;
		expect((await runScheduledBackups(h.deps, NOW)).nextSaveAt).toBe(next);
		expect((await runScheduledBackups(h.deps, NOW + 60_000)).nextSaveAt).toBe(next);
	});

	// Waking for either would spin: nothing about it changes with time.
	it("gives no time for a save held up by a lock or a missing file", async () => {
		const targets = () => ({ v1: [target("a", "off", { onSave: true })] });
		const savedAt = { v1: NOW - 1 };
		const locked = harness(targets(), { savedAt, locked: new Set(["v1"]) });
		expect(await runScheduledBackups(locked.deps, NOW)).toMatchObject({ skipped: 1 });
		expect((await runScheduledBackups(locked.deps, NOW)).nextSaveAt).toBeUndefined();
		const missing = harness(targets(), { savedAt });
		missing.deps.blocked = async () => ({ reason: "missing", count: 1 });
		expect((await runScheduledBackups(missing.deps, NOW)).nextSaveAt).toBeUndefined();
	});

	it("never reads the last save for a vault with no target that wants it", async () => {
		const h = harness({ v1: [target("a", "daily")] });
		h.deps.savedAt = vi.fn(async () => NOW);
		await runScheduledBackups(h.deps, NOW);
		expect(h.deps.savedAt).not.toHaveBeenCalled();
	});

	// The next prune deletes only what this record names, so it has to outlive the run.
	it("keeps what the upload says the folder holds of this device's snapshots", async () => {
		const h = harness({
			v1: [
				target("a", "daily", { lastVaultHash: "OLD", snapshots: ["snap-0"], olderSnapshots: [] }),
			],
		});
		await runScheduledBackups(h.deps, NOW);
		expect(h.current("v1")[0]).toMatchObject({
			snapshots: ["snap-1", "snap-0"],
			olderSnapshots: [],
		});
	});

	it("keeps the record it had when an upload fails", async () => {
		const h = harness(
			{ v1: [target("a", "daily", { lastVaultHash: "OLD", snapshots: ["snap-0"] })] },
			{ uploadFail: new Set(["a"]) },
		);
		await runScheduledBackups(h.deps, NOW);
		expect(h.current("v1")[0]?.snapshots).toEqual(["snap-0"]);
	});

	// The issue-#49 invariant: a target belongs to one vault, and only ever sees that vault's blob.
	it("backs up each vault to its own targets only", async () => {
		const h = harness(
			{
				a: [target("ta", "daily", { lastVaultHash: "OLD" })],
				b: [target("tb", "daily", { lastVaultHash: "OLD" })],
			},
			{ vaults: TWO_VAULTS },
		);
		await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded).toEqual([
			{ vaultId: "a", id: "ta", blob: TWO_VAULTS[0]?.blob },
			{ vaultId: "b", id: "tb", blob: TWO_VAULTS[1]?.blob },
		]);
	});

	// Each vault's own fingerprint gates its own targets: editing one vault must not re-upload
	// another whose bytes did not change.
	it("skips a vault whose hash is unchanged while another vault still runs", async () => {
		const h = harness(
			{
				a: [target("ta", "daily", { lastVaultHash: "SAME" })],
				b: [target("tb", "daily", { lastVaultHash: "OLD" })],
			},
			{ vaults: TWO_VAULTS, hashes: { a: "SAME", b: "NEW" } },
		);
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded.map((u) => u.id)).toEqual(["tb"]);
		expect(res.attempted).toBe(1);
	});

	// A locked vault cannot unwrap its own target credentials. That is a "not yet", not a failure:
	// no error is painted in the UI and the target stays due for the next unlock.
	it("skips a locked vault's targets without recording an error", async () => {
		const h = harness(
			{
				a: [target("ta", "daily", { lastVaultHash: "OLD" })],
				b: [target("tb", "daily", { lastVaultHash: "OLD", lastBackupAt: 111 })],
			},
			{ vaults: TWO_VAULTS, locked: new Set(["b"]) },
		);
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded.map((u) => u.id)).toEqual(["ta"]);
		expect(res.skipped).toBe(1);
		expect(res.failed).toEqual([]);
		const tb = h.current("b")[0];
		expect(tb?.lastError).toBeUndefined();
		expect(tb?.lastBackupAt).toBe(111); // still due
	});

	// The desktop keeps credentials in the OS credential store, so a run needs no vault key at
	// all: that is what lets a locked vault still meet its schedule there.
	it("uploads a target whose credentials the OS holds without decrypting anything", async () => {
		const h = harness({
			v1: [target("a", "daily", { lastVaultHash: "OLD", creds: { wrap: "os" } })],
		});
		h.deps.openCreds = async () => {
			throw new Error("must not be asked to decrypt an OS-held credential");
		};
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded.map((u) => u.id)).toEqual(["a"]);
		expect(res.succeeded).toEqual([{ vaultId: "v1", id: "a" }]);
		expect(h.current("v1")[0]?.lastBackupAt).toBe(NOW);
	});

	it("does nothing when no target is due", async () => {
		const h = harness({
			v1: [
				target("a", "off", { lastVaultHash: "OLD" }),
				target("b", "weekly", { lastBackupAt: NOW - DAY, lastVaultHash: "OLD" }),
			],
		});
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded).toEqual([]);
		expect(res).toEqual({ attempted: 0, succeeded: [], failed: [], skipped: 0, waiting: 0 });
	});

	it("skips a due-but-unchanged target (no upload)", async () => {
		const h = harness({
			v1: [target("a", "daily", { lastBackupAt: NOW - 2 * DAY, lastVaultHash: "CUR" })],
		});
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded).toEqual([]);
		expect(res.attempted).toBe(0);
	});

	it("records a failed upload without advancing lastBackupAt; others still succeed", async () => {
		const h = harness(
			{
				v1: [
					target("a", "daily", { lastVaultHash: "OLD", lastBackupAt: 111 }),
					target("b", "daily", { lastVaultHash: "OLD" }),
				],
			},
			{ uploadFail: new Set(["a"]) },
		);
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded.map((u) => u.id)).toEqual(["b"]);
		expect(res.failed).toEqual([{ vaultId: "v1", id: "a", error: "upload boom" }]);
		const a = h.current("v1").find((t) => t.id === "a");
		const b = h.current("v1").find((t) => t.id === "b");
		expect(a?.lastBackupAt).toBe(111); // NOT advanced
		expect(a?.lastError).toBe("upload boom");
		expect(b?.lastBackupAt).toBe(NOW);
		expect(b?.lastError).toBeUndefined();
	});

	// The desktop's shell rejects with a plain string. Read as an Error it had no message, and the
	// outcome then counted as a backup: no error, no retry, and the vault taken as already uploaded.
	it.each([
		["a plain string", "request failed: dns error", "request failed: dns error"],
		["an Error with no message", new Error(""), expect.stringMatching(/\S/)],
		["nothing at all", undefined, expect.stringMatching(/\S/)],
	])("records an upload rejected with %s as failed", async (_, rejection, error) => {
		const last = { lastVaultHash: "OLD", lastBackupAt: 111 };
		const h = harness({ v1: [target("a", "daily", last)] });
		h.deps.upload = () => Promise.reject(rejection);
		const res = await runScheduledBackups(h.deps, NOW);
		expect(res).toMatchObject({ succeeded: [], failed: [{ vaultId: "v1", id: "a", error }] });
		expect(h.current("v1")[0]).toMatchObject({ ...last, lastError: error, failures: 1 });
		// Tried again once the first delay is over, though the vault hasn't changed.
		expect((await runScheduledBackups(h.deps, NOW + 16 * 60 * 1000)).attempted).toBe(1);
	});

	describe("credentials the open vault's key doesn't open", () => {
		const refuse = (h: ReturnType<typeof harness>, before = () => {}) => {
			h.deps.openCreds = async () => {
				before();
				throw new Error(FOREIGN_CREDS_ERROR);
			};
		};

		it("are a failure, tried again later", async () => {
			const h = harness({
				v1: [target("a", "daily", { lastBackupAt: 111, lastVaultHash: "OLD" })],
			});
			refuse(h);
			const res = await runScheduledBackups(h.deps, NOW);
			expect(res).toMatchObject({ skipped: 0, failed: [{ id: "a", error: FOREIGN_CREDS_ERROR }] });
			expect(h.current("v1")[0]).toMatchObject({
				lastBackupAt: 111,
				lastError: FOREIGN_CREDS_ERROR,
				failures: 1,
			});
		});

		// The vault's key changed under the run, and its credentials were sealed again right after.
		it("are no failure when they were replaced meanwhile", async () => {
			const h = harness({ v1: [target("a", "daily", { lastVaultHash: "OLD" })] });
			const again = target("a", "daily", {
				lastVaultHash: "OLD",
				creds: { iv: "again", ciphertext: "y" },
			});
			refuse(h, () => void h.deps.saveTargets("v1", [again]));
			expect(await runScheduledBackups(h.deps, NOW)).toMatchObject({ skipped: 1, failed: [] });
			expect(h.current("v1")).toEqual([again]);
		});

		it("are no failure when they were replaced while a later target uploaded", async () => {
			const old = { lastVaultHash: "OLD" };
			const h = harness({ v1: [target("a", "daily", old), target("b", "daily", old)] });
			const again = target("a", "daily", { ...old, creds: { iv: "again", ciphertext: "y" } });
			const { openCreds, upload } = h.deps;
			let calls = 0;
			h.deps.openCreds = async (vaultId, creds) => {
				if (++calls === 1) throw new Error(FOREIGN_CREDS_ERROR);
				return openCreds(vaultId, creds);
			};
			h.deps.upload = async (...args) => {
				await h.deps.saveTargets("v1", [again, target("b", "daily", old)]);
				return upload(...args);
			};
			expect(await runScheduledBackups(h.deps, NOW)).toMatchObject({
				skipped: 1,
				failed: [],
				succeeded: [{ id: "b" }],
			});
			expect(h.current("v1")[0]).toEqual(again);
		});

		// Carried over from the device-global list: sealed under whichever vault entered them.
		it("may be another vault's, while one whose key would be tried is locked", async () => {
			const run = async (othersLocked?: () => boolean, extra = { sharedFolder: true }) => {
				const h = harness({ a: [target("ta", "daily", extra)], b: [] }, { vaults: TWO_VAULTS });
				refuse(h);
				h.deps.othersLocked = othersLocked;
				return runScheduledBackups(h.deps, NOW);
			};
			expect(await run(() => true)).toMatchObject({ skipped: 1, failed: [] });
			expect((await run(() => false)).failed).toHaveLength(1);
			// Where only a target's own vault is ever asked, it would wait for good.
			expect((await run()).failed).toHaveLength(1);
			expect((await run(() => true, { sharedFolder: false })).failed).toHaveLength(1);
		});
	});

	it("records a credential-decrypt error as a failed target", async () => {
		const h = harness({ v1: [target("a", "daily", { lastVaultHash: "OLD" })] });
		h.deps.openCreds = async () => {
			throw new Error("bad creds");
		};
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded).toEqual([]);
		expect(res.failed).toEqual([{ vaultId: "v1", id: "a", error: "bad creds" }]);
		expect(h.current("v1")[0]?.lastError).toBe("bad creds");
	});
});

// The pieces composed: isDue holds a failed target off, applyBackupOutcomes counts the failures,
// and a success clears both. Unit tests cover each half; this is the loop the desktop tick runs.
describe("runScheduledBackups: retry backoff", () => {
	it("stops retrying a failing target every tick", async () => {
		const h = harness({ v1: [target("t1", "daily")] }, { uploadFail: new Set(["t1"]) });

		const first = await runScheduledBackups(h.deps, NOW);
		expect(first.failed).toHaveLength(1);
		expect(h.current("v1")[0]).toMatchObject({ failures: 1, failedAt: NOW });

		// Five minutes later, the next tick. Before the backoff this attempted again, and would
		// have gone on doing so twelve times an hour for as long as the credential stayed wrong.
		const soon = await runScheduledBackups(h.deps, NOW + 5 * 60 * 1000);
		expect(soon.attempted).toBe(0);
		expect(h.current("v1")[0]?.failures).toBe(1);

		// Past the first delay it tries once more, and fails again, so the next wait is longer.
		const later = await runScheduledBackups(h.deps, NOW + 16 * 60 * 1000);
		expect(later.failed).toHaveLength(1);
		expect(h.current("v1")[0]?.failures).toBe(2);
	});

	it("resumes as normal once a run succeeds", async () => {
		const failing = new Set(["t1"]);
		const h = harness({ v1: [target("t1", "daily")] }, { uploadFail: failing });

		await runScheduledBackups(h.deps, NOW);
		expect(h.current("v1")[0]?.failures).toBe(1);

		// The user fixes the credential. (Editing the target clears the backoff too; this covers
		// the other route, where whatever was broken simply recovers.)
		failing.delete("t1");
		const ok = await runScheduledBackups(h.deps, NOW + 16 * 60 * 1000);
		expect(ok.succeeded).toHaveLength(1);
		expect(h.current("v1")[0]).toMatchObject({
			failures: undefined,
			failedAt: undefined,
			lastError: undefined,
		});
	});

	// A locked vault is a skip, not a failure: backing it off would delay the very run it is
	// waiting for, and nothing about the target is wrong.
	it("does not back off a target whose vault is locked", async () => {
		const h = harness({ v1: [target("t1", "daily")] }, { locked: new Set(["v1"]) });
		const r = await runScheduledBackups(h.deps, NOW);
		expect(r.skipped).toBe(1);
		expect(h.current("v1")[0]?.failures).toBeUndefined();
	});

	// One target's backoff must not stall the vault's other destinations, nor stop the vault
	// being looked at: the run loop skips a whole vault when none of its targets is due.
	it("keeps backing up other targets beside a backed-off one", async () => {
		const h = harness(
			{ v1: [target("bad", "daily"), target("good", "daily")] },
			{ uploadFail: new Set(["bad"]) },
		);
		await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded.map((u) => u.id)).toEqual(["good"]);

		// A destination added five minutes later, while `bad` is still inside its first backoff.
		h.current("v1").push(target("fresh", "daily"));
		const next = await runScheduledBackups(h.deps, NOW + 5 * 60 * 1000);
		expect(next.succeeded.map((s) => s.id)).toEqual(["fresh"]);
		expect(next.failed).toHaveLength(0);
	});
});

// A vault that cannot be backed up whole is not backed up at all: nothing uploads in its place,
// and the target says what it is waiting for instead of reading as current.
describe("runScheduledBackups never makes a partial backup", () => {
	it("uploads nothing for a blocked vault, marks it waiting, and stays due", async () => {
		const h = harness({ v1: [target("a", "daily", { lastVaultHash: "OLD" })] });
		let uploads = 0;
		h.deps.upload = async () => {
			uploads++;
		};
		h.deps.blocked = async () => ({ reason: "missing" as const, count: 2 });

		const result = await runScheduledBackups(h.deps, NOW);
		expect(uploads).toBe(0);
		expect(result.waiting).toBe(1);
		const t = h.current("v1")[0];
		expect(t?.waiting).toEqual({ reason: "missing", count: 2 });
		// Neither a success nor a failure: no new timestamp, no backoff.
		expect(t?.lastBackupAt).toBeUndefined();
		expect(t?.failures).toBeUndefined();
	});

	it("clears the wait with the next backup that is made", async () => {
		const h = harness({ v1: [target("a", "daily", { lastVaultHash: "OLD" })] });
		h.deps.blocked = async () => ({ reason: "locked" as const });
		await runScheduledBackups(h.deps, NOW);
		expect(h.current("v1")[0]?.waiting).toEqual({ reason: "locked" });

		h.deps.blocked = async () => undefined;
		await runScheduledBackups(h.deps, NOW + 60_000);
		expect(h.current("v1")[0]?.waiting).toBeUndefined();
		expect(h.current("v1")[0]?.lastBackupAt).toBe(NOW + 60_000);
	});

	it("clears a stale wait when the vault turns out to be backed up already", async () => {
		const h = harness({
			v1: [target("a", "daily", { lastVaultHash: "SAME", waiting: { reason: "locked" } })],
		});
		h.deps.hashVault = async () => "SAME";
		await runScheduledBackups(h.deps, NOW);
		expect(h.current("v1")[0]?.waiting).toBeUndefined();
	});
});

// The address a target names is stored in the clear beside its sealed credentials, so it is only
// trusted when the credentials were sealed for it.
describe("credentials and the address they were sealed for", () => {
	const S3 = { provider: "s3", endpoint: "https://s3.example.com/path" } as const;
	const SECRETS: BackupSecrets = { accessKeyId: "k", secretAccessKey: "s" };

	it("are used for that address", async () => {
		const h = harness(
			{ v1: [target("a", "daily", { ...S3, lastVaultHash: "OLD" })] },
			{
				sealed: {
					a: sealedSecrets(SECRETS, { provider: "s3", endpoint: "https://s3.example.com" }),
				},
			},
		);
		const res = await runScheduledBackups(h.deps, NOW);
		expect(res.succeeded).toEqual([{ vaultId: "v1", id: "a" }]);
		expect(h.secretsOf.a).toEqual(SECRETS);
	});

	it("are refused for any other address or provider, and nothing is sent", async () => {
		const elsewhere = sealedSecrets(SECRETS, { provider: "s3", endpoint: "https://other.example" });
		const webdav = sealedSecrets(
			{ username: "u", password: "p" },
			{
				provider: "webdav",
				serverUrl: "https://s3.example.com",
			},
		);
		const dropbox = sealedSecrets({ refreshToken: "r" }, { provider: "dropbox" });
		const h = harness(
			{
				v1: ["a", "b", "c"].map((id) => target(id, "daily", { ...S3, lastVaultHash: "OLD" })),
			},
			{ sealed: { a: elsewhere, b: webdav, c: dropbox } },
		);
		const res = await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded).toEqual([]);
		expect(res.failed.map((f) => f.error)).toEqual([
			MOVED_CREDS_ERROR,
			MOVED_CREDS_ERROR,
			MOVED_CREDS_ERROR,
		]);
		expect(h.current("v1").map((t) => t.lastError)).toEqual([
			MOVED_CREDS_ERROR,
			MOVED_CREDS_ERROR,
			MOVED_CREDS_ERROR,
		]);
	});

	// Only the open vault can tell them from a copy put back (bindOldFormCreds), so it seals them
	// again with their address first, and a run leaves them for later, as it would a locked vault's.
	it("sealed before the address went in with them are left for the open vault", async () => {
		const t = target("a", "daily", { ...S3, lastVaultHash: "OLD" });
		const h = harness({ v1: [t] }, { sealed: { a: JSON.stringify(SECRETS) } });
		const res = await runScheduledBackups(h.deps, NOW);
		expect(res.skipped).toBe(1);
		expect(res.failed).toEqual([]);
		expect(h.uploaded).toEqual([]);
		expect(h.current("v1")).toEqual([t]);
	});
});

describe("a vault deleted while its backup goes up", () => {
	it("doesn't get its target list back", async () => {
		const h = harness({ v1: [target("a", "daily", { lastVaultHash: "OLD" })] });
		const saveTargets = vi.spyOn(h.deps, "saveTargets");
		const upload = h.deps.upload;
		h.deps.upload = async (...args) => {
			h.deps.loadTargets = async () => [];
			return upload(...args);
		};
		await runScheduledBackups(h.deps, NOW);
		expect(h.uploaded).toHaveLength(1);
		expect(saveTargets).not.toHaveBeenCalled();
	});
});
