// What a mailbox's rows and bodies count against its quota (docs/mailbox-service.md, "Entitlement").

import { type SQL, sql } from "drizzle-orm";
import type { AppDeps, Db } from "./app.ts";
import { HttpError } from "./auth.ts";
import { mailboxes } from "./schema.ts";

/** What each stored message, blob and want costs beyond its body: rows aren't free. Triggers count
 * these two into `mailboxes.held_bytes`, so changing one takes a migration. */
export const ROW_BYTES = 4096;
/** What each member a message or blob still waits for costs. */
export const DELIVERY_BYTES = 512;

/** The bytes the mailboxes `which` picks hold: bodies, rows and deliveries. */
export async function heldBytes(db: Db, which: SQL | undefined): Promise<number> {
	const row = await db
		.select({ total: sql<number>`coalesce(sum(${mailboxes.heldBytes}), 0)` })
		.from(mailboxes)
		.where(which)
		.get();
	return Number(row?.total ?? 0);
}

/** Bytes on their way into each mailbox: allowed against its quota, not stored yet. */
export interface Arriving {
	/** Count them until the returned function is called. */
	add(mailboxId: string, bytes: number): () => void;
	of(mailboxIds: string[]): number;
}

/** Kept in memory: one Node process takes every upload, and a restart ends them all. */
export function arrivingBytes(): Arriving {
	const counts = new Map<string, number>();
	return {
		add(mailboxId, bytes) {
			counts.set(mailboxId, (counts.get(mailboxId) ?? 0) + bytes);
			return () => {
				const left = (counts.get(mailboxId) ?? 0) - bytes;
				if (left > 0) counts.set(mailboxId, left);
				else counts.delete(mailboxId);
			};
		},
		of: (mailboxIds) => mailboxIds.reduce((sum, id) => sum + (counts.get(id) ?? 0), 0),
	};
}

/**
 * Run `write`, which adds `adding` bytes, if they fit; 507 otherwise. They count from before the
 * check until it settles, so writes in flight together can't pass the quota between them, and a body
 * held open is never free. Adding nothing always fits, so a full mailbox can still be tidied.
 */
export async function withinQuota<T>(
	deps: AppDeps,
	mailboxId: string,
	adding: number,
	write: () => Promise<T>,
): Promise<T> {
	if (adding <= 0) return write();
	const settled = deps.arriving.add(mailboxId, adding);
	try {
		const sharing = (await deps.entitlement.sharing?.(mailboxId)) ?? [mailboxId];
		// Before the stored bytes: an upload landing in between counts twice for a moment, never not
		// at all.
		const arriving = deps.arriving.of(sharing);
		const { usedBytes, quotaBytes } = await deps.entitlement.usage(mailboxId);
		if (quotaBytes !== null && usedBytes + arriving > quotaBytes) {
			throw new HttpError(507, "quota_exceeded");
		}
		return await write();
	} finally {
		settled();
	}
}
