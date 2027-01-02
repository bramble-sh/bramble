import { describe, expect, it } from "vitest";
import {
	backupKey,
	MAX_RECORDED,
	passwordOnlyToOffer,
	removeSnapshots,
	runBackup,
	type SnapshotRecord,
	STALE_UPLOAD_MS,
	selectForPruning,
	selectStaleUploads,
	uploadTempKey,
} from "./orchestrator";
import { sha256Hex } from "./sigv4";
import { type BackupObject, type BackupTarget, readAll } from "./types";
import { bytesSource } from "./zip";

// What each target remembers between runs, as a device keeps it on the target's config.
const records = new WeakMap<BackupTarget, SnapshotRecord>();

/** One backup of these bytes, fingerprinted the way a plain vault is, by a device that keeps the
 *  target's record between runs. */
async function run(
	target: BackupTarget,
	bytes: Uint8Array,
	opts: Omit<Parameters<typeof runBackup>[2], "fingerprint"> = {},
) {
	const result = await runBackup(target, bytesSource(bytes), {
		fingerprint: await sha256Hex(bytes),
		record: records.get(target),
		...opts,
	});
	records.set(target, result.record);
	return result;
}

/** A record saying this device wrote every one of these. */
const wrote = (objs: BackupObject[]): SnapshotRecord => ({
	snapshots: objs.map((o) => o.key),
	olderSnapshots: [],
});

/** A prune of the default folder, run after every stamp these tests use. */
const at = (vaultId?: string) => ({
	prefix: "bramble",
	now: new Date("2026-12-31T00:00:00Z"),
	vaultId,
});

function mockTarget() {
	const store = new Map<string, Uint8Array>();
	const removed: string[] = [];
	const target: BackupTarget = {
		async put(key, body) {
			store.set(key, await readAll(body));
		},
		async get(key) {
			const v = store.get(key);
			if (!v) throw new Error("404");
			return v;
		},
		async list(prefix) {
			return [...store.entries()]
				.filter(([k]) => k.startsWith(prefix))
				.map(([k, v]): BackupObject => ({ key: k, size: v.byteLength }));
		},
		async remove(key) {
			store.delete(key);
			removed.push(key);
		},
	};
	return { target, store, removed };
}

describe("backup orchestrator", () => {
	it("builds a short, sortable object key", () => {
		expect(backupKey("bramble", "20260710T224759Z", "deadbeefcafe")).toBe(
			"bramble/bramble-20260710T224759Z-deadbeef.bramble",
		);
	});

	it("selects the oldest keys beyond keep for pruning", () => {
		const objs: BackupObject[] = [
			{ key: "bramble/bramble-20260101T000000Z-aaaaaaaa.bramble", size: 1 },
			{ key: "bramble/bramble-20260102T000000Z-bbbbbbbb.bramble", size: 1 },
			{ key: "bramble/bramble-20260103T000000Z-cccccccc.bramble", size: 1 },
		];
		const record = wrote(objs);
		expect(selectForPruning(objs, 2, { ...at(), record }).prune).toEqual([
			"bramble/bramble-20260101T000000Z-aaaaaaaa.bramble",
		]);
		expect(selectForPruning(objs, 5, { ...at(), record }).prune).toEqual([]);
	});

	it("tags a key with the vault it belongs to, still sorting chronologically", () => {
		const key = backupKey("bramble", "20260710T224759Z", "deadbeefcafe", "9f2c1a44-0000-4000");
		expect(key).toBe("bramble/bramble-20260710T224759Z-deadbeef-v9f2c1a44.bramble");
		// The stamp is still the first thing that varies, so lexical order stays chronological.
		const earlier = backupKey("bramble", "20260709T000000Z", "ffff", "9f2c1a44-0000-4000");
		expect([key, earlier].sort()).toEqual([earlier, key]);
	});

	// The data-loss case an adversarial review turned up: two vaults are allowed to point at the
	// same folder (the folder field is optional and defaults blank), and without scoping each
	// vault's prune counted the other's snapshots towards keep-N and deleted them.
	it("never prunes another vault's snapshots from a shared folder", () => {
		const objs: BackupObject[] = [
			{ key: "bramble/bramble-20260101T000000Z-aaaaaaaa-vaaaaaaaa.bramble", size: 1 },
			{ key: "bramble/bramble-20260102T000000Z-bbbbbbbb-vbbbbbbbb.bramble", size: 1 },
			{ key: "bramble/bramble-20260103T000000Z-cccccccc-vbbbbbbbb.bramble", size: 1 },
			{ key: "bramble/bramble-20260104T000000Z-dddddddd-vbbbbbbbb.bramble", size: 1 },
		];
		const record = wrote(objs);
		// Vault B is over its keep of 2, but vault A's lone (older) snapshot is not its to delete.
		expect(selectForPruning(objs, 2, { ...at("bbbbbbbb-0000-4000"), record }).prune).toEqual([
			"bramble/bramble-20260102T000000Z-bbbbbbbb-vbbbbbbbb.bramble",
		]);
		// And vault A, with one snapshot and keep 2, deletes nothing at all.
		expect(selectForPruning(objs, 2, { ...at("aaaaaaaa-0000-4000"), record }).prune).toEqual([]);
	});

	// Untagged keys are the legacy layout, where the folder already belonged to one vault. A
	// tagged run must leave them alone, and an untagged run must not sweep up tagged ones.
	it("keeps tagged and untagged snapshots in separate retention pools", () => {
		const objs: BackupObject[] = [
			{ key: "bramble/bramble-20260101T000000Z-aaaaaaaa.bramble", size: 1 },
			{ key: "bramble/bramble-20260102T000000Z-bbbbbbbb.bramble", size: 1 },
			{ key: "bramble/bramble-20260103T000000Z-cccccccc-vdddddddd.bramble", size: 1 },
		];
		const record = wrote(objs);
		expect(selectForPruning(objs, 1, { ...at("dddddddd-0000-4000"), record }).prune).toEqual([]);
		expect(selectForPruning(objs, 1, { ...at(), record }).prune).toEqual([
			"bramble/bramble-20260101T000000Z-aaaaaaaa.bramble",
		]);
	});

	// Housekeeping must not fail a snapshot that is already safely uploaded: a target whose
	// listing is broken would otherwise never advance its hash and re-upload on every tick.
	it("keeps the backup when pruning fails", async () => {
		const { target, store } = mockTarget();
		target.list = async () => {
			throw new Error("listing denied");
		};
		const res = await run(target, new TextEncoder().encode("vault"), { keep: 1 });
		expect(store.size).toBe(1);
		expect(res.prunedKeys).toEqual([]);
		expect(res.hash).toHaveLength(64);
	});

	it("uploads a dated snapshot and keeps only the newest N", async () => {
		const { target, store } = mockTarget();
		for (let day = 1; day <= 4; day++) {
			await run(target, new TextEncoder().encode(`vault-${day}`), {
				keep: 2,
				now: new Date(Date.UTC(2026, 0, day)),
			});
		}
		const keys = [...store.keys()];
		expect(keys.length).toBe(2);
		expect(keys.every((k) => k.includes("20260103") || k.includes("20260104"))).toBe(true);
	});

	it("keeps only the snapshot it just uploaded at keep 1", async () => {
		const { target, store } = mockTarget();
		for (let day = 1; day <= 3; day++) {
			await run(target, new TextEncoder().encode(`vault-${day}`), {
				keep: 1,
				now: new Date(Date.UTC(2026, 0, day)),
			});
		}
		const keys = [...store.keys()];
		expect(keys).toHaveLength(1);
		expect(keys[0]).toContain("20260103");
	});
});

// Deleting is the one thing Bramble asks a provider for that can lose the user something, and it
// exists only to serve keep-N. Giving that up is what lets someone hand over a credential that
// cannot destroy their backup history, so these pin the behaviour that makes it possible.
describe("append-only: keep everything", () => {
	it("prunes nothing at keep 0, rather than everything", () => {
		const objs: BackupObject[] = [1, 2, 3].map((n) => ({
			key: `bramble/bramble-2026010${n}T000000Z-aaaaaaaa.bramble`,
			size: 1,
		}));
		// `slice(0)` is every element: without the guard this deleted the lot, and 0 was only safe
		// because nothing could select it.
		const record = wrote(objs);
		expect(selectForPruning(objs, 0, { ...at(), record }).prune).toEqual([]);
		expect(selectForPruning(objs, -1, { ...at(), record }).prune).toEqual([]);
	});

	it("never lists or deletes, so a credential needs neither permission", async () => {
		const { target, store } = mockTarget();
		let listed = 0;
		let removed = 0;
		const watched: BackupTarget = {
			...target,
			list: async (p) => {
				listed++;
				return target.list(p);
			},
			remove: async (k) => {
				removed++;
				return target.remove(k);
			},
		};
		for (let i = 0; i < 3; i++) {
			await run(watched, new Uint8Array([i]), {
				keep: 0,
				now: new Date(Date.UTC(2026, 0, i + 1)),
			});
		}
		expect(listed).toBe(0);
		expect(removed).toBe(0);
		expect(store.size).toBe(3);
	});

	// The other half: a keep-N target whose credential refuses to delete still backs up. This is
	// what stops a scoped key looking like a broken target, and it is load-bearing for anyone who
	// tightens permissions without changing the setting.
	it("still succeeds when the provider refuses to delete", async () => {
		const { target, store } = mockTarget();
		const readOnly: BackupTarget = {
			...target,
			remove: async () => {
				throw new Error("403 AccessDenied");
			},
		};
		for (let i = 0; i < 3; i++) {
			await run(readOnly, new Uint8Array([i]), {
				keep: 1,
				now: new Date(Date.UTC(2026, 0, i + 1)),
			});
		}
		// Every upload landed and none of them threw, even though every prune was denied.
		expect(store.size).toBe(3);
	});

	it("still succeeds when the provider refuses to list", async () => {
		const { target, store } = mockTarget();
		const noList: BackupTarget = {
			...target,
			list: async () => {
				throw new Error("403 AccessDenied");
			},
		};
		const result = await run(noList, new Uint8Array([1]), { keep: 1 });
		expect(result.prunedKeys).toEqual([]);
		expect(store.size).toBe(1);
	});
});

// A folder can have other writers: another app, a share that lets others add files, a key that can
// write but not delete. Whatever they add, a prune deletes only real snapshots it has a reason to.
describe("names in the folder that a run did not write", () => {
	const snapshot = (day: number) => ({
		key: `bramble/bramble-202601${String(day).padStart(2, "0")}T000000Z-aaaaaaaa.bramble`,
		size: 1,
	});

	it("are never counted or deleted unless a run could have written them there", () => {
		const lookalikes = [
			"bramble/sub/bramble-20260105T000000Z-aaaaaaaa.bramble",
			"bramble/../other/bramble-20260105T000000Z-aaaaaaaa.bramble",
			"bramble%2F..%2Fother/bramble-20260105T000000Z-aaaaaaaa.bramble",
			"other/bramble-20260105T000000Z-aaaaaaaa.bramble",
			"bramble/bramble-20260105T000000Z-AAAAAAAA.bramble",
			"bramble/bramble-20260105T000000Z-aaaaaaaa.bramble.exe",
			"bramble/bramble-20260105T000000Z-aaaaaaaa.bramble?x",
			"bramble/xbramble-20260105T000000Z-aaaaaaaa.bramble",
			"bramble/bramble-2026-01-05T000000Z-aaaaaaaa.bramble",
			"bramble/bramble-20260105T000000Z-aaaaaaaaa.bramble",
		].map((key) => ({ key, size: 1 }));
		const objs = [snapshot(1), snapshot(2), snapshot(3), ...lookalikes];
		// Even recorded, a name this vault's runs can't produce here is left alone.
		const record = wrote(objs);
		expect(selectForPruning(objs, 2, { ...at(), record }).prune).toEqual([snapshot(1).key]);
		expect(selectForPruning(objs, 1, { prefix: "other", now: new Date(), record }).prune).toEqual(
			[],
		);
	});

	it("ignores names dated after the run, so they cannot push real snapshots out", () => {
		const future = Array.from({ length: 30 }, (_, i) => ({
			key: `bramble/bramble-2099${String(i + 1).padStart(4, "0")}T000000Z-ffffffff.bramble`,
			size: 1,
		}));
		const objs = [snapshot(1), snapshot(2), snapshot(3), ...future];
		const now = new Date("2026-01-04T00:00:00Z");
		const record = wrote([snapshot(1), snapshot(2), snapshot(3)]);
		expect(selectForPruning(objs, 2, { prefix: "bramble", now, record }).prune).toEqual([
			snapshot(1).key,
		]);
		expect(selectForPruning(objs, 30, { prefix: "bramble", now, record }).prune).toEqual([]);
		// Nor are they taken for snapshots that were already there.
		const first = selectForPruning(objs, 2, { prefix: "bramble", now });
		expect(first.record.olderSnapshots).toEqual([
			snapshot(1).key,
			snapshot(2).key,
			snapshot(3).key,
		]);
	});

	it("always keeps the snapshot the run just uploaded", () => {
		// Same second as the upload, but sorting above it.
		const crowd = ["fffffff0", "fffffff1", "fffffff2"].map((hash) => ({
			key: `bramble/bramble-20260104T000000Z-${hash}.bramble`,
			size: 1,
		}));
		const uploaded = "bramble/bramble-20260104T000000Z-00000000.bramble";
		const objs = [snapshot(1), { key: uploaded, size: 1 }, ...crowd];
		const now = new Date("2026-01-04T00:00:00Z");
		const scope = { prefix: "bramble", now, uploaded, record: wrote(objs) };
		expect(selectForPruning(objs, 2, scope).prune).not.toContain(uploaded);
		expect(selectForPruning(objs, 2, scope).prune).toHaveLength(objs.length - 2);
		expect(selectForPruning(objs, 1, scope).prune).toHaveLength(objs.length - 1);
	});

	it("leave a vault's real snapshots in place through daily backups", async () => {
		const { target, store } = mockTarget();
		const planted = Array.from({ length: 30 }, (_, i) =>
			backupKey("bramble", `2099${String(i + 1).padStart(4, "0")}T000000Z`, "f".repeat(64)),
		);
		for (const key of planted) store.set(key, new Uint8Array([0]));
		const days = [1, 2, 3, 4, 5];
		const results = [];
		for (const day of days) {
			results.push(
				await run(target, new TextEncoder().encode(`vault-${day}`), {
					keep: 3,
					now: new Date(Date.UTC(2026, 0, day)),
				}),
			);
		}
		const kept = results.slice(-3).map((r) => r.key);
		expect([...store.keys()].sort()).toEqual([...kept, ...planted].sort());
	});
});

// Retention counts only what this device recorded uploading. Another writer to the folder can
// copy a snapshot's name exactly, stamps and vault tag included, so a name proves nothing.
describe("snapshots this device did not record", () => {
	const day = (n: number) => new Date(Date.UTC(2026, 0, n));
	const daily = async (target: BackupTarget, from: number, to: number, keep: number) => {
		const results = [];
		for (let n = from; n <= to; n++) {
			results.push(
				await run(target, new TextEncoder().encode(`vault-${n}`), { keep, now: day(n) }),
			);
		}
		return results;
	};

	it("are neither counted nor deleted, however they are named and stamped", async () => {
		const { target, store, removed } = mockTarget();
		const real = (await daily(target, 1, 10, 10)).map((r) => r.key);
		// Planted just before the next run, in this vault's own pattern, ten of them.
		const planted = Array.from({ length: 10 }, (_, i) =>
			backupKey("bramble", `20260110T${String(12 + i).padStart(2, "0")}0000Z`, "e".repeat(64)),
		);
		for (const key of planted) store.set(key, new Uint8Array([0]));

		const next = await run(target, new TextEncoder().encode("vault-11"), {
			keep: 10,
			now: day(11),
		});

		// Only the oldest real snapshot went, as it would have with nothing planted.
		expect(removed).toEqual([real[0]]);
		expect([...store.keys()].sort()).toEqual([...real.slice(1), next.key, ...planted].sort());
	});

	it("that were there before it kept a record are kept until it holds keep of its own", async () => {
		const { target, store, removed } = mockTarget();
		// From before the record, or another writer: indistinguishable, and all kept for now.
		const already = [1, 2, 3].map((n) =>
			backupKey("bramble", `2026010${n}T000000Z`, `${n}`.repeat(64)),
		);
		for (const key of already) store.set(key, new Uint8Array([0]));

		const [fifth, sixth] = await daily(target, 5, 6, 3);
		if (!fifth || !sixth) throw new Error("two runs expected");
		expect(removed).toEqual([]);
		expect(sixth.record.olderSnapshots).toEqual(already);

		// The third of its own: it now holds keep, all newer, so the older ones go together.
		const third = await run(target, new TextEncoder().encode("vault-7"), { keep: 3, now: day(7) });
		expect(removed.sort()).toEqual([...already].sort());
		expect(third.record).toEqual({
			snapshots: [third.key, sixth.key, fifth.key],
			olderSnapshots: [],
		});
		expect(store.size).toBe(3);
	});

	it("are never taken as older when they appear after the first listing", async () => {
		const { target, store, removed } = mockTarget();
		await daily(target, 1, 3, 3);
		const planted = backupKey("bramble", "20260103T120000Z", "e".repeat(64));
		store.set(planted, new Uint8Array([0]));
		await daily(target, 4, 8, 3);
		expect(store.has(planted)).toBe(true);
		expect(removed).not.toContain(planted);
	});

	it("include an upload made while the folder could not be listed, which a later run prunes", async () => {
		const { target, store } = mockTarget();
		const list = target.list;
		target.list = async () => {
			throw new Error("listing denied");
		};
		const lost = await run(target, new TextEncoder().encode("vault-1"), { keep: 1, now: day(1) });
		expect(lost.record).toEqual({ snapshots: [lost.key], olderSnapshots: undefined });
		target.list = list;
		const next = await run(target, new TextEncoder().encode("vault-2"), { keep: 1, now: day(2) });
		expect([...store.keys()]).toEqual([next.key]);
	});

	it("start afresh when the target is pointed at another folder", async () => {
		const { target, store, removed } = mockTarget();
		await daily(target, 1, 2, 2);
		// Snapshots already in the new folder are older ones there, not deleted at once.
		const there = backupKey("moved", "20260101T000000Z", "a".repeat(64));
		store.set(there, new Uint8Array([0]));
		const moved = await run(target, new TextEncoder().encode("vault-3"), {
			keep: 2,
			now: day(3),
			prefix: "moved",
		});
		expect(moved.record.olderSnapshots).toEqual([there]);
		expect(removed).toEqual([]);
	});

	it("are deleted by a later run when a delete fails", async () => {
		const { target, store } = mockTarget();
		const remove = target.remove;
		let refuse = true;
		target.remove = async (key) => {
			if (refuse) throw new Error("503");
			await remove(key);
		};
		await daily(target, 1, 3, 2);
		expect(store.size).toBe(3);
		refuse = false;
		const last = await daily(target, 4, 4, 2);
		expect(store.size).toBe(2);
		expect(last[0]?.record.snapshots).toHaveLength(2);
	});

	it("that were there before are deleted by a later run when their delete fails", async () => {
		const { target, store } = mockTarget();
		const already = backupKey("bramble", "20260101T000000Z", "1".repeat(64));
		store.set(already, new Uint8Array([0]));
		const remove = target.remove;
		target.remove = async (key) => {
			if (key === already) throw new Error("503");
			await remove(key);
		};
		await daily(target, 2, 3, 1);
		expect(store.has(already)).toBe(true);
		target.remove = remove;
		await daily(target, 4, 4, 1);
		expect(store.has(already)).toBe(false);
	});

	it("are recorded at most a bounded number at a time, oldest first", async () => {
		const { target, store } = mockTarget();
		const stamp = (i: number) =>
			`2025${new Date(Date.UTC(2025, 0, 1, 0, 0, i)).toISOString().slice(5, 19).replace(/[:-]/g, "")}Z`;
		const planted = Array.from({ length: MAX_RECORDED + 50 }, (_, i) =>
			backupKey("bramble", stamp(i), "e".repeat(64)),
		);
		for (const key of [...planted].reverse()) store.set(key, new Uint8Array([0]));
		const [first] = await daily(target, 1, 1, 3);
		expect(first?.record.olderSnapshots).toEqual(planted.slice(0, MAX_RECORDED));
	});

	it("leave the record as it was at keep 0, where nothing is listed", async () => {
		const { target } = mockTarget();
		const record = { snapshots: ["bramble/x"], olderSnapshots: [] };
		const r = await run(target, new Uint8Array([1]), { keep: 0, record });
		expect(r.record).toEqual(record);
	});
});

// An upload is written aside and moved into place (see webdav.ts), so an app killed between the
// two leaves a temporary file behind. These pin that it is swept, and that nothing else is.
describe("abandoned upload temporaries", () => {
	const VAULT = "7c8cf540-0000-4000-8000-000000000000";
	const NOW = new Date("2026-09-26T12:00:00Z");
	const ago = (ms: number) => new Date(NOW.getTime() - ms).toUTCString();
	const snap = backupKey("b", "20260926T100000Z", "a".repeat(64), VAULT);

	it("names the temporary beside the snapshot, hidden, and invisible to pruning", () => {
		expect(uploadTempKey(snap)).toBe(`b/.${snap.slice(2)}.partial`);
		expect(uploadTempKey("x.bramble")).toBe(".x.bramble.partial");
		const objs: BackupObject[] = [{ key: uploadTempKey(snap), size: 1 }];
		const scope = { prefix: "b", now: NOW, vaultId: VAULT, record: wrote(objs) };
		expect(selectForPruning(objs, 1, scope).prune).toEqual([]);
		expect(
			selectForPruning(objs, 1, { ...scope, record: undefined }).record.olderSnapshots,
		).toEqual([]);
	});

	it("sweeps only this vault's temporaries that are old enough to be abandoned", () => {
		const other = backupKey("b", "20260926T100000Z", "b".repeat(64), "deadbeef-0000");
		const objs: BackupObject[] = [
			{ key: uploadTempKey(snap), size: 1, lastModified: ago(STALE_UPLOAD_MS + 1000) },
			// Recent: another device's upload may still be in flight to this folder.
			{
				key: uploadTempKey(backupKey("b", "20260926T110000Z", "c".repeat(64), VAULT)),
				size: 1,
				lastModified: ago(60_000),
			},
			// Undated: its age cannot be known, so it is not judged.
			{ key: uploadTempKey(backupKey("b", "20260926T090000Z", "d".repeat(64), VAULT)), size: 1 },
			// Another vault's, however old.
			{ key: uploadTempKey(other), size: 1, lastModified: ago(STALE_UPLOAD_MS * 10) },
			// A real snapshot, however old, is never a temporary.
			{ key: snap, size: 1, lastModified: ago(STALE_UPLOAD_MS * 10) },
			// Names shaped like this vault's temporaries, but not in its folder.
			...["b/sub/", "b/../", "c/"].map((dir) => ({
				key: `${dir}${uploadTempKey(snap).slice(2)}`,
				size: 1,
				lastModified: ago(STALE_UPLOAD_MS * 10),
			})),
		];
		expect(selectStaleUploads(objs, { prefix: "b", now: NOW, vaultId: VAULT })).toEqual([
			uploadTempKey(snap),
		]);
	});

	it("deletes them during a backup's prune", async () => {
		const removed: string[] = [];
		const stale = uploadTempKey(snap);
		const target: BackupTarget = {
			async put() {},
			async get() {
				return new Uint8Array();
			},
			async list() {
				return [{ key: stale, size: 1, lastModified: ago(STALE_UPLOAD_MS + 1000) }];
			},
			async remove(key) {
				removed.push(key);
			},
		};
		await run(target, new Uint8Array([1]), {
			prefix: "b",
			keep: 5,
			now: NOW,
			vaultId: VAULT,
		});
		expect(removed).toEqual([stale]);
	});
});

describe("sweeping uploads that never finished", () => {
	it("asks the target to sweep with this vault's own keys, and survives a failing sweep", async () => {
		const target = mockTarget().target;
		const own: ((key: string) => boolean)[] = [];
		const sweeping: BackupTarget = {
			...target,
			async sweepIncomplete(_prefix, _now, isOwn) {
				own.push(isOwn);
				throw new Error("ListMultipartUploads denied");
			},
		};
		const vaultId = "aaaaaaaa-1111-4222-8333-444444444444";
		await expect(run(sweeping, new Uint8Array([1]), { keep: 3, vaultId })).resolves.toBeDefined();
		expect(own).toHaveLength(1);
		expect(own[0]?.("bramble/bramble-20260101T000000Z-12345678-vaaaaaaaa.bramble")).toBe(true);
		expect(own[0]?.("bramble/bramble-20260101T000000Z-12345678-vbbbbbbbb.bramble")).toBe(false);
		expect(own[0]?.("bramble/../x/bramble-20260101T000000Z-12345678-vaaaaaaaa.bramble")).toBe(
			false,
		);
		expect(own[0]?.("x/bramble-20260101T000000Z-12345678-vaaaaaaaa.bramble")).toBe(false);
	});
});

describe("backups made before they needed a second factor", () => {
	const VAULT = "9f2c1a44-0000-4000-8000-000000000000";
	const backUp = (target: BackupTarget, n: number, twoFactor: boolean, keep = 10) =>
		run(target, new TextEncoder().encode(`vault-${n}`), {
			keep,
			twoFactor,
			vaultId: VAULT,
			now: new Date(Date.UTC(2026, 0, n)),
		});

	it("are on record from the first one that does, until they're pruned", async () => {
		const { target } = mockTarget();
		const first = await backUp(target, 1, false);
		const second = await backUp(target, 2, false);
		expect(second.record.passwordOnly).toBeUndefined();
		const third = await backUp(target, 3, true);
		expect(third.record.passwordOnly).toEqual([second.key, first.key]);
		expect(passwordOnlyToOffer(third.record)).toEqual([second.key, first.key]);
		const fourth = await backUp(target, 4, true, 3);
		expect(fourth.record.passwordOnly).toEqual([second.key]);
	});

	it("aren't on offer once new ones open with the password alone again", async () => {
		const { target } = mockTarget();
		await backUp(target, 1, false);
		await backUp(target, 2, true);
		const off = await backUp(target, 3, false);
		expect(off.record.passwordOnly).toContain(off.key);
		expect(passwordOnlyToOffer(off.record)).toEqual([]);
		const on = await backUp(target, 4, true);
		expect(passwordOnlyToOffer(on.record)).toHaveLength(2);
	});

	it("leave out what was in the folder already: nothing says what those need", async () => {
		const { target, store } = mockTarget();
		store.set(backupKey("bramble", "20250101T000000Z", "a".repeat(64), VAULT), new Uint8Array([0]));
		const { record } = await backUp(target, 1, true);
		expect(record.olderSnapshots).toHaveLength(1);
		expect(passwordOnlyToOffer(record)).toEqual([]);
	});

	it("are deleted by name, and only names this vault's own runs give theirs", async () => {
		const { target, removed } = mockTarget();
		const own = backupKey("bramble", "20260101T000000Z", "a".repeat(64), VAULT);
		const kept = backupKey("bramble", "20260102T000000Z", "b".repeat(64), VAULT);
		const others = [
			backupKey("bramble", "20260101T000000Z", "a".repeat(64), "11111111-0000-4000"),
			backupKey("elsewhere", "20260101T000000Z", "a".repeat(64), VAULT),
			"bramble/photo.jpg",
		];
		const { remove } = target;
		target.remove = async (key) => {
			if (key === kept) throw new Error("403");
			return remove(key);
		};
		const gone = await removeSnapshots(target, [own, kept, ...others], {
			prefix: "bramble",
			vaultId: VAULT,
		});
		expect(gone).toEqual([own]);
		expect(removed).toEqual([own]);
	});
});
