import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TRANSFER_INTERRUPTED } from "../adapters/http";
import { type BackupTarget, createTarget, runBackup, signingTransport } from "../backup";
import { planBackup } from "../backup/archive";
import {
	applyBackupOutcomes,
	type BackupFrequency,
	type BackupSecrets,
	type BackupTargetConfig,
	backupPrefix,
	backupTargetsKeyFor,
	clearBackoff,
	credsAreOsHeld,
	credsOriginOf,
	FOREIGN_CREDS_ERROR,
	forAuthenticatingTransport,
	keyVaultIdFor,
	MOVED_CREDS_ERROR,
	migrateBackupTargetsToVaults,
	openSealedSecrets,
	type PendingSignIn,
	sealedSecrets,
	type TargetCreds,
	targetFolder,
	targetPrefixFor,
	toProviderConfig,
	type WrappedCreds,
} from "../backup/config";
import type { OAuthProviderId } from "../backup/oauth";
import { noteSave } from "../backup/on-save";
import { removeSnapshots, type SnapshotRecord } from "../backup/orchestrator";
import { changeTargets } from "../backup/target-list";
import { backupProtection } from "../backup/two-factor";
import { usePlatform } from "../context/PlatformContext";
import { errorMessage } from "../util/error-message";
import { withVaultWriteLock } from "../vault/write-lock";
import { useSaveWait } from "./useSaveWait";
import { useVaultCrypto } from "./useVaultCrypto";
import { useVaultRegistry } from "./useVaultRegistry";

export interface SaveTargetInput {
	providerId: string;
	provider: "s3" | "webdav" | "dropbox" | "gdrive";
	name?: string; // blank clears it
	endpoint?: string;
	region?: string;
	bucket?: string;
	prefix?: string;
	serverUrl?: string;
	path?: string;
	keep?: number; // snapshots to retain (keep-last-N); defaults to 30
	secrets?: BackupSecrets; // omit on edit to keep the saved credentials
}

const newId = () => globalThis.crypto.randomUUID();

const nameOf = (input: SaveTargetInput) => input.name?.trim() || undefined;

// Placeholder secret fields for a target whose credentials the OS holds: its transport
// authenticates, so nothing reads these. toProviderConfig still needs the shape.
const EMPTY_SECRETS = { username: "", password: "" } as const;

/** The target wouldn't delete `left` backups, as with a key that isn't allowed to. */
export class BackupsNotDeletedError extends Error {
	constructor(readonly left: number) {
		super(`${left} backups weren't deleted`);
		this.name = "BackupsNotDeletedError";
	}
}

/**
 * Manual cloud backup across the active vault's device-local targets, each with credentials
 * VEK-wrapped. Targets belong to one vault (`backup.targets:<vaultId>`), so configuring a
 * destination in one vault leaves the others alone (issue #49). Scheduling (Phase 1) rides on
 * top of the same targets. Uploads run in this UI context; on the extension a popup fetch
 * reaches any provider via host permissions. See docs/cloud-storage-backups.md.
 */
export function useBackup() {
	const { storage, shell, backupCreds, backupSlotKeys, http, backupActivity, files } =
		usePlatform();
	const crypto = useVaultCrypto();
	const saveWait = useSaveWait();
	// Targets, credentials and snapshots all belong to the vault the user is currently in.
	const { activeId, vaults, defaultVaultId, ready } = useVaultRegistry();
	const vaultId = activeId ?? vaults[0]?.id;
	const isDefault = vaultId != null && vaultId === (defaultVaultId ?? vaults[0]?.id);
	const vaultIds = useMemo(() => vaults.map((v) => v.id), [vaults]);
	// undefined = still loading (or no vault resolved yet).
	const [targets, setTargets] = useState<BackupTargetConfig[] | undefined>(undefined);
	const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(() => new Set());
	// Runs this screen did not start (mobile's automatic run on unlock), merged into the same set so
	// every row, the count and the disabled button treat them exactly like a manual run.
	const [activeElsewhere, setActiveElsewhere] = useState<ReadonlySet<string>>(() => new Set());
	useEffect(() => backupActivity?.subscribe(setActiveElsewhere), [backupActivity]);
	const allRunning = useMemo(
		() => (activeElsewhere.size === 0 ? runningIds : new Set([...runningIds, ...activeElsewhere])),
		[runningIds, activeElsewhere],
	);
	// Whether this device can keep a schedule while the vault is locked. Not a setting and not a
	// question: the platform picks the best store it has, and this is only the consequence, which
	// the UI states as behaviour. `noStore` is the one case with a remedy worth offering.
	const [unattended, setUnattended] = useState(false);
	const [noStore, setNoStore] = useState(false);

	useEffect(() => {
		let live = true;
		void (async () => {
			const status = backupCreds
				? await backupCreds.status().catch(() => ({ unattended: false }))
				: { unattended: false };
			if (!live) return;
			setUnattended(status.unattended);
			setNoStore(Boolean(backupCreds) && !status.unattended);
		})();
		return () => {
			live = false;
		};
	}, [backupCreds]);

	// The migration is one-shot per storage, not per read: without this every live-refresh from a
	// background write would re-probe the (by then absent) global keys.
	const migrated = useRef(false);

	const reload = useCallback(async () => {
		if (!ready || !vaultId) return;
		if (!migrated.current) {
			// Hand a pre-per-vault device-global list to every registered vault, once.
			await migrateBackupTargetsToVaults(storage, vaultIds, newId);
			migrated.current = true;
		}
		setTargets((await storage.getMeta<BackupTargetConfig[]>(backupTargetsKeyFor(vaultId))) ?? []);
	}, [storage, ready, vaultId, vaultIds]);

	useEffect(() => {
		void reload();
	}, [reload]);

	/** Change the list as it is stored, which can be newer than the one shown. */
	const change = useCallback(
		async (to: (latest: BackupTargetConfig[]) => BackupTargetConfig[]) => {
			if (vaultId) setTargets(await changeTargets(storage, vaultId, to));
		},
		[storage, vaultId],
	);

	// Climb the ladder for targets that were saved when there was nowhere better to put their
	// credentials. Removing the user's choice is what makes this possible: there is no preference
	// to respect, only a best available place, so a target saved on a machine with no credential
	// store moves into one the first time this vault is open while a store answers. The plaintext
	// is in hand anyway (the VEK is right here), so nothing is asked and nothing is shown.
	const upgrading = useRef(false);
	useEffect(() => {
		if (!unattended || !backupCreds || !vaultId || !targets?.length) return;
		const stale = targets.filter((t) => !credsAreOsHeld(t.creds));
		if (stale.length === 0 || upgrading.current) return;
		upgrading.current = true;
		void (async () => {
			try {
				const moved = new Map<string, TargetCreds>();
				for (const t of stale) {
					const origin = credsOriginOf(t);
					if (!origin) continue;
					try {
						// Only to the address the credential was sealed for: a stored address that
						// differs is refused here as it would be at a backup, and one from before
						// addresses went in waits to be sealed with its own (bindOldFormCreds).
						const { secrets, legacy } = openSealedSecrets(
							await crypto.decryptWithVek(
								(t.creds as WrappedCreds).iv,
								(t.creds as WrappedCreds).ciphertext,
							),
							t,
						);
						if (legacy) continue;
						await backupCreds.save(vaultId, t.id, secrets, origin);
						moved.set(t.id, t.creds);
					} catch {
						// A credential that will not unwrap (wrapped under another vault's key, from
						// the device-global era), or not for this address, stays where it is.
					}
				}
				if (moved.size > 0) {
					await change((latest) =>
						latest.map((t) =>
							JSON.stringify(moved.get(t.id)) === JSON.stringify(t.creds)
								? { ...t, creds: { wrap: "os" } }
								: t,
						),
					);
				}
			} finally {
				upgrading.current = false;
			}
		})();
	}, [unattended, backupCreds, vaultId, targets, crypto, change]);

	// Live-refresh when a background scheduled backup rewrites the targets (status/lastError),
	// so an open Settings page reflects it without a reopen. No-op where unsupported (mobile).
	useEffect(
		() =>
			vaultId
				? storage.subscribeMeta?.(backupTargetsKeyFor(vaultId), () => void reload())
				: undefined,
		[storage, reload, vaultId],
	);

	// Where a target's credentials go. The desktop hands them to the OS credential store, which
	// is what lets its scheduler honour a vault's timer while that vault is locked; everywhere
	// else (and on a desktop with no usable store) they are wrapped under the vault key, so a
	// backup can only run while it is unlocked. See adapters/backup-creds.ts.
	const sealFor = useCallback(
		async (
			targetId: string,
			secrets: BackupSecrets,
			input: SaveTargetInput,
		): Promise<TargetCreds> => {
			// The origin the credential is being handed over FOR. A target with no usable one has
			// nothing to pin against, so it takes the vault-key path instead of a looser store.
			const origin = credsOriginOf(input);
			if (origin && vaultId && backupCreds && (await backupCreds.status()).unattended) {
				await backupCreds.save(vaultId, targetId, secrets, origin);
				return { wrap: "os" };
			}
			const w = await crypto.encryptWithVek(sealedSecrets(secrets, input));
			return { iv: w.iv, ciphertext: w.ciphertext };
		},
		[crypto, backupCreds, vaultId],
	);

	/** Seal credentials and save them in one turn with the vault's other writers: a change of its key
	 * between the two, or already under way, would leave them under the old one. */
	const sealing = useCallback(
		(save: () => Promise<void>) => withVaultWriteLock(save, saveWait),
		[saveWait],
	);

	const addTarget = useCallback(
		async (input: SaveTargetInput) => {
			const { secrets } = input;
			if (!secrets) throw new Error("Enter your credentials.");
			const id = newId();
			const target: Omit<BackupTargetConfig, "creds"> = {
				id,
				providerId: input.providerId,
				provider: input.provider,
				name: nameOf(input),
				endpoint: input.endpoint,
				region: input.region,
				bucket: input.bucket,
				prefix: input.prefix,
				serverUrl: input.serverUrl,
				path: input.path,
				frequency: "daily",
				keep: input.keep ?? 30,
			};
			await sealing(async () => {
				const creds = await sealFor(id, secrets, input);
				await change((latest) => [...latest, { ...target, creds }]);
			});
		},
		[sealing, sealFor, change],
	);

	const updateTarget = useCallback(
		async (id: string, input: SaveTargetInput) => {
			if (!targets?.some((t) => t.id === id)) return;
			const edited = (cur: BackupTargetConfig, creds: TargetCreds) => {
				// clearBackoff first: an edit is usually the fix for whatever was failing, and a
				// corrected credential that sits out the accumulated backoff looks like it did not work.
				const updated: BackupTargetConfig = {
					...clearBackoff(cur),
					providerId: input.providerId,
					provider: input.provider,
					name: nameOf(input),
					endpoint: input.endpoint,
					region: input.region,
					bucket: input.bucket,
					prefix: input.prefix,
					serverUrl: input.serverUrl,
					path: input.path,
					keep: input.keep ?? cur.keep,
					creds,
				};
				// Picking a folder makes this vault's choice explicit, so the target stops deriving one
				// from the old shared layout. Any other edit leaves it alone: silently dropping the
				// suffix would move a non-default vault's snapshots on top of the default vault's.
				if (cur.sharedFolder && backupPrefix(updated) !== backupPrefix(cur)) {
					updated.sharedFolder = undefined;
				}
				// Another folder starts a new record, so the snapshots already in it are taken as older.
				if (targetFolder(updated) !== targetFolder(cur)) {
					updated.snapshots = undefined;
					updated.olderSnapshots = undefined;
					updated.passwordOnly = undefined;
				}
				return updated;
			};
			// A new credential pair re-seals; omitting them keeps the saved ones.
			const save = (creds?: TargetCreds) =>
				change((latest) => latest.map((t) => (t.id === id ? edited(t, creds ?? t.creds) : t)));
			const { secrets } = input;
			if (!secrets) return save();
			await sealing(async () => save(await sealFor(id, secrets, input)));
		},
		[sealing, sealFor, change, targets],
	);

	const setFrequency = useCallback(
		async (id: string, frequency: BackupFrequency) => {
			// Also clears the backoff: reaching for the frequency of a failing target is the other
			// way a user says "try this again", and off -> daily should not wait one out.
			await change((latest) =>
				latest.map((t) => (t.id === id ? { ...clearBackoff(t), frequency } : t)),
			);
		},
		[change],
	);

	const setOnSave = useCallback(
		async (id: string, onSave: boolean) => {
			await change((latest) =>
				latest.map((t) => (t.id === id ? { ...clearBackoff(t), onSave } : t)),
			);
			// Counts as a save, so changes made while it was off go up now.
			if (onSave) await noteSave(storage, vaultId);
		},
		[change, storage, vaultId],
	);

	// A one-click sign-in waiting for the user to approve the account it names. The extension
	// keeps it in its background (the popup closes during sign-in), so it is read on open too.
	const [pendingSignIn, setPendingSignIn] = useState<PendingSignIn | null>(null);
	const loadPendingSignIn = useCallback(async () => {
		if (!shell.pendingBackupSignIn || !vaultId) return setPendingSignIn(null);
		setPendingSignIn(await shell.pendingBackupSignIn(vaultId).catch(() => null));
	}, [shell, vaultId]);
	useEffect(() => {
		void loadPendingSignIn();
	}, [loadPendingSignIn]);

	// Sign in to a one-click OAuth provider. The extension runs the whole flow in its background
	// service worker so it survives the popup closing when the provider window steals focus.
	// `targetId` makes it a reconnect of that target. Either way it ends as a pending sign-in.
	const connectOAuth = useCallback(
		async (oauthId: OAuthProviderId, opts?: { targetId?: string }) => {
			if (!shell.connectBackupOAuth) throw new Error("One-click sign-in isn't available here.");
			await shell.connectBackupOAuth(oauthId, { ...opts, vaultId: vaultId ?? undefined });
			await loadPendingSignIn();
		},
		[shell, vaultId, loadPendingSignIn],
	);

	/** Settle sign-in `id`, the one the user was shown. */
	const settleSignIn = useCallback(
		async (id: string, use: boolean) => {
			if (!shell.settleBackupSignIn) return;
			try {
				await shell.settleBackupSignIn(id, use, vaultId ?? undefined);
			} finally {
				await loadPendingSignIn();
				await reload();
			}
		},
		[shell, vaultId, loadPendingSignIn, reload],
	);

	const removeTarget = useCallback(
		async (id: string) => {
			// Erase the OS-held credential too, or it outlives the target that named it.
			if (vaultId) await backupCreds?.remove(vaultId, id).catch(() => {});
			await change((latest) => latest.filter((t) => t.id !== id));
		},
		[change, backupCreds, vaultId],
	);

	/** A target ready to be written to, its credentials opened, or a throw that says why not. */
	const openTarget = useCallback(
		async (t: BackupTargetConfig): Promise<BackupTarget> => {
			// OS-held credentials never come back here: the platform's transport
			// authenticates in its own process (desktop). Otherwise unwrap with the VEK.
			const creds = t.creds;
			// A failure here is one specific thing often enough to be worth naming: the
			// credential belongs to another vault (the device-global list put one target
			// in every vault, sealed under whichever entered it). The scheduled runner
			// works around that by trying the other unlocked vaults' keys, which this
			// path cannot reach, so it reports the situation instead of surfacing
			// `aes decrypt: aead::Error` to somebody who can do nothing with it.
			let secrets: BackupSecrets;
			if (credsAreOsHeld(creds)) {
				secrets = EMPTY_SECRETS;
			} else {
				let plaintext: string;
				try {
					plaintext = await crypto.decryptWithVek(creds.iv, creds.ciphertext);
				} catch {
					// Locked meanwhile (the app was left, and auto-lock took the key): the run was
					// cut off rather than refused, so it is interrupted and goes again next time.
					const locked = await crypto.isLocked?.().catch(() => false);
					throw new Error(locked ? TRANSFER_INTERRUPTED : FOREIGN_CREDS_ERROR);
				}
				// Refused when sealed for another address than the target names now. Sealed
				// before addresses went in, they were sealed again with it when the vault
				// opened (bindOldFormCreds), unless they're a copy put back after that.
				const open = openSealedSecrets(plaintext, t);
				if (open.legacy) throw new Error(MOVED_CREDS_ERROR);
				secrets = open.secrets;
			}
			// Which transport, if any, and it turns on two separate questions: can this
			// platform reach a provider from this process, and where do the credentials
			// live. The desktop answers no and "in the OS store", so BOTH of its cases
			// route through Rust: the stored-credential one and the one where we just
			// unwrapped the secret ourselves. Mobile answers no and "in the vault", so
			// it signs here with the secret in hand and only the sending goes native.
			// The extension answers yes, gets undefined, and simply fetches.
			const providerCfg = toProviderConfig(t, secrets);
			const shellTransport =
				credsAreOsHeld(creds) && vaultId
					? backupCreds?.transport(vaultId, t)
					: backupCreds?.transportWithSecrets(t, secrets);
			return shellTransport
				? createTarget(forAuthenticatingTransport(providerCfg), shellTransport)
				: createTarget(providerCfg, http ? signingTransport(providerCfg, http) : undefined);
		},
		[crypto, vaultId, backupCreds, http],
	);

	// Back up to one target (id given) or all of them. Reads the vault blob once and
	// runs the targets concurrently; each records its own success/failure.
	const backupNow = useCallback(
		async (id?: string) => {
			const list = targets ?? [];
			const toRun = id ? list.filter((t) => t.id === id) : list;
			if (toRun.length === 0) return;
			// Before the vault is read, as the scheduler does: a save made during the upload is newer.
			const startedAt = Date.now();
			// This vault's own targets: read its blob and place snapshots in its own folder,
			// matching where scheduled backups put this vault.
			const blob = await storage.readVaultBlob(vaultId);
			// Packed exactly as the scheduler packs it, and fingerprinted the same way. Storing the
			// uploaded body's hash here instead would never match what the scheduler compares, so
			// every "Back up now" of a vault with attachments would trigger a redundant rerun.
			const plan = await planBackup({
				vault: blob,
				blobs: files && vaultId ? files.forVault(vaultId).blobs : null,
				decryptWithVek: (iv, ct) => crypto.decryptWithVek(iv, ct),
				protection: vaultId
					? backupProtection({ meta: storage, crypto, keys: backupSlotKeys }, vaultId)
					: null,
			});
			// A vault that cannot be backed up whole is not backed up at all: each target says what
			// it is waiting for, and nothing partial goes up in its place.
			if (plan.blocked) {
				const waiting = new Map(toRun.map((t) => [t.id, { blocked: plan.blocked }]));
				await change((latest) => applyBackupOutcomes(latest, waiting, startedAt));
				return;
			}
			const body = await plan.body();
			// Carried by a failed outcome too, so an interrupted repeat of a finished backup is not flagged.
			const blobHash = plan.fingerprint;
			setRunningIds(new Set(toRun.map((t) => t.id)));
			const results = await Promise.all(
				toRun.map(async (t) => {
					try {
						const bt = await openTarget(t);
						const prefix = targetPrefixFor(t, vaultId ?? "", isDefault);
						const done = await runBackup(bt, body, {
							fingerprint: plan.fingerprint,
							prefix,
							keep: t.keep,
							vaultId: keyVaultIdFor(t, vaultId ?? ""),
							record: t,
							twoFactor: plan.twoFactor,
						});
						return {
							id: t.id,
							hash: blobHash as string | undefined,
							error: undefined as string | undefined,
							record: done.record as SnapshotRecord | undefined,
						};
					} catch (e) {
						return { id: t.id, hash: blobHash, error: errorMessage(e), record: undefined };
					}
				}),
			);
			// Into the latest list, as the scheduled runner does: an upload takes a while, and it can
			// have changed under it (a target removed here, or run state stamped by the scheduler).
			// Folding into the pre-run copy would put the stale one back, and would resurrect a target
			// whose credentials have already been erased.
			const byId = new Map(results.map((r) => [r.id, r]));
			await change((latest) => applyBackupOutcomes(latest, byId, startedAt));
			setRunningIds(new Set());
		},
		[targets, storage, crypto, change, vaultId, isDefault, backupSlotKeys, files, openTarget],
	);

	/** Fold what became of a target's password-only backups into the list as it is by then. */
	const forgetPasswordOnly = useCallback(
		async (id: string, gone: string[], keep: (key: string) => boolean) => {
			const without = (keys: string[] | undefined) => keys?.filter((k) => !gone.includes(k));
			await change((latest) =>
				latest.map((t) =>
					t.id === id
						? {
								...t,
								snapshots: without(t.snapshots),
								olderSnapshots: without(t.olderSnapshots),
								passwordOnly: t.passwordOnly?.filter(keep),
							}
						: t,
				),
			);
		},
		[change],
	);

	/** Delete a target's backups that still open with the master password alone. Throws when some
	 * wouldn't go; those stay on offer. */
	const deletePasswordOnly = useCallback(
		async (id: string) => {
			const t = targets?.find((x) => x.id === id);
			const keys = t?.passwordOnly ?? [];
			if (!t || !vaultId || keys.length === 0) return;
			const gone = await removeSnapshots(await openTarget(t), keys, {
				prefix: targetPrefixFor(t, vaultId, isDefault),
				vaultId: keyVaultIdFor(t, vaultId),
			});
			await forgetPasswordOnly(id, gone, (k) => !gone.includes(k));
			if (gone.length < keys.length) throw new BackupsNotDeletedError(keys.length - gone.length);
		},
		[targets, vaultId, isDefault, openTarget, forgetPasswordOnly],
	);

	/** Keep them, and don't offer again. */
	const keepPasswordOnly = useCallback(
		(id: string) => forgetPasswordOnly(id, [], () => false),
		[forgetPasswordOnly],
	);

	// The folder this vault's snapshots actually land in for a target, so the UI can show a
	// migrated target's derived folder instead of the (different) one in its config.
	const folderFor = useCallback(
		(t: BackupTargetConfig) => targetPrefixFor(t, vaultId ?? "", isDefault),
		[vaultId, isDefault],
	);

	return {
		targets,
		runningIds: allRunning,
		addTarget,
		updateTarget,
		setFrequency,
		setOnSave,
		removeTarget,
		backupNow,
		deletePasswordOnly,
		keepPasswordOnly,
		connectOAuth,
		pendingSignIn,
		settleSignIn,
		folderFor,
		/** Several vaults exist, so the UI should say which one these targets belong to. */
		multiVault: vaults.length > 1,
		/** New credentials go to the OS credential store, so backups run while locked (desktop). */
		/** This device can keep a schedule while the vault is locked. */
		unattended,
		/** ...and it cannot, because nothing here can hold a credential outside the vault. The one
		 * degraded case with a remedy, so the UI offers it instead of a warning. */
		noStore,
		/** Whether this target in particular backs up on schedule, or waits for an unlock. */
		runsWhileLocked: (t: BackupTargetConfig) => credsAreOsHeld(t.creds),
		// Whether this platform can run the OAuth connect at all (extension yes, mobile no).
		oauthAvailable: Boolean(shell.connectBackupOAuth),
	};
}
