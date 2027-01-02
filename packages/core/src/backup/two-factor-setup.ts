// Turning two-factor for backups on and off, and changing its second factors. What the settings
// screen shows is read the way a backup reads it, so it can't say "on" where the next one isn't.

import type { SyncedSettings } from "../sync/entries-payload";
import { masterPasswordId, SecondFactorError, secondFactorsOf } from "../vault/two-factor";
import {
	BACKUP_TWO_FACTOR,
	type FactorRecord,
	newFactorSetting,
	sealBackupSwitch,
	sealFactor,
	sealFactorRemoval,
	type TwoFactorRecord,
} from "../vault/two-factor-records";
import { isShared } from "../vault/two-factor-slot";
import { type VaultBlob, verifierPrefix } from "../vault-format";
import type { BackupBlocked } from "./archive";
import { openBackupWith } from "./open-with";
import {
	backupFactors,
	backupProtection,
	type KeptSlotsCrypto,
	type KeptSlotsDeps,
	keptSlotsStore,
	makeBackupSlots,
	makeKeptSlots,
	withBackupSlots,
} from "./two-factor";

export interface BackupTwoFactorDeps extends KeptSlotsDeps {
	crypto: KeptSlotsDeps["crypto"] & KeptSlotsCrypto;
	/** Write one of the open vault's synced settings; null clears it. */
	set(name: string, value: unknown): Promise<void>;
}

export interface BackupTwoFactorState {
	/** The vault itself asks for a second factor, so its backups do. */
	vaultHasIt: boolean;
	on: boolean;
	/** On, and what a backup made now would wait for. */
	waiting: Extract<BackupBlocked, { reason: "two-factor" }>["need"] | null;
	factors: TwoFactorRecord[];
}

/** Null with the feature off, or where the vault's own key isn't in hand. */
export async function readBackupTwoFactor(
	deps: KeptSlotsDeps,
	vaultId: string,
	vault: VaultBlob,
	settings: SyncedSettings | undefined,
): Promise<BackupTwoFactorState | null> {
	const protection = backupProtection(deps, vaultId);
	if (!protection) return null;
	const [factors, to] = await Promise.all([
		backupFactors(deps.crypto, settings),
		protection.asked(settings).then((asked) => protection.apply(vault, asked)),
	]);
	const waiting = "need" in to ? to.need : null;
	if (waiting === "unlock") return null;
	return {
		vaultHasIt: !isShared(vault) && secondFactorsOf(vault) !== null,
		on: waiting !== null || ("vault" in to && to.vault !== null),
		waiting,
		factors,
	};
}

/** The factor just made didn't open a backup, so nothing was changed. */
export class FactorNotProvenError extends Error {
	constructor() {
		super("the new second factor doesn't open a backup");
		this.name = "FactorNotProvenError";
	}
}

type TurnOnDeps = BackupTwoFactorDeps & { password: string; vaultId: string; vault: VaultBlob };

/** Keep `slots` here and say so to the vault's other devices, or leave both as they were. */
async function switchOn({ vaultId, vault, ...deps }: TurnOnDeps, slots: string[]): Promise<void> {
	const store = keptSlotsStore(deps, vaultId);
	const { on, kept } = await store.read();
	try {
		await store.write({ madeFor: masterPasswordId(vault)!, slots });
		await deps.set(BACKUP_TWO_FACTOR, await sealBackupSwitch(deps.crypto, true));
	} catch (e) {
		// What can't be put back is on the safe side: a backup waits.
		await (kept ? store.write(kept) : on ? undefined : store.forget())?.catch(() => {});
		throw e;
	}
}

/** On again with the second factors it had, `password` being the master password. */
export async function turnOnBackupTwoFactor(
	deps: TurnOnDeps,
	settings: SyncedSettings | undefined,
): Promise<void> {
	if (isShared(deps.vault)) throw new SecondFactorError("several-people");
	const factors = await backupFactors(deps.crypto, settings);
	if (factors.length === 0) throw new FactorNotProvenError();
	const { crypto, password, vault } = deps;
	await switchOn(deps, await makeKeptSlots(crypto, vault, password, factors));
}

/**
 * Add a second factor for backups, turning it on with the first. `password` is the master password,
 * checked already. The new slot has to open this very vault before anything is written. `given` is
 * the key file's text as handed back, where the factor is one.
 */
export async function addBackupFactor(
	deps: TurnOnDeps,
	settings: SyncedSettings | undefined,
	record: FactorRecord,
	given?: string,
): Promise<void> {
	const { crypto, password, vault } = deps;
	if (isShared(vault)) throw new SecondFactorError("several-people");
	const before = await backupFactors(crypto, settings);
	// Last, so its slot is the last one made.
	const slots = await makeBackupSlots(crypto, password, [...before, { record }]);
	const made = slots.at(-1)!;
	const factor =
		record.kind === "key-file"
			? { kind: "key-file" as const, text: given ?? "" }
			: { kind: "held" as const, payloadB64: made, secretB64: record.secret };
	const opened = await openBackupWith(
		crypto,
		withBackupSlots(vault, [made]),
		{ password, factor },
		async (file, typed) =>
			(await crypto.openPortableVault?.({
				file,
				password: typed,
				magicVersion: verifierPrefix(),
			})) ?? null,
	);
	if (!opened) throw new FactorNotProvenError();

	const setting = newFactorSetting();
	// The record first: a kept slot with no record is one that was removed.
	await deps.set(setting, await sealFactor(crypto, setting, record));
	try {
		await switchOn(deps, slots);
	} catch (e) {
		await deps.set(setting, null).catch(() => {});
		throw e;
	}
}

/** Backups stop carrying its slot from the next one on. The last one stays: turn it off instead. */
export async function removeBackupFactor(
	deps: Pick<BackupTwoFactorDeps, "crypto" | "set">,
	setting: string,
): Promise<void> {
	await deps.set(setting, await sealFactorRemoval(deps.crypto, setting));
}

/** Off for the vault and this device. Its other devices keep it on until it is turned off there
 * too: off never follows from a setting. The second factors stay, for turning it on again. */
export async function turnOffBackupTwoFactor(
	deps: BackupTwoFactorDeps,
	vaultId: string,
): Promise<void> {
	await deps.set(BACKUP_TWO_FACTOR, await sealBackupSwitch(deps.crypto, false));
	await keptSlotsStore(deps, vaultId).forget();
}

/** What a new security key's slot shares with the ones there are: one request asks for all of them,
 * and a key takes one salt per request. */
export function securityKeysIn(factors: TwoFactorRecord[]): {
	salt: Uint8Array | undefined;
	credentialIds: Uint8Array[];
} {
	const keys = factors.flatMap((f) => (f.factor.kind === "security-key" ? [f.factor] : []));
	return { salt: keys[0]?.prfSalt, credentialIds: keys.map((k) => k.credentialId) };
}
