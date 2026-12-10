import type { BackupBlocked, BackupBody, BackupPlan } from "./archive";
import {
	applyBackupOutcomes,
	applyResealed,
	type BackupOutcome,
	type BackupSecrets,
	type BackupTargetConfig,
	credsAreOsHeld,
	openSealedSecrets,
	type Resealed,
	sealedSecrets,
	type WrappedCreds,
} from "./config";
import type { SnapshotRecord } from "./orchestrator";
import { isDue, selectDueTargets } from "./schedule";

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

/** A target's vault-sealed credentials, opened: their plaintext, and how to seal a replacement
 * under the same key. */
export interface OpenedCreds {
	plaintext: string;
	reseal(plaintext: string): Promise<WrappedCreds>;
}

export interface ScheduledBackupDeps {
	/** Every local vault's sealed blob. Reading one needs no VEK, so a locked vault still has
	 * bytes to upload; whether it can is decided by openCreds. */
	listVaults(): Promise<VaultBackup[]>;
	loadTargets(vaultId: string): Promise<BackupTargetConfig[]>;
	saveTargets(vaultId: string, targets: BackupTargetConfig[]): Promise<void>;
	/** One vault's fingerprint, so an unchanged vault skips re-upload. */
	hashVault(vault: VaultBackup): Promise<string>;
	/** Why this vault cannot be backed up whole right now, if it cannot. Its due targets are then
	 * marked waiting and nothing is uploaded: a partial backup is never made in its place. */
	blocked?(vault: VaultBackup): Promise<BackupBlocked | undefined>;
	/** Open a target's credentials, or null when no resident VEK opens them (that vault is
	 * locked). Null is a skip, not a failure: nothing is wrong, the run just can't happen yet.
	 * Not called at all for a target whose credentials the OS holds (desktop). The runner checks
	 * what it opens against the target's address (see openSealedSecrets). */
	openCreds(vaultId: string, creds: WrappedCreds): Promise<OpenedCreds | null>;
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

	for (const vault of vaults) {
		const targets = await deps.loadTargets(vault.id);
		if (!targets.some((t) => isDue(t, now))) continue;

		const blocked = await deps.blocked?.(vault);
		if (blocked) {
			const due = targets.filter((t) => isDue(t, now));
			const latest = await deps.loadTargets(vault.id);
			await deps.saveTargets(
				vault.id,
				applyBackupOutcomes(latest, new Map(due.map((t) => [t.id, { blocked }])), now),
			);
			result.waiting += due.length;
			continue;
		}

		const hash = await deps.hashVault(vault);
		const toRun = selectDueTargets(targets, now, hash);
		if (toRun.length === 0) {
			// Every due target already holds this vault. One that was waiting no longer is.
			if (targets.some((t) => t.waiting)) {
				const latest = await deps.loadTargets(vault.id);
				await deps.saveTargets(
					vault.id,
					latest.map((t) => (t.waiting ? { ...t, waiting: undefined } : t)),
				);
			}
			continue;
		}

		const outcome = new Map<string, BackupOutcome>();
		// Credentials sealed before their address went in with them, sealed again with it.
		const resealed: Resealed = new Map();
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
					secrets = open.secrets;
					if (open.legacy) {
						const to = await opened.reseal(sealedSecrets(secrets, t)).catch(() => null);
						if (to) resealed.set(t.id, { from: t.creds, to });
					}
				}
				const record = await deps.upload(vault.id, t, secrets, vault);
				outcome.set(t.id, { hash, record });
			} catch (e) {
				outcome.set(t.id, { error: (e as Error).message, hash });
			}
		}
		if (outcome.size === 0) continue;

		// Re-read the list (it may have changed during the uploads) and fold results in by id. A
		// credential sealed again replaces the one it was opened from, unless that was edited since.
		const latest = applyResealed(await deps.loadTargets(vault.id), resealed);
		await deps.saveTargets(vault.id, applyBackupOutcomes(latest, outcome, now));

		for (const [id, r] of outcome) {
			result.attempted += 1;
			if (r.error !== undefined) result.failed.push({ vaultId: vault.id, id, error: r.error });
			else result.succeeded.push({ vaultId: vault.id, id });
		}
	}

	return result;
}
