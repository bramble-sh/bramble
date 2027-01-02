/// <reference types="chrome" />

// Scheduled cloud backups, run headlessly in the background service worker while
// the vault session is unlocked. This file only wires the platform I/O; the
// orchestration + due decision are the pure, tested runScheduledBackups/isDue in
// @core. Crypto is driven by messaging the offscreen host (sendToOffscreen),
// mirroring how sync works headlessly. See docs/cloud-storage-backups.md.

import { createTarget, runBackup, signingTransport } from "@core/backup";
import { planBackup } from "@core/backup/archive";
import {
	type BackupTargetConfig,
	backupTargetsKeyFor,
	FOREIGN_CREDS_ERROR,
	keyVaultIdFor,
	metaListCache,
	migrateBackupTargetsToVaults,
	storedTagKey,
	targetPrefixFor,
	toProviderConfig,
	type WrappedCreds,
} from "@core/backup/config";
import { createSaveTrigger, readSavedAt } from "@core/backup/on-save";
import {
	backupPlanner,
	type OpenedCreds,
	runScheduledBackups,
	type VaultBackup,
} from "@core/backup/run";
import { isAutomatic } from "@core/backup/schedule";
import { backupProtection } from "@core/backup/two-factor";
import { flagValue } from "@core/dev-flags";
import { parseRegistry, VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { idbBlobStore } from "../files/idb";
import { api } from "../platform-api";
import { extensionStorage } from "../storage";
import { hostHttp } from "./host-http";
import { sendToOffscreen } from "./offscreen-client";
import { anyVaultOpen, unlockedVaultIds } from "./session";

export const BACKUP_ALARM = "backup:scheduled";
// A cheap poke; the handler no-ops unless a target is due + changed + unlocked.
const CHECK_PERIOD_MINUTES = 30;
/** One-shot, for a save waiting out its cooldown: this worker won't live that long. */
export const BACKUP_SAVE_ALARM = "backup:after-save";

/** Every registered vault, default (first) flag included. */
async function registeredVaults(): Promise<{ id: string; isDefault: boolean }[]> {
	const reg = parseRegistry(await extensionStorage.getMeta(VAULT_REGISTRY_KEY));
	return reg.vaults.map((v) => ({ id: v.id, isDefault: v.id === reg.vaults[0]?.id }));
}

/** One vault's targets. Each vault owns its own list (`backup.targets:<id>`). */
async function loadTargets(vaultId: string): Promise<BackupTargetConfig[]> {
	return (await extensionStorage.getMeta<BackupTargetConfig[]>(backupTargetsKeyFor(vaultId))) ?? [];
}

// Hand a pre-per-vault device-global target list to every vault. Done here as well as in the UI
// hook: the background must not wait for someone to open the Backups panel before an existing
// install's scheduled backups resume. Idempotent, and a no-op once the global keys are gone.
async function ensureMigrated(vaults: { id: string }[]): Promise<void> {
	await migrateBackupTargetsToVaults(
		extensionStorage,
		vaults.map((v) => v.id),
		() => crypto.randomUUID(),
	);
}

/** Arm the recurring poke while any vault has a scheduled target; clear it otherwise. */
export async function scheduleBackups(): Promise<void> {
	const vaults = await registeredVaults();
	await ensureMigrated(vaults);
	let scheduled = false;
	for (const v of vaults) {
		if ((await loadTargets(v.id)).some(isAutomatic)) {
			scheduled = true;
			break;
		}
	}
	if (scheduled) {
		api.alarms.create(BACKUP_ALARM, { periodInMinutes: CHECK_PERIOD_MINUTES });
	} else {
		void api.alarms.clear(BACKUP_ALARM);
	}
}

/** Seal a target's credentials under one vault's key via the offscreen crypto host (the active
 * vault's when none is named). */
export async function sealCreds(
	vaultId: string | undefined,
	plaintext: string,
): Promise<WrappedCreds> {
	const res = await sendToOffscreen({
		type: "CRYPTO_ENCRYPT_OUTER",
		vaultId,
		payload: { plaintext },
	});
	if (!res.ok || !res.data || typeof res.data !== "object") {
		throw new Error("Couldn't secure the credentials.");
	}
	const { iv, ciphertext } = res.data as { iv: string; ciphertext: string };
	return { iv, ciphertext };
}

// Open a target's VEK-wrapped credentials via the offscreen crypto host. A target belongs to one
// vault, so its own vek comes first; targets carried over from the old device-global list were
// wrapped under whichever vault happened to be active back then, so fall back to the other
// unlocked veks (bounded) rather than dropping those backups. Null while its own vault is locked,
// which is a skip, not a failure. The durable fix (wrap under a
// device key, not a vault VEK) is deferred; see docs/multiple-vaults.md "Backup cred decrypt".
export async function openCreds(vaultId: string, creds: WrappedCreds): Promise<OpenedCreds | null> {
	const unlocked = unlockedVaultIds();
	const candidates = [
		...(unlocked.includes(vaultId) ? [vaultId] : []),
		...unlocked.filter((id) => id !== vaultId),
	];
	for (const id of candidates) {
		const dec = await sendToOffscreen({
			type: "CRYPTO_DECRYPT_OUTER",
			vaultId: id,
			payload: { iv: creds.iv, ciphertext: creds.ciphertext },
		});
		if (dec.ok && typeof dec.data === "string") {
			return { plaintext: dec.data };
		}
	}
	// The host's reply doesn't tell a key that doesn't fit from a host that is gone or a vault that
	// locked meanwhile. Sealing something with that key does.
	const answers = await sealCreds(vaultId, "").then(
		() => true,
		() => false,
	);
	if (!answers) return null;
	throw new Error(FOREIGN_CREDS_ERROR);
}

// Tags each vault's cached attachment list. Session storage is memory only, so nothing that writes
// the profile on disk can read it; a list from an earlier browser session is not trusted, and a
// locked vault waits until it is next unlocked (see metaListCache).
const LIST_TAG_KEY = "backup.attachmentListKey";
const listTagKey = storedTagKey({
	get: async () =>
		(await api.storage.session.get(LIST_TAG_KEY))[LIST_TAG_KEY] as string | undefined,
	set: (value) => api.storage.session.set({ [LIST_TAG_KEY]: value }),
});

let running = false;

let soon: ReturnType<typeof setTimeout> | undefined;
/** Saves noted by any of the extension's pages, or here. */
export const backupAfterSave = createSaveTrigger(
	extensionStorage,
	async () => (await registeredVaults()).map((v) => v.id),
	(at) => {
		clearTimeout(soon);
		// An alarm can't be set for the next few seconds, and a timer doesn't outlast an idle worker.
		if (at - Date.now() < 20_000) {
			soon = setTimeout(() => void runDueBackups(), Math.max(0, at - Date.now()));
		} else {
			api.alarms.create(BACKUP_SAVE_ALARM, { when: at });
		}
	},
);

/** Every registered vault's sealed blob. Backups copy the encrypted blob (no VEK needed), so a
 * locked vault still has bytes to upload; whether its target credentials can be unwrapped is
 * decided per target. A registered vault with no readable blob is skipped. */
async function listVaults(): Promise<VaultBackup[]> {
	const vaults = await registeredVaults();
	await ensureMigrated(vaults);
	const out: VaultBackup[] = [];
	for (const v of vaults) {
		try {
			out.push({
				id: v.id,
				blob: await extensionStorage.readVaultBlob(v.id),
				isDefault: v.isDefault,
			});
		} catch {}
	}
	return out;
}

/** Run any due+changed backup headlessly while a vault is open, on screen or not. */
export async function runDueBackups(sessionCurrent: () => boolean = anyVaultOpen): Promise<void> {
	if (running || !sessionCurrent()) return;
	running = true;
	// A large upload outlasts the background's idle window, and nothing else may be calling an
	// extension API meanwhile. Each call resets the timer (Chrome's worker, Firefox's event page).
	const keepAlive = setInterval(() => void api.runtime.getPlatformInfo().catch(() => {}), 20_000);
	const planner = backupPlanner((vault) => {
		// That vault's own key. A locked vault's list is the one cached at its last unlock, valid
		// only while its bytes are unchanged; without it the vault waits rather than going up
		// without attachments its sealed list may name.
		const crypto = {
			decryptWithVek: async (iv: string, ciphertext: string) => {
				const dec = await sendToOffscreen({
					type: "CRYPTO_DECRYPT_OUTER",
					vaultId: vault.id,
					payload: { iv, ciphertext },
				});
				if (!dec.ok || typeof dec.data !== "string") throw new Error(dec.error ?? "locked");
				return dec.data;
			},
			encryptWithVek: (plaintext: string) => sealCreds(vault.id, plaintext),
		};
		return planBackup({
			vault: vault.blob,
			blobs: idbBlobStore(vault.id),
			decryptWithVek: crypto.decryptWithVek,
			listCache: metaListCache(extensionStorage, vault.id, listTagKey),
			protection: backupProtection({ meta: extensionStorage, crypto }, vault.id),
		});
	});
	try {
		const result = await runScheduledBackups(
			{
				// As on mobile: once locked, start nothing new, but finish and record an upload already
				// going, or it goes up again at the next unlock and no prune ever deletes this copy.
				// The list is read and written regardless, and the two must move together: a gated
				// read with an ungated save would write an empty list and delete every target.
				listVaults: async () => (sessionCurrent() ? listVaults() : []),
				loadTargets,
				saveTargets: (vaultId, targets) =>
					extensionStorage.setMeta(backupTargetsKeyFor(vaultId), targets),
				savedAt: (vaultId) => readSavedAt(extensionStorage, vaultId),
				// One vault's own fingerprint, so editing one vault no longer re-uploads the others.
				hashVault: planner.fingerprint,
				blocked: async (vault) => {
					const why = await planner.blocked(vault);
					// A lock while planning is the run ending, not something the vault is missing.
					return sessionCurrent() ? why : undefined;
				},
				// With several vaults kept open. Otherwise opening one locks the last, and no other's key is
				// ever there to try.
				othersLocked: async () =>
					flagValue("severalVaults") &&
					(await registeredVaults()).some((v) => !unlockedVaultIds().includes(v.id)),
				openCreds: async (vaultId, creds) => (sessionCurrent() ? openCreds(vaultId, creds) : null),
				upload: async (_vaultId, t, secrets, vault) => {
					// Null means the platform holds the credentials outside the vault, which only
					// the desktop does; every target here is VEK-wrapped, so this cannot be null.
					if (secrets === null) throw new Error("no credentials for this target");
					const cfg = toProviderConfig(t, secrets);
					// Sent from the crypto host, never from this worker (see host-http.ts). Dropbox
					// authenticates itself, so it takes the sender as it is.
					const target = createTarget(cfg, signingTransport(cfg, hostHttp) ?? hostHttp);
					const done = await runBackup(target, await planner.body(vault), {
						fingerprint: await planner.fingerprint(vault),
						prefix: targetPrefixFor(t, vault.id, vault.isDefault),
						keep: t.keep,
						vaultId: keyVaultIdFor(t, vault.id),
						record: t,
						twoFactor: await planner.twoFactor(vault),
					});
					return done.record;
				},
			},
			Date.now(),
		);
		backupAfterSave.ran(result.nextSaveAt);
		if (result.attempted > 0) {
			console.info(
				`[bramble:bg] backup: ${result.succeeded.length} ok, ${result.failed.length} failed`,
			);
		}
		for (const f of result.failed) {
			console.warn(`[bramble:bg] backup failed for ${f.id} (vault ${f.vaultId}):`, f.error);
		}
	} finally {
		clearInterval(keepAlive);
		running = false;
	}
}
