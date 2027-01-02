import type { BackupBody } from "./archive";
import type { BackupObject, BackupTarget } from "./types";

export interface BackupResult {
	key: string;
	hash: string;
	uploaded: number; // bytes
	prunedKeys: string[];
	/** What the target should remember for the next run's prune (see SnapshotRecord). */
	record: SnapshotRecord;
}

/**
 * What a target remembers of the snapshots in its folder, kept on the target's config. A prune
 * deletes only from this: a folder can be shared with other writers, and a name that looks like
 * one of this vault's snapshots is no proof that this device wrote it.
 */
export interface SnapshotRecord {
	/** Snapshots this device uploaded to the folder and has not deleted. */
	snapshots?: string[];
	/** Snapshots already in the folder when this device began `snapshots`. Deleted once it holds
	 * `keep` of its own, all of them newer. Absent until a run has listed the folder. */
	olderSnapshots?: string[];
	/** Which of those open with the master password alone, once a run has uploaded one that needs a
	 * second factor: what to offer to delete. Before that, all of them do. */
	passwordOnly?: string[];
}

/** Bounds `snapshots` while a folder can't be listed, so nothing is pruned from it, and
 * `olderSnapshots`, which a folder of planted names could otherwise make as long as it likes. */
export const MAX_RECORDED = 1000;

// Compact, lexically-sortable UTC stamp: 20260710T224759Z. Only URL/path-safe
// characters, so object keys need no escaping when signed or PUT.
function compactStamp(d: Date): string {
	return d.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

/**
 * The vault marker in an object key: `-v<first 8 of the vault id>`, appended after the content
 * hash so the stamp stays the first variable component and lexical order stays chronological.
 *
 * Retention is keep-last-N over a prefix listing, and two vaults are allowed to point at the same
 * folder now that each configures its own target (the folder field defaults blank, so they often
 * do). Without a marker each vault's prune would count the other's snapshots towards N and delete
 * them: a rarely-edited vault loses its only copy to a daily one. The marker is what makes a
 * listing separable, so a prune can only ever delete its own vault's files.
 */
function vaultTag(vaultId: string): string {
	return vaultId.replace(/-/g, "").slice(0, 8);
}

/** Object key: `<prefix>/bramble-<stamp>-<shorthash>[-v<tag>].bramble` (sorts chronologically). */
export function backupKey(prefix: string, stamp: string, hash: string, vaultId?: string): string {
	const tag = vaultId ? `-v${vaultTag(vaultId)}` : "";
	return `${prefix}/bramble-${stamp}-${hash.slice(0, 8)}${tag}.bramble`;
}

/**
 * Where a snapshot is written before it is moved into place: the same folder, a leading dot, and
 * `.partial`. Both keep it out of `selectForPruning` (it is not a snapshot's name) and out of sight
 * in most file browsers, so a snapshot name only ever appears on a complete file.
 */
export function uploadTempKey(key: string): string {
	const slash = key.lastIndexOf("/");
	return `${key.slice(0, slash + 1)}.${key.slice(slash + 1)}.partial`;
}

/** Where and when a run wrote, and for which vault: what a prune needs besides the listing. */
export interface PruneScope {
	prefix: string;
	now: Date;
	vaultId?: string;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Exactly the names `backupKey` gives this vault's snapshots in this folder (or, with `temp`,
 * their upload temporaries), capturing the stamp. Anything else in a listing was put there by
 * something other than a Bramble run, so it is never counted, deleted or swept: a folder can be
 * shared with other writers, and a name that only looks like a snapshot (a different folder, a
 * `..`, another vault's tag) must not steer what a prune deletes.
 *
 * Untagged names count as this vault's ONLY when no vault is given, which is the case for a folder
 * that belongs to a single vault by construction: the legacy device-global layout, where each
 * vault already had its own `<prefix>` or `<prefix>-<id>` folder. Anything tagged for another
 * vault never matches.
 */
function ownName({ prefix, vaultId }: Omit<PruneScope, "now">, temp = false): RegExp {
	const tag = vaultId ? `-v${escapeRegExp(vaultTag(vaultId))}` : "";
	const name = `bramble-(\\d{8}T\\d{6}Z)-[0-9a-f]{8}${tag}\\.bramble`;
	return new RegExp(`^${escapeRegExp(prefix)}/${temp ? `\\.${name}\\.partial` : name}$`);
}

/** How old an upload's temporary file must be before a later run treats it as abandoned. Long
 * enough that another device's upload still in flight to the same folder is never swept from
 * under it. */
export const STALE_UPLOAD_MS = 60 * 60 * 1000;

/**
 * Temporary files left by uploads that never finished (the app was killed between the write and
 * the move), for the next run to delete. Scoped to this vault the same way `selectForPruning` is,
 * and only when the server says how old the file is: an undated one might be in flight.
 */
export function selectStaleUploads(objects: BackupObject[], scope: PruneScope): string[] {
	const temp = ownName(scope, true);
	return objects
		.filter((o) => {
			if (!temp.test(o.key)) return false;
			const modified = Date.parse(o.lastModified ?? "");
			return Number.isFinite(modified) && scope.now.getTime() - modified > STALE_UPLOAD_MS;
		})
		.map((o) => o.key);
}

/**
 * Keep-last-N retention: the keys to delete, and what to remember for next time.
 *
 * Only snapshots this device recorded uploading are counted towards N or deleted. Whatever else
 * carries this vault's snapshot name (see `ownName`) was put there by something else: another of
 * the user's devices, or another writer to a shared folder, who could otherwise fill the folder
 * with names that push every real snapshot past the cut.
 *
 * The snapshots already in the folder the first time a device lists it (from before it kept a
 * record, or from a folder it was pointed at) are remembered as `olderSnapshots` and deleted
 * together once the device holds N of its own, which are all newer. Until then they are kept, so
 * a folder can briefly hold up to 2N. A name stamped later than the run is never one of them:
 * nothing Bramble wrote can be newer than now, give or take another device's clock. And the
 * snapshot the run just uploaded is always one of the N kept.
 */
export function selectForPruning(
	objects: BackupObject[],
	keep: number,
	scope: PruneScope & { uploaded?: string; record?: SnapshotRecord },
): { prune: string[]; record: SnapshotRecord } {
	const { uploaded, record = {} } = scope;
	// `keep <= 0` is "keep everything", and the guard is the whole safety of that reading: without
	// it `slice(0)` returns every snapshot and the caller deletes the lot. Nothing could reach 0
	// through the UI before, which is exactly why it was safe to be wrong about.
	if (keep <= 0) {
		return {
			prune: [],
			record: { snapshots: record.snapshots, olderSnapshots: record.olderSnapshots },
		};
	}
	const name = ownName(scope);
	const latest = compactStamp(scope.now);
	const listed = new Set(objects.map((o) => o.key).filter((key) => name.test(key)));
	const mine = (record.snapshots ?? []).filter((key) => key !== uploaded && listed.has(key));
	// A record for another folder or vault (the target was edited) starts this one afresh.
	const firstListing =
		record.olderSnapshots === undefined ||
		![...(record.snapshots ?? []), ...record.olderSnapshots].some((key) => name.test(key));
	const older = firstListing
		? [...listed]
				.filter((key) => {
					const stamp = name.exec(key)?.[1];
					return key !== uploaded && !mine.includes(key) && stamp !== undefined && stamp <= latest;
				})
				.sort()
				.slice(0, MAX_RECORDED)
		: (record.olderSnapshots ?? []).filter((key) => listed.has(key));
	const newestFirst = mine.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
	const room = uploaded ? keep - 1 : keep;
	const kept = [...(uploaded ? [uploaded] : []), ...newestFirst.slice(0, room)];
	const prune = newestFirst.slice(room);
	if (kept.length < keep) return { prune, record: { snapshots: kept, olderSnapshots: older } };
	return { prune: [...prune, ...older], record: { snapshots: kept, olderSnapshots: [] } };
}

/**
 * Upload a backup as a new dated snapshot, then prune to keep-last-N. The caller decides
 * whether a backup is due or changed; this just runs one. `fingerprint` is the plan's (see
 * planBackup), which names the snapshot: hashing the body here would mean reading all of it.
 */
export async function runBackup(
	target: BackupTarget,
	body: BackupBody,
	opts: {
		fingerprint: string;
		prefix?: string;
		keep?: number;
		now?: Date;
		vaultId?: string;
		/** What the target remembered from its last run. */
		record?: SnapshotRecord;
		/** The plan's: this one needs a second factor. */
		twoFactor?: boolean;
	},
): Promise<BackupResult> {
	const prefix = opts.prefix ?? "bramble";
	const keep = opts.keep ?? 30;
	const hash = opts.fingerprint;
	const now = opts.now ?? new Date();
	const key = backupKey(prefix, compactStamp(now), hash, opts.vaultId);
	const scope: PruneScope = { prefix, now, vaultId: opts.vaultId };
	await target.put(key, body, "application/octet-stream");

	// Pruning is housekeeping, and the snapshot is already safely uploaded by this point. A
	// listing that fails (or deletes that do) must not fail the backup: doing so leaves the
	// target's lastVaultHash unadvanced, so the next run re-uploads the same bytes, and a target
	// whose prune is permanently broken would re-upload a full snapshot every five minutes.
	//
	// That tolerance is what makes an append-only credential work at all, and `keep <= 0` makes it
	// deliberate: nothing is listed and nothing is deleted, so a key with neither permission
	// produces no failed requests rather than swallowed ones. See docs/cloud-storage-backups.md.
	let prunedKeys: string[] = [];
	const before: SnapshotRecord = {
		snapshots: opts.record?.snapshots,
		olderSnapshots: opts.record?.olderSnapshots,
	};
	if (keep <= 0) return { key, hash, uploaded: body.size, prunedKeys, record: before };
	// Until a listing says otherwise, the folder holds everything it did plus this upload.
	let record: SnapshotRecord = {
		snapshots: [key, ...(before.snapshots ?? [])].slice(0, MAX_RECORDED),
		olderSnapshots: before.olderSnapshots,
	};
	try {
		const listing = await target.list(`${prefix}/`);
		const pruned = selectForPruning(listing, keep, { ...scope, uploaded: key, record: before });
		const failed: string[] = [];
		for (const k of pruned.prune) {
			try {
				await target.remove(k);
				prunedKeys.push(k);
			} catch {
				failed.push(k);
			}
		}
		// A failed delete is not fatal. It stays on the record, so the next run retries it (delete
		// is idempotent).
		const own = new Set(before.snapshots);
		record = {
			snapshots: [...(pruned.record.snapshots ?? []), ...failed.filter((k) => own.has(k))].slice(
				0,
				MAX_RECORDED,
			),
			olderSnapshots: [
				...(pruned.record.olderSnapshots ?? []),
				...failed.filter((k) => !own.has(k)),
			],
		};
		// Abandoned upload temporaries ride along with the prune: same listing, same tolerance. One
		// that fails needs no record, as every listing finds it again.
		for (const k of selectStaleUploads(listing, scope)) {
			try {
				await target.remove(k);
			} catch {}
		}
	} catch {
		prunedKeys = [];
	}
	// Uploads in parts that never completed hold storage the user pays for but cannot see. Same
	// tolerance as the prune: housekeeping never fails a backup that already landed.
	try {
		const own = ownName(scope);
		await target.sweepIncomplete?.(`${prefix}/`, now, (k) => own.test(k));
	} catch {}
	const passwordOnly = stillPasswordOnly(opts.record, record, key, opts.twoFactor === true);
	return {
		key,
		hash,
		uploaded: body.size,
		prunedKeys,
		record: passwordOnly ? { ...record, passwordOnly } : record,
	};
}

/**
 * Delete snapshots the user chose to, and return the ones that are gone. Only names this vault's
 * runs give theirs, as a prune does: the record they come from is a plain file on this device.
 */
export async function removeSnapshots(
	target: Pick<BackupTarget, "remove">,
	keys: string[],
	scope: Omit<PruneScope, "now">,
): Promise<string[]> {
	const name = ownName(scope);
	const gone: string[] = [];
	for (const key of keys) {
		if (!name.test(key)) continue;
		try {
			await target.remove(key);
			gone.push(key);
		} catch {}
	}
	return gone;
}

/** The older ones that open with the master password alone, where the newest one doesn't. */
export const passwordOnlyToOffer = (record: SnapshotRecord): string[] =>
	record.passwordOnly?.includes(record.snapshots?.[0] ?? "") ? [] : (record.passwordOnly ?? []);

/** `passwordOnly` after uploading `key`. Only of what was on record before this run: what a first
 * listing finds may be another device's, and nothing says what those need. */
function stillPasswordOnly(
	was: SnapshotRecord = {},
	now: SnapshotRecord,
	key: string,
	twoFactor: boolean,
): string[] | undefined {
	if (!twoFactor && !was.passwordOnly) return undefined;
	const there = new Set([...(now.snapshots ?? []), ...(now.olderSnapshots ?? [])]);
	const before = was.passwordOnly ?? [...(was.snapshots ?? []), ...(was.olderSnapshots ?? [])];
	return [...before, ...(twoFactor ? [] : [key])].filter((k) => there.has(k));
}
