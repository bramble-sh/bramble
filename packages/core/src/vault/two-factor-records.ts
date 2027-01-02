// What a vault's devices share about two-factor: whether its backups need it, and each second factor
// with what it takes to make a slot for it again. They are synced settings, which anyone in the sync
// group can read and write without the vault's key, so each value is sealed (sealed-setting.ts), and
// one that doesn't open is no record.

import type { CryptoAdapter, NewFactor } from "../adapters/crypto";
import type { SyncedSettings } from "../sync/entries-payload";
import type { Hlc } from "../sync/hlc";
import { bytesToHex } from "../util/bytes";
import { z } from "../zod";
import { keyFileId, keyFileParams } from "./key-file";
import { type Open, openSetting, type Seal, sealSetting } from "./sealed-setting";
import {
	FACTOR_KEY_FILE,
	FACTOR_SECURITY_KEY,
	type Factor,
	factorId,
	factorOf,
} from "./two-factor-slot";

/** Whether the vault's backups need a second factor. */
export const BACKUP_TWO_FACTOR = "backup.twoFactor";
/** Whether the vault itself does. Nothing writes it yet; a restore already leaves such a vault be. */
export const UNLOCK_TWO_FACTOR = "unlock.twoFactor";
const FACTOR_PREFIX = "two-factor.factor:";

const SwitchSchema = z.object({ on: z.boolean() });

const About = { label: z.string(), addedAt: z.number() };
const RecordSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("security-key"),
		/** Its slot's params, and what the key answers for them, both base64. */
		params: z.string(),
		secret: z.string(),
		...About,
	}),
	// The code itself, so an open vault can show or save the file again.
	z.object({ kind: z.literal("key-file"), code: z.string(), ...About }),
]);
export type FactorRecord = z.infer<typeof RecordSchema>;
const REMOVED = { removed: true } as const;

/** A second factor in use, by the setting that holds it. */
export interface TwoFactorRecord {
	setting: string;
	/** As `factorIdOf` names its slot's. */
	factorId: string;
	/** What its slot asks for. */
	factor: Factor;
	record: FactorRecord;
}

/** Undefined where the vault says nothing, or nothing this device can trust. */
export async function readBackupSwitch(
	crypto: Open,
	settings: SyncedSettings | undefined,
): Promise<boolean | undefined> {
	const stored = settings?.[BACKUP_TWO_FACTOR];
	if (!stored) return undefined;
	const value = await openSetting(crypto, BACKUP_TWO_FACTOR, stored.value);
	return SwitchSchema.safeParse(value).data?.on;
}

export const sealBackupSwitch = (crypto: Seal, on: boolean) =>
	sealSetting(crypto, BACKUP_TWO_FACTOR, { on });

export const newFactorSetting = (): string =>
	`${FACTOR_PREFIX}${bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)))}`;

export const isFactorSetting = (name: string): boolean => name.startsWith(FACTOR_PREFIX);

export const sealFactor = (crypto: Seal, setting: string, record: FactorRecord) =>
	sealSetting(crypto, setting, record);

export const sealFactorRemoval = (crypto: Seal, setting: string) =>
	sealSetting(crypto, setting, REMOVED);

const slotParams = (record: FactorRecord): { factor: 1 | 3; paramsB64: string } =>
	record.kind === "security-key"
		? { factor: FACTOR_SECURITY_KEY, paramsB64: record.params }
		: { factor: FACTOR_KEY_FILE, paramsB64: keyFileParams(keyFileId(record.code)) };

/** The second factors in use, oldest first. */
export async function readFactors(
	crypto: Open,
	settings: SyncedSettings | undefined,
): Promise<TwoFactorRecord[]> {
	const names = Object.keys(settings ?? {}).filter(isFactorSetting);
	const read = await Promise.all(
		names.map(async (setting): Promise<TwoFactorRecord[]> => {
			const value = await openSetting(crypto, setting, settings![setting]!.value);
			const parsed = RecordSchema.safeParse(value);
			if (!parsed.success) return [];
			const { factor: number, paramsB64 } = slotParams(parsed.data);
			const factor = factorOf(number, paramsB64);
			if (!factor) return [];
			return [{ setting, factorId: factorId(number, paramsB64), factor, record: parsed.data }];
		}),
	);
	return read
		.flat()
		.sort((a, b) => a.record.addedAt - b.record.addedAt || (a.setting < b.setting ? -1 : 1));
}

/** The settings for a new vault key, once it is loaded. What was on stays on, sealed under it. The
 * second factors go: whoever had the old key could read each one's secret. */
export async function rekeyTwoFactor(
	crypto: Seal,
	settings: SyncedSettings | undefined,
	/** `readBackupSwitch` under the old key. */
	backups: boolean | undefined,
	stamp: (replaced: Hlc) => Hlc,
): Promise<SyncedSettings | undefined> {
	const next: SyncedSettings = { ...settings };
	const names = Object.keys(next).filter((name) => isFactorSetting(name) && next[name]!.value);
	for (const name of names.sort()) next[name] = { hlc: stamp(next[name]!.hlc), value: null };
	if (backups !== undefined) {
		const { hlc } = next[BACKUP_TWO_FACTOR]!;
		next[BACKUP_TWO_FACTOR] = { hlc: stamp(hlc), value: await sealBackupSwitch(crypto, backups) };
	}
	return names.length > 0 || backups !== undefined ? next : settings;
}

/** The settings without any of this, for a vault taking another's key: these are under its own. */
export function withoutTwoFactor(settings: SyncedSettings | undefined): SyncedSettings | undefined {
	if (!settings) return settings;
	return Object.fromEntries(
		Object.entries(settings).filter(
			([name]) =>
				name !== BACKUP_TWO_FACTOR && name !== UNLOCK_TWO_FACTOR && !isFactorSetting(name),
		),
	);
}

/** What the core makes a slot from. */
export async function toNewFactor(
	crypto: Pick<CryptoAdapter, "readKeyFile">,
	record: FactorRecord,
): Promise<NewFactor> {
	const slot = slotParams(record);
	if (record.kind === "security-key") return { ...slot, secretB64: record.secret };
	const file = await crypto.readKeyFile(record.code);
	if (file.found !== "ok") throw new Error("a stored key file's code doesn't read back");
	return { ...slot, secretB64: file.secret };
}
