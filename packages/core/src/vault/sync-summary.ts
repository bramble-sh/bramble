// What a vault's row says about its sync while the vault is locked: read from its device-local
// sync metadata (the roster and the last-synced stamp), which the locked screens can reach.

import { activeDevices, RosterPayloadSchema } from "../sync/roster";
import { readSyncStopped } from "../sync/sync-keys";

export type VaultSyncSummary =
	| { kind: "local" }
	/** `devices` counts this one; absent when the stored list can't be read. */
	| { kind: "synced"; devices?: number; at?: number }
	/** Sync didn't start on this device: what `stopped` (`sync.stopped`) holds. */
	| { kind: "stopped" };

export function vaultSyncSummary(
	group: unknown,
	lastSyncedAt: unknown,
	stopped?: unknown,
): VaultSyncSummary {
	if (group == null || typeof group !== "object") return { kind: "local" };
	const at =
		typeof lastSyncedAt === "number" && Number.isFinite(lastSyncedAt) ? lastSyncedAt : undefined;
	const roster = RosterPayloadSchema.safeParse((group as { roster?: unknown }).roster);
	const devices = roster.success ? activeDevices(roster.data).length : undefined;
	// A group with no one else in it yet syncs with nothing.
	if (devices !== undefined && devices <= 1) return { kind: "local" };
	if (readSyncStopped(stopped)) return { kind: "stopped" };
	return {
		kind: "synced",
		...(devices !== undefined ? { devices } : {}),
		...(at !== undefined ? { at } : {}),
	};
}
