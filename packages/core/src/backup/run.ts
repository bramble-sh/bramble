import type { CryptoAdapter } from "../adapters/crypto";
import { errorMessage } from "../util/error-message";
import type { BackupBlocked, BackupBody, BackupPlan } from "./archive";
import {
	applyBackupOutcomes,
	type BackupOutcome,
	type BackupSecrets,
	type BackupTargetConfig,
	credsAreOsHeld,
	FOREIGN_CREDS_ERROR,
	openSealedSecrets,
	type WrappedCreds,
} from "./config";
import type { SnapshotRecord } from "./orchestrator";
import { isDue, nextSaveBackup, selectDueTargets } from "./schedule";
import { withTargetsLock } from "./target-list";

/**
 * The I/O a scheduled run needs, injected so the orchestration is testable without
 * a browser, storage, crypto host, or network. The extension wires real ones; tests
 * pass fakes.
 */
/** One vault to back up: its id, its sealed blob, and whether it's the default (first) vault
 * whose snapshots stay at the un-suffixed prefix so existing backups keep going. */
export interface VaultBackup {
	id: string;
	blob: Uint8Array;
	isDefault: boolean;
}

/** A target's vault-sealed credentials, opened. */
export interface OpenedCreds {
	plaintext: string;
}

/** `openCreds` with one vault's own key. */
export async function openCredsWith(
	crypto: Pick<CryptoAdapter, "decryptWithVek" | "isLocked">,
	creds: WrappedCreds,
): Promise<OpenedCreds | null> {
	try {
		return { plaintext: await crypto.decryptWithVek(creds.iv, creds.ciphertext) };
	} catch {
		if (await crypto.isLocked().catch(() => true)) return null;
		throw new Error(FOREIGN_CREDS_ERROR);
	}
}

export interface ScheduledBackupDeps {
	/** Every local vault's sealed blob. Reading one needs no VEK, so a locked vault still has
	 * bytes to upload; whether it can is decided by openCreds. */
	listVaults(): Promise<VaultBackup[]>;
	loadTargets(vaultId: string): Promise<BackupTargetConfig[]>;
	saveTargets(vaultId: string, targets: BackupTargetConfig[]): Promise<void>;
	/** When something was last saved in this vault (see on-save.ts). */
	savedAt?(vaultId: string): Promise<number | undefined>;
	/** One vault's fingerprint, so an unchanged vault skips re-upload. */
	hashVault(vault: VaultBackup): Promise<string>;
	/** Why this vault cannot be backed up whole right now, if it cannot. Its due targets are then
	 * marked waiting and nothing is uploaded: a partial backup is never made in its place. */
	blocked?(vault: VaultBackup): Promise<BackupBlocked | undefined>;
	/** Open a target's credentials, or null while its vault is locked. Null is a skip, not a failure:
	 * nothing is wrong, the run just can't happen yet. With the vault open, credentials its key
	 * doesn't open throw FOREIGN_CREDS_ERROR.
	 * Not called at all for a target whose credentials the OS holds (desktop). The runner checks
	 * what it opens against the target's address (see openSealedSecrets). */
	openCreds(vaultId: string, creds: WrappedCreds): Promise<OpenedCreds | null>;
	/** Whether a vault is locked whose key `openCreds` would try too, were it open. Absent where only
	 * a target's own vault is asked. */
	othersLocked?(): boolean | Promise<boolean>;
	/** Upload one vault's backup to one of its targets. `secrets` is null when the platform holds
	 * them outside the vault, in which case its transport authenticates instead. Resolves to what
	 * the target should remember of its snapshots (`runBackup`'s `record`). */
	upload(
		vaultId: string,
		target: BackupTargetConfig,
		secrets: BackupSecrets | null,
		vault: VaultBackup,
	): Promise<SnapshotRecord | undefined>;
}

export interface ScheduledBackupResult {
	attempted: number;
	succeeded: { vaultId: string; id: string }[];
	failed: { vaultId: string; id: string; error: string }[];
	/** Targets left for later because their vault is locked (see openCreds). */
	skipped: number;
	/** Due targets not backed up because their vault could not be backed up whole. */
	waiting: number;
	/** The earliest a save still waiting may go up, when only time is in its way. */
	nextSaveAt?: number;
}

/**
 * One plan per vault per run, so the fingerprint, the wait and the upload all describe the same
 * file, and the archive is laid out at most once however many targets upload it.
 */
export function backupPlanner(planFor: (vault: VaultBackup) => Promise<BackupPlan>) {
	const plans = new Map<string, Promise<BackupPlan>>();
	const bodies = new Map<string, Promise<BackupBody>>();
	const plan = (vault: VaultBackup): Promise<BackupPlan> => {
		let pending = plans.get(vault.id);
		if (!pending) {
			pending = planFor(vault);
			plans.set(vault.id, pending);
		}
		return pending;
	};
	return {
		plan,
		/** The runner's `hashVault`. */
		fingerprint: async (vault: VaultBackup) => (await plan(vault)).fingerprint,
		twoFactor: async (vault: VaultBackup) => (await plan(vault)).twoFactor,
		/** The runner's `blocked`. */
		blocked: async (vault: VaultBackup) => (await plan(vault)).blocked,
		body: (vault: VaultBackup): Promise<BackupBody> => {
			let pending = bodies.get(vault.id);
			if (!pending) {
				pending = plan(vault).then((p) => p.body());
				bodies.set(vault.id, pending);
			}
			return pending;
		},
	};
}

/**
 * Back up every vault whose own targets are due and whose blob changed since their last run.
 * Targets belong to one vault (`backup.targets:<vaultId>`), so each vault is evaluated on its
 * own: its own change fingerprint, its own schedule state, its own credentials. A failed target
 * keeps its old lastBackupAt (stays due, retries next trigger); a success advances it and clears
 * any error; a locked vault's targets are left untouched. See docs/cloud-storage-backups.md.
 */
export async function runScheduledBackups(
	deps: ScheduledBackupDeps,
	now: number,
): Promise<ScheduledBackupResult> {
	const result: ScheduledBackupResult = {
		attempted: 0,
		succeeded: [],
		failed: [],
		skipped: 0,
		waiting: 0,
	};
	const vaults = await deps.listVaults();
	/** Change a vault's list as it is by then. None left: the vault, or its last target, was deleted
	 * meanwhile, and stays so. */
	const change = (
		vaultId: string,
		to: (latest: BackupTargetConfig[]) => BackupTargetConfig[],
	): Promise<BackupTargetConfig[]> =>
		withTargetsLock(async () => {
			const next = to(await deps.loadTargets(vaultId));
			if (next.length > 0) await deps.saveTargets(vaultId, next);
			return next;
		});
	const savedAtOf = async (vaultId: string, targets: BackupTargetConfig[]) =>
		targets.some((t) => t.onSave) ? deps.savedAt?.(vaultId) : undefined;
	// A save that could go up already is left out: a lock or a missing file holds it, not the clock.
	const noteNextSave = (targets: BackupTargetConfig[], savedAt: number | undefined) => {
		const at = nextSaveBackup(targets, savedAt, now);
		if (at !== undefined && at > now) result.nextSaveAt = Math.min(at, result.nextSaveAt ?? at);
	};

	for (const vault of vaults) {
		const targets = await deps.loadTargets(vault.id);
		const savedAt = await savedAtOf(vault.id, targets);
		if (!targets.some((t) => isDue(t, now, savedAt))) {
			noteNextSave(targets, savedAt);
			continue;
		}

		const blocked = await deps.blocked?.(vault);
		if (blocked) {
			const due = targets.filter((t) => isDue(t, now, savedAt));
			await change(vault.id, (latest) =>
				applyBackupOutcomes(latest, new Map(due.map((t) => [t.id, { blocked }])), now),
			);
			result.waiting += due.length;
			continue;
		}

		const hash = await deps.hashVault(vault);
		const toRun = selectDueTargets(targets, now, hash, savedAt);
		if (toRun.length === 0) {
			// Every due target already holds this vault. One that was waiting no longer is.
			if (targets.some((t) => t.waiting)) {
				await change(vault.id, (latest) =>
					latest.map((t) => (t.waiting ? { ...t, waiting: undefined } : t)),
				);
			}
			continue;
		}

		const outcome = new Map<string, BackupOutcome>();
		// Sequential: callers back a shared crypto host whose key injection can't race.
		for (const t of toRun) {
			try {
				// OS-held credentials (desktop) need no vault key, which is what lets a locked
				// vault still meet its schedule there; everywhere else the VEK has to open them.
				let secrets: BackupSecrets | null = null;
				if (!credsAreOsHeld(t.creds)) {
					const opened = await deps.openCreds(vault.id, t.creds);
					if (opened === null) {
						result.skipped += 1;
						continue;
					}
					const open = openSealedSecrets(opened.plaintext, t);
					// From before addresses went in with credentials: the unlocked vault seals them again
					// with theirs (bindOldFormCreds), as only it can tell a copy put back. Until then, not
					// yet, like a locked vault's.
					if (open.legacy) {
						result.skipped += 1;
						continue;
					}
					secrets = open.secrets;
				}
				const record = await deps.upload(vault.id, t, secrets, vault);
				outcome.set(t.id, { hash, record });
			} catch (e) {
				const error = errorMessage(e);
				// Carried over from the device-global list, sealed under whichever vault entered them.
				if (error === FOREIGN_CREDS_ERROR && t.sharedFolder && (await deps.othersLocked?.())) {
					result.skipped += 1;
					continue;
				}
				outcome.set(t.id, { error, hash });
			}
		}
		if (outcome.size === 0) continue;

		// Into the list as it is now (it may have changed during the uploads), by id.
		const latest = await change(vault.id, (targets) => {
			for (const t of toRun) {
				if (outcome.get(t.id)?.error !== FOREIGN_CREDS_ERROR) continue;
				const creds = targets.find((l) => l.id === t.id)?.creds;
				if (JSON.stringify(creds) === JSON.stringify(t.creds)) continue;
				// Replaced since the run read them, as a change of the vault's key does.
				outcome.delete(t.id);
				result.skipped += 1;
			}
			return applyBackupOutcomes(targets, outcome, now);
		});
		// Read again: a save made during the uploads waits for the cooldown they started.
		noteNextSave(latest, await savedAtOf(vault.id, latest));

		for (const [id, r] of outcome) {
			result.attempted += 1;
			if (r.error !== undefined) result.failed.push({ vaultId: vault.id, id, error: r.error });
			else result.succeeded.push({ vaultId: vault.id, id });
		}
	}

	return result;
}
