// What a vault's row says about its sync while the vault is locked: read from its device-local
// sync metadata (the roster, the last-synced stamp and the mailbox's last round), which the locked
// screens can reach.

import { MailboxStatusRecordSchema } from "../sync/mailbox/config";
import { activeDevices, RosterPayloadSchema } from "../sync/roster";
import { readSyncStopped } from "../sync/sync-keys";

export type VaultSyncSummary =
	| { kind: "local" }
	/** `devices` counts this one; absent when the stored list can't be read. `directStopped`: only
	 * the mailbox keeps it in sync, as direct sync didn't start. */
	| { kind: "synced"; devices?: number; at?: number; directStopped?: true }
	/** Direct sync didn't start on this device (what `sync.stopped` holds), nor does the mailbox
	 * stand in for it. */
	| { kind: "stopped" };

export function vaultSyncSummary(
	group: unknown,
	lastSyncedAt: unknown,
	stopped?: unknown,
	mailbox?: unknown,
): VaultSyncSummary {
	if (group == null || typeof group !== "object") return { kind: "local" };
	const at =
		typeof lastSyncedAt === "number" && Number.isFinite(lastSyncedAt) ? lastSyncedAt : undefined;
	const roster = RosterPayloadSchema.safeParse((group as { roster?: unknown }).roster);
	const devices = roster.success ? activeDevices(roster.data).length : undefined;
	// A group with no one else in it yet syncs with nothing.
	if (devices !== undefined && devices <= 1) return { kind: "local" };
	const directStopped = readSyncStopped(stopped) !== null;
	if (directStopped && !upToDateByMailbox(mailbox, at)) return { kind: "stopped" };
	return {
		kind: "synced",
		...(devices !== undefined ? { devices } : {}),
		...(at !== undefined ? { at } : {}),
		...(directStopped ? { directStopped } : {}),
	};
}

/** The mailbox's last round worked and moved "last synced" with it. */
function upToDateByMailbox(record: unknown, at: number | undefined): boolean {
	const round = MailboxStatusRecordSchema.safeParse(record);
	return round.success && round.data.status === "synced" && at !== undefined && at >= round.data.at;
}
