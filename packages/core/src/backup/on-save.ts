// Backing up after a save, for the targets that ask for it. A save leaves the time it was made, kept
// on this device, and a target's backup is due while that is newer than its last one (schedule.ts).
// So a save made during the cooldown, or just before a lock or a quit, waits rather than being
// lost. Uses, checks and settings write the vault too, and never come here.
// See docs/cloud-storage-backups.md, "Backing up after a save".

import type { StorageAdapter } from "../adapters/storage";
import { type BackupTargetConfig, backupTargetsKeyFor } from "./config";
import { nextSaveBackup } from "./schedule";

type Meta = Pick<StorageAdapter, "getMeta" | "setMeta">;

const SAVED_AT_KEY = "backup.savedAt";

/** Where one vault's last save is kept, for as long as a target of its backs up on save. */
export function savedAtKeyFor(vaultId: string): string {
	return `${SAVED_AT_KEY}:${vaultId}`;
}

/** True for any vault's last-save key, for storage watchers that can't name the id. */
export function isSavedAtKey(key: string): boolean {
	return key.startsWith(`${SAVED_AT_KEY}:`);
}

export async function readSavedAt(storage: Meta, vaultId: string): Promise<number | undefined> {
	const at = await storage.getMeta<number>(savedAtKeyFor(vaultId));
	return typeof at === "number" ? at : undefined;
}

const targetsOf = async (storage: Meta, vaultId: string) =>
	(await storage.getMeta<BackupTargetConfig[]>(backupTargetsKeyFor(vaultId))) ?? [];

const listeners = new Set<() => void>();

/** A save was noted in this JS context. */
export function onSaveNoted(cb: () => void): () => void {
	listeners.add(cb);
	return () => listeners.delete(cb);
}

/** Note a save that is already on disk. Never fails it: the next save, or the schedule, catches up. */
export async function noteSave(storage: Meta, vaultId: string | null | undefined): Promise<void> {
	if (!vaultId) return;
	try {
		if (!(await targetsOf(storage, vaultId)).some((t) => t.onSave)) return;
		await storage.setMeta(savedAtKeyFor(vaultId), Date.now());
		for (const cb of listeners) cb();
	} catch (e) {
		console.warn("[bramble] could not note a save for its backup:", e);
	}
}

/** Takes in the writes that come with a save, like an attachment added to a new login. */
const SETTLE_MS = 3000;

export interface SaveTrigger {
	/** A save was noted. */
	saved(): Promise<void>;
	/** A run ended, leaving a save that may go up at `nextSaveAt` (see ScheduledBackupResult). */
	ran(nextSaveAt: number | undefined): void;
}

/** Decides when to run for a save. `wake` replaces any wake still waiting. */
export function createSaveTrigger(
	storage: Meta,
	vaultIds: () => Promise<string[]>,
	wake: (at: number) => void,
): SaveTrigger {
	const next = async () => {
		const times: number[] = [];
		for (const id of await vaultIds()) {
			const at = nextSaveBackup(
				await targetsOf(storage, id),
				await readSavedAt(storage, id),
				Date.now(),
			);
			if (at !== undefined) times.push(at);
		}
		return times.length > 0 ? Math.min(...times) : undefined;
	};
	return {
		async saved() {
			const at = await next();
			if (at !== undefined) wake(Math.max(at, Date.now() + SETTLE_MS));
		},
		ran(nextSaveAt) {
			if (nextSaveAt !== undefined) wake(nextSaveAt);
		},
	};
}

/** `wake` over one timer, for a client whose runner lives as long as its page. */
export function timerWake(run: () => void): (at: number) => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return (at) => {
		clearTimeout(timer);
		timer = setTimeout(run, Math.max(0, at - Date.now()));
	};
}
