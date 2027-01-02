// Backups that need a second factor. A backup is the vault's own sealed entries behind other slots:
// the emergency code's, and two-factor slots made when the master password was last typed and kept on
// this device. Swapping them needs no key, so a locked vault still backs up on schedule. When the
// kept slots are missing or for another password the backup waits. It is never made without them.

import type { CryptoAdapter } from "../adapters/crypto";
import type { SlotMarkAdapter } from "../adapters/slot-marks";
import type { StorageAdapter } from "../adapters/storage";
import { flagValue } from "../dev-flags";
import type { SyncedSettings } from "../sync/entries-payload";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { isUnlockRpId } from "../vault/reserved-rp";
import { isHeldByBramble } from "../vault/slot-policy";
import { everySlotOpens, masterPasswordId, secondFactorsOf } from "../vault/two-factor";
import {
	type FactorRecord,
	readBackupSwitch,
	readFactors,
	type TwoFactorRecord,
	toNewFactor,
} from "../vault/two-factor-records";
import {
	changeTwoFactorSlots,
	type Factor,
	factorIdOf,
	findTwoFactorSlots,
	isShared,
	isTwoFactor,
	parseTwoFactorSlot,
} from "../vault/two-factor-slot";
import {
	findRecoverySlots,
	MAX_SLOTS,
	SLOT_KIND_TWO_FACTOR,
	type Slot,
	type VaultBlob,
} from "../vault-format";
import { z } from "../zod";
import type { BackupProtection } from "./archive";

/** Where a vault's ready slots are kept: `backup.twoFactor:<vaultId>`. */
export const keptSlotsKeyFor = (vaultId: string): string => `backup.twoFactor:${vaultId}`;

const KeptSchema = z.object({
	/** The vault's `masterPasswordId` when they were made. */
	madeFor: z.string(),
	/** Two-factor payloads, base64. None: on, with no second factor that opens a backup. */
	slots: z.array(z.string()).max(MAX_SLOTS),
});
export type KeptSlots = z.infer<typeof KeptSchema>;

export interface KeptSlotsStore {
	/** `on` with no `kept`: this device was told to, and what it kept is gone or isn't its own.
	 * `closed`: or it is sealed, and the key in hand doesn't open it. */
	read(): Promise<{ on: boolean; kept: KeptSlots | null; closed: boolean }>;
	write(kept: KeptSlots): Promise<void>;
	forget(): Promise<void>;
}

export interface KeptSlotsDeps {
	meta: Pick<StorageAdapter, "getMeta" | "setMeta" | "removeMeta">;
	/** The vault's own key, while it is open. */
	crypto: Pick<CryptoAdapter, "encryptWithVek" | "decryptWithVek">;
	/** A key per vault, in a store nothing that only writes the app's files can write. Desktop only.
	 * The key being there is what says "on", whatever happened to the file. */
	keys?: SlotMarkAdapter;
}

const TaggedSchema = KeptSchema.extend({ tag: z.string() });
const SealedSchema = z.object({ iv: z.string(), ciphertext: z.string() });

const taggedBytes = (vaultId: string, kept: KeptSlots) =>
	new TextEncoder().encode(
		JSON.stringify(["bramble.backup-slots", vaultId, kept.madeFor, kept.slots]),
	);

const importTagKey = (raw: string) =>
	globalThis.crypto.subtle.importKey(
		"raw",
		new Uint8Array(base64ToBytes(raw)),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);

/**
 * The slots one vault keeps ready. They are no more secret than the ones in its file, but a program
 * that could swap them, or delete them, would choose what the next backup opens with. So they are
 * tagged with a key from the credential store, which reads while the vault is locked, or sealed
 * under the vault key where there is no such store and backups wait for an unlock anyway.
 */
export function keptSlotsStore(
	{ meta, crypto, keys }: KeptSlotsDeps,
	vaultId: string,
): KeptSlotsStore {
	const key = keptSlotsKeyFor(vaultId);
	const name = JSON.stringify(["bramble.backup-slots", vaultId]);

	const openSealed = async (stored: z.infer<typeof SealedSchema>): Promise<KeptSlots | null> => {
		try {
			const text = await crypto.decryptWithVek(stored.iv, stored.ciphertext);
			if (!text.startsWith(name)) return null;
			return KeptSchema.parse(JSON.parse(text.slice(name.length)));
		} catch {
			return null;
		}
	};
	const openTagged = async (
		{ tag, ...kept }: z.infer<typeof TaggedSchema>,
		raw: string,
	): Promise<KeptSlots | null> => {
		try {
			const ok = await globalThis.crypto.subtle.verify(
				"HMAC",
				await importTagKey(raw),
				new Uint8Array(base64ToBytes(tag)),
				taggedBytes(vaultId, kept),
			);
			return ok ? kept : null;
		} catch {
			return null;
		}
	};

	return {
		async read() {
			const stored = await meta.getMeta<unknown>(key);
			// A store that can't be read says nothing, so what is in the file has to.
			const raw = (await keys?.get(vaultId).catch(() => null)) ?? null;
			const sealed = SealedSchema.safeParse(stored);
			const tagged = TaggedSchema.safeParse(stored);
			// Sealed is only what a device with no key writes: beside one, it is a copy put back.
			if (raw !== null) {
				const kept = tagged.success ? await openTagged(tagged.data, raw) : null;
				return { on: true, kept, closed: false };
			}
			const kept = sealed.success ? await openSealed(sealed.data) : null;
			const on = stored !== undefined && stored !== null;
			return { on, kept, closed: sealed.success && kept === null };
		},
		async write(kept) {
			if (keys) {
				try {
					let raw = await keys.get(vaultId);
					if (!raw) {
						raw = bytesToBase64(globalThis.crypto.getRandomValues(new Uint8Array(32)));
						await keys.set(vaultId, raw);
					}
					const tag = await globalThis.crypto.subtle.sign(
						"HMAC",
						await importTagKey(raw),
						taggedBytes(vaultId, kept),
					);
					await meta.setMeta(key, { ...kept, tag: bytesToBase64(new Uint8Array(tag)) });
					return;
				} catch {
					// No credential store here: under the vault key, as backup credentials are.
				}
			}
			const { iv, ciphertext } = await crypto.encryptWithVek(name + JSON.stringify(kept));
			await meta.setMeta(key, { iv, ciphertext });
		},
		async forget() {
			await keys?.remove(vaultId);
			await meta.removeMeta(key);
		},
	};
}

/** Whether a factor works on a device that has never seen the vault. */
export function opensElsewhere(factor: Factor): boolean {
	if (factor.kind === "key-file") return true;
	return (
		factor.kind === "security-key" &&
		!factor.onlyHere &&
		isUnlockRpId(factor.rpId) &&
		// Its secret is in the vault it would open.
		!isHeldByBramble(factor.credentialId)
	);
}

const toSlot = (payload: string): Slot => ({
	kind: SLOT_KIND_TWO_FACTOR,
	payload: base64ToBytes(payload),
});

const opensAnywhere = (payload: string): boolean => {
	const slot = parseTwoFactorSlot(base64ToBytes(payload));
	return slot !== null && opensElsewhere(slot.factor);
};

const factorIn = (payload: string): string => factorIdOf(base64ToBytes(payload));

/** The vault's second factors that can open a backup, oldest first. */
export async function backupFactors(
	crypto: Pick<CryptoAdapter, "decryptWithVek">,
	settings: SyncedSettings | undefined,
): Promise<TwoFactorRecord[]> {
	return (await readFactors(crypto, settings)).filter((f) => opensElsewhere(f.factor));
}

/** The vault's slots swapped for the ones its backup carries. The entries stay as they are. */
export function withBackupSlots(vault: VaultBlob, payloads: string[]): VaultBlob {
	return { ...vault, slots: [...findRecoverySlots(vault), ...payloads.map(toSlot)] };
}

const askedOf =
	(crypto: Pick<CryptoAdapter, "decryptWithVek">): BackupProtection["asked"] =>
	async (settings) => {
		const [on, factors] = await Promise.all([
			readBackupSwitch(crypto, settings),
			backupFactors(crypto, settings),
		]);
		return { on: on ?? false, factors: factors.map((f) => f.factorId) };
	};

/** The slots a two-factor vault's own file has that open its backup elsewhere. Null for a vault that
 * asks for no second factor itself. */
function ownSlots(vault: VaultBlob): string[] | null {
	if (secondFactorsOf(vault) === null) return null;
	return findTwoFactorSlots(vault)
		.filter((s) => opensElsewhere(s.factor))
		.map((s) => bytesToBase64(s.payload));
}

/** The backup of a vault several people open: for each, their own two-factor slots that open it
 * elsewhere. What this device kept was made for one password, so it stays out. */
function sharedBackup(
	vault: VaultBlob,
	on: boolean,
): { vault: VaultBlob | null } | { need: "factor" } {
	if (!on) return { vault: null };
	const own = vault.slots.filter(isTwoFactor).flatMap(({ payload }) => {
		const kept = changeTwoFactorSlots(payload, (p) => (opensAnywhere(bytesToBase64(p)) ? p : null));
		return kept ? [bytesToBase64(kept)] : [];
	});
	return own.length > 0 ? { vault: withBackupSlots(vault, own) } : { need: "factor" };
}

/**
 * What every backup writer hands `planBackup`. Null while the feature is off: then nothing here
 * runs, and a backup is the vault's own bytes.
 */
export function backupProtection(deps: KeptSlotsDeps, vaultId: string): BackupProtection | null {
	if (!flagValue("twoFactor")) return null;
	const store = keptSlotsStore(deps, vaultId);
	return {
		asked: askedOf(deps.crypto),
		async apply(vault, asked) {
			const { on, kept, closed } = await store.read();
			if (isShared(vault)) return sharedBackup(vault, on || asked.on);
			const own = ownSlots(vault);
			if (!own && !asked.on && !on) return { vault: null };
			if (own?.length) return { vault: withBackupSlots(vault, own) };
			const passwordId = masterPasswordId(vault);
			if (passwordId === undefined) return { need: "no-password" };
			const current = kept?.madeFor === passwordId ? kept.slots : null;
			// One removed since they were made goes now, without waiting for the password.
			const usable = current?.filter(
				(p) => opensAnywhere(p) && (asked.factors?.includes(factorIn(p)) ?? true),
			);
			if (current && usable && usable.length < current.length) {
				await store.write({ madeFor: kept!.madeFor, slots: usable });
			}
			if (usable?.length) return { vault: withBackupSlots(vault, usable) };
			if (closed && !asked.factors) return { need: "unlock" };
			return { need: current || asked.factors?.length === 0 ? "factor" : "password" };
		},
	};
}

/** The same for a writer that has somebody there to type the master password: it makes the slots for
 * the one file, and keeps nothing. For the command-line app. */
export function backupProtectionTyped(
	deps: KeptSlotsDeps & { crypto: Pick<CryptoAdapter, "makeTwoFactorSlots" | "readKeyFile"> },
	vaultId: string,
	masterPassword: () => Promise<string>,
): BackupProtection | null {
	if (!flagValue("twoFactor")) return null;
	const store = keptSlotsStore(deps, vaultId);
	let settings: SyncedSettings | undefined;
	return {
		asked: (read) => {
			settings = read;
			return askedOf(deps.crypto)(read);
		},
		async apply(vault, asked) {
			if (isShared(vault)) return sharedBackup(vault, asked.on || (await store.read()).on);
			const own = ownSlots(vault);
			if (!own && !asked.on && !(await store.read()).on) return { vault: null };
			if (own?.length) return { vault: withBackupSlots(vault, own) };
			if (masterPasswordId(vault) === undefined) return { need: "no-password" };
			const factors = await backupFactors(deps.crypto, settings);
			if (factors.length === 0) return { need: "factor" };
			const slots = await makeBackupSlots(deps.crypto, await masterPassword(), factors);
			return { vault: withBackupSlots(vault, slots) };
		},
	};
}

/**
 * Bring the kept slots in line with the vault's second factors, with the master password in hand: at
 * an unlock with it, and after a new one. Does nothing unless this device or the vault says backups
 * need two-factor. That it is on follows from another device; that it is off never does.
 */
export async function keepBackupSlots(
	deps: KeptSlotsDeps & { crypto: Pick<CryptoAdapter, "encryptWithVek"> & KeptSlotsCrypto },
	vaultId: string,
	vault: VaultBlob,
	settings: SyncedSettings | undefined,
	password: string,
): Promise<void> {
	if (!flagValue("twoFactor")) return;
	const madeFor = masterPasswordId(vault);
	if (madeFor === undefined) return;
	const store = keptSlotsStore(deps, vaultId);
	const { on, kept } = await store.read();
	if (!on && !(await readBackupSwitch(deps.crypto, settings))) return;
	const factors = await backupFactors(deps.crypto, settings);
	const have = kept?.madeFor === madeFor ? kept.slots.map(factorIn) : null;
	// Made again only when something changed: new slots are new bytes, so a new upload.
	if (have?.length === factors.length && factors.every((f) => have.includes(f.factorId))) return;
	const slots = await makeKeptSlots(deps.crypto, vault, password, factors);
	await store.write({ madeFor, slots });
}

/** A slot for each second factor, beside the master password. */
export async function makeBackupSlots(
	crypto: Pick<CryptoAdapter, "makeTwoFactorSlots" | "readKeyFile">,
	password: string,
	factors: { record: FactorRecord }[],
): Promise<string[]> {
	if (factors.length === 0) return [];
	return crypto.makeTwoFactorSlots(
		password,
		await Promise.all(factors.map((f) => toNewFactor(crypto, f.record))),
	);
}

/** What making slots to keep takes. */
export type KeptSlotsCrypto = Pick<
	CryptoAdapter,
	| "makeTwoFactorSlots"
	| "readKeyFile"
	| "openPortableVault"
	| "verifyPasswordSlot"
	| "verifyTwoFactorPassword"
	| "decryptWithVek"
>;

/** The same for slots that are kept, which have to open `vault`: another window may change its key
 * while they are made. */
export async function makeKeptSlots(
	crypto: KeptSlotsCrypto,
	vault: VaultBlob,
	password: string,
	factors: { record: FactorRecord }[],
): Promise<string[]> {
	const slots = await makeBackupSlots(crypto, password, factors);
	if (
		slots.length > 0 &&
		!(await everySlotOpens(crypto, withBackupSlots(vault, slots), password))
	) {
		throw new Error("the vault's key changed while its backups' slots were made");
	}
	return slots;
}
