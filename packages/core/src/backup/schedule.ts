import { TRANSFER_INTERRUPTED } from "../adapters/http";
import type { BackupFrequency } from "./config";

const DAY = 24 * 60 * 60 * 1000;

/** Milliseconds between backups for a frequency; Infinity for "off". */
export function intervalMs(frequency: BackupFrequency): number {
	switch (frequency) {
		case "daily":
			return DAY;
		case "weekly":
			return 7 * DAY;
		case "monthly":
			return 30 * DAY;
		default:
			return Number.POSITIVE_INFINITY;
	}
}

/** Doubling starts here. Long enough that a wrong password is not hammered, short enough that a
 * laptop that was simply offline catches up within one nap. */
const RETRY_BASE_MS = 15 * 60 * 1000;

/** The least time between a target's last backup and one made because of a save. A save inside it
 * waits for its end, so a run of edits is one upload rather than one each. */
export const SAVE_COOLDOWN_MS = 15 * 60 * 1000;

export interface Schedulable {
	frequency: BackupFrequency;
	onSave?: boolean;
	lastError?: string;
	lastBackupAt?: number;
	lastVaultHash?: string;
	failures?: number;
	failedAt?: number;
}

/** Whether a target is ever backed up without being asked to. */
export function isAutomatic(t: Pick<Schedulable, "frequency" | "onSave">): boolean {
	return t.frequency !== "off" || t.onSave === true;
}

/**
 * How long a target waits after `failures` consecutive failures before it is due again.
 *
 * A failure does not advance `lastBackupAt`, so without this a failing target is due at every
 * trigger forever: on the desktop's five-minute tick that is twelve authentication attempts an
 * hour, unattended, for as long as the credential stays wrong. Providers notice. Nextcloud's
 * brute-force protection throttles the account after enough failures from one address, so the
 * retry loop manufactures a lockout that outlives the correction.
 *
 * Doubling from fifteen minutes, capped at the target's own interval, so a backoff can never
 * stretch a daily backup into a weekly one however long it has been failing. The cap is what
 * bounds it: the doubling reaches the cap and stays there. (`2 ** n` overflowing to Infinity for
 * an absurd `failures` is harmless, since the cap is then what `Math.min` returns.) A target that
 * backs up on save is capped at a day: its frequency may be off, which has no interval.
 */
export function retryDelayMs(failures: number, frequency: BackupFrequency, onSave = false): number {
	if (failures <= 0) return 0;
	return Math.min(RETRY_BASE_MS * 2 ** (failures - 1), onSave ? DAY : intervalMs(frequency));
}

/** When a target's last save may go up, or undefined when no save is waiting. `savedAt` is the
 * vault's last save. A last backup dated in the future means the clock moved back, so it says
 * nothing about what came after it. */
function saveDueAt(t: Schedulable, savedAt: number | undefined, now: number): number | undefined {
	if (!t.onSave || savedAt === undefined) return undefined;
	if (t.lastBackupAt == null || t.lastBackupAt > now) return 0;
	return savedAt > t.lastBackupAt ? t.lastBackupAt + SAVE_COOLDOWN_MS : undefined;
}

/** The earliest any target may take the vault's last save, retry backoff included. Undefined when
 * no save is waiting; in the past when one could go up now. */
export function nextSaveBackup(
	targets: Schedulable[],
	savedAt: number | undefined,
	now: number,
): number | undefined {
	const times = targets.flatMap((t) => {
		const at = saveDueAt(t, savedAt, now);
		if (at === undefined) return [];
		if (t.failedAt == null || t.failedAt > now) return [at];
		return [Math.max(at, t.failedAt + retryDelayMs(t.failures ?? 1, t.frequency, t.onSave))];
	});
	return times.length > 0 ? Math.min(...times) : undefined;
}

/** True when the frequency has elapsed since the last backup (never backed up = due) or a save is
 * waiting past its cooldown, and the target is not waiting out a retry backoff. */
export function isDue(t: Schedulable, now: number, savedAt?: number): boolean {
	if (!isAutomatic(t)) return false;
	// Interrupted by the app being left, so it goes again at the next chance rather than waiting out
	// the interval: that is what the settings screen tells the user will happen.
	if (t.lastError === TRANSFER_INTERRUPTED) return true;
	if (t.failedAt != null) {
		const since = now - t.failedAt;
		// A negative `since` means the clock moved backwards; treating that as "no backoff" costs
		// one early attempt, where trusting it would park the target until the clock caught up.
		if (since >= 0 && since < retryDelayMs(t.failures ?? 1, t.frequency, t.onSave)) return false;
	}
	const saveAt = saveDueAt(t, savedAt, now);
	if (saveAt !== undefined && saveAt <= now) return true;
	if (t.frequency === "off") return false;
	return t.lastBackupAt == null || now - t.lastBackupAt >= intervalMs(t.frequency);
}

/**
 * The targets to back up now: due by their frequency or a save, AND whose last backup didn't
 * already capture the current vault (identical hash means nothing changed, so skip).
 */
export function selectDueTargets<T extends Schedulable>(
	targets: T[],
	now: number,
	currentVaultHash: string,
	savedAt?: number,
): T[] {
	return targets.filter((t) => isDue(t, now, savedAt) && t.lastVaultHash !== currentVaultHash);
}
