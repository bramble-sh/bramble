// The open vault, headless: what useVault does for the apps, for one vault at a time, through the
// same core functions (vault/open-vault, vault/erase-vault, vault/entry-mutations, backup/restore).
// The agent keeps one of these; every command goes through it.

import type { CryptoAdapter } from "@core/adapters/crypto";
import type { StorageAdapter } from "@core/adapters/storage";
import { buildBackup } from "@core/backup/archive";
import { noteSave } from "@core/backup/on-save";
import { type BackupAsks, type BackupKey, backupAsks } from "@core/backup/open-with";
import {
	checkBackupKey,
	commitRestore,
	type PickedBackup,
	type PickFailure,
	readPickedBackup,
} from "@core/backup/restore";
import { ownSlotsAgain } from "@core/backup/restored";
import { backupProtectionTyped } from "@core/backup/two-factor";
import type { RandomAccessSource } from "@core/backup/zip";
import type { Entry, EntryData } from "@core/hooks/useVault";
import { openBrambleFile } from "@core/import/bramble";
import type { ImportParserContext, ImportResult } from "@core/import/types";
import { emptyEntriesPayload, type HybridClock } from "@core/sync";
import { DEVICE_ID_KEY, ensureDeviceId, makeClock } from "@core/sync/device-clock";
import { syncKeyFor } from "@core/sync/sync-keys";
import { liveFiles } from "@core/sync/vault-merge";
import { bytesToBase64 } from "@core/util/bytes";
import { buildVaultBytes, wrapPasswordSlot, wrapRecoverySlot } from "@core/vault/build-vault";
import {
	createEntryMutations,
	type EntryMutations,
	type VaultEntries,
	vaultEntriesFromPayload,
} from "@core/vault/entry-mutations";
import { eraseVaultData } from "@core/vault/erase-vault";
import { makeReadDecodedBlob, openEntries } from "@core/vault/open-vault";
import { contentChanged } from "@core/vault/parts";
import { generateRecoveryCode, normalizeRecoveryCode } from "@core/vault/recovery-code";
import { makeVaultScopedStorage } from "@core/vault/scoped-storage";
import { makeSlotGuard } from "@core/vault/slot-mark";
import {
	checkMasterPassword,
	SecondFactorError,
	type SecondFactorProblem,
	secondFactorsOf,
	withSecondFactor,
} from "@core/vault/two-factor";
import { visibleEntries } from "@core/vault/visible";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	findPasswordSlots,
	findRecoverySlots,
	type PasswordSlot,
	type VaultBlob,
	verifierPrefix,
} from "@core/vault-format";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { CliError } from "../i18n";
import {
	addVaultRecord,
	forgetVaultRecord,
	readVaults,
	selectVault,
	type VaultSummary,
} from "./vaults";

interface Open {
	vault: VaultSummary;
	/** When it was unlocked, or made: reading it again isn't an unlock. */
	unlockedAt: number;
	state: VaultEntries;
	mutations: EntryMutations;
	/** Its live attachments when opened. This app keeps none, so what would read the whole vault
	 * refuses rather than leave them out. */
	attachments: number;
}

export interface RestoreReport {
	/** Attachments the backup carried that this app has nowhere to keep; the vault still lists them. */
	attachmentsNotKept: number;
}

/** Thrown for a wrong master password, so callers can tell it from every other failure. */
export class WrongPasswordError extends CliError {
	constructor() {
		super(msg`Incorrect master password`);
	}
}

/** Thrown for a wrong emergency code. */
export class WrongEmergencyCodeError extends CliError {
	constructor() {
		super(msg`Incorrect emergency code`);
	}
}

const wrong = (key: BackupKey) =>
	"emergencyCode" in key ? new WrongEmergencyCodeError() : new WrongPasswordError();

/** What a second factor was refused for, in words for a terminal. */
const FACTOR_PROBLEMS: Record<SecondFactorProblem, MessageDescriptor> = {
	needed: msg`This vault also needs its key file: \`bramble unlock --key-file <file>\`.`,
	"or-second-factor": msg`Incorrect master password, or it also needs a second factor: pass --key-file <file>, or --emergency-code.`,
	"not-a-key-file": msg`That isn't a Bramble key file.`,
	"newer-key-file": msg`That key file needs a newer version of Bramble. Run \`bramble update\`, then try again.`,
	"other-key-file": msg`That key file doesn't open this vault.`,
	"other-key": msg`Security keys don't work in the terminal. Pass --key-file or --emergency-code.`,
	"no-key-answered": msg`Security keys don't work in the terminal. Pass --key-file or --emergency-code.`,
	"damaged-slot": msg`This unlock method is damaged. Use another one, or --emergency-code.`,
	"out-of-date": msg`This unlock method is out of date. Use another one, or --emergency-code.`,
	"cannot-check": msg`This version of Bramble can't check this vault's master password. Run \`bramble update\`, then try again.`,
	"left-behind": msg`This version of Bramble can't do that for a vault with two-factor on. Run \`bramble update\`, then try again.`,
	"needs-update": msg`This version of Bramble can't do that for a vault with two-factor on. Run \`bramble update\`, then try again.`,
	"several-people": msg`This version of Bramble can't do that for a vault that opens with more than one master password. Run \`bramble update\`, then try again.`,
};

/** `e`, worded where it's about a second factor. */
export function inWords(e: unknown): unknown {
	return e instanceof SecondFactorError ? new CliError(FACTOR_PROBLEMS[e.reason]) : e;
}

export class VaultSession {
	#open: Open | undefined;
	/** Moved on by every lock and every open. An open still reading when it moves drops what it
	 * read, so a reload a peer's merge started can't reopen a vault just locked or removed. */
	#generation = 0;
	#stateListeners = new Set<(locked: boolean) => void>();
	/** Each vault's clock, one per vault, so sync's enrollment and this session's edits share it. */
	#clocks = new Map<string, Promise<HybridClock>>();

	constructor(
		private readonly storage: StorageAdapter,
		private readonly crypto: CryptoAdapter,
	) {}

	/** The open vault, or undefined while locked. */
	get open(): VaultSummary | undefined {
		return this.#open?.vault;
	}

	/** When the open vault was unlocked (`Date.now()`), which `max-unlock` counts from. */
	get unlockedAt(): number | undefined {
		return this.#open?.unlockedAt;
	}

	/** Told true when the open vault locks, false when one opens: transitions only, so reading
	 * the same vault again says nothing, and switching vaults is a lock, then an unlock. */
	onVaultState(cb: (locked: boolean) => void): () => void {
		this.#stateListeners.add(cb);
		return () => this.#stateListeners.delete(cb);
	}

	#tell(locked: boolean): void {
		for (const cb of this.#stateListeners) cb(locked);
	}

	#require(): Open {
		if (!this.#open) throw new CliError(msg`The vault is locked.`);
		return this.#open;
	}

	async #summary(id: string): Promise<VaultSummary> {
		const found = (await readVaults(this.storage)).find((v) => v.id === id);
		if (!found) throw new CliError(msg`That vault is no longer on this device.`);
		return found;
	}

	/** A new vault, as the apps make one: a password slot and an emergency-code slot. Left open.
	 * `emergencyCode` is one another vault already has, for vaults made together from one export. */
	async create(
		label: string,
		password: string,
		emergencyCode = generateRecoveryCode(),
	): Promise<{ vault: VaultSummary; emergencyCode: string }> {
		await this.lock();
		const id = await addVaultRecord(this.storage, label.trim());
		try {
			await this.crypto.generateVek();
			const slots = [
				await wrapPasswordSlot(this.crypto, password),
				await wrapRecoverySlot(this.crypto, normalizeRecoveryCode(emergencyCode)),
			];
			const bytes = await buildVaultBytes(this.crypto, slots, emptyEntriesPayload());
			await this.storage.writeVaultBlob(bytes, id);
			await this.#opened(await this.#summary(id));
			return { vault: await this.#summary(id), emergencyCode };
		} catch (e) {
			await this.crypto.lock().catch(() => {});
			await this.storage.deleteVaultBlob(id).catch(() => {});
			await forgetVaultRecord(this.storage, id).catch(() => {});
			throw e;
		}
	}

	/** A backup file, read far enough to know what opens it. */
	async readBackup(source: RandomAccessSource): Promise<PickedBackup> {
		const read = await readPickedBackup(source);
		if (!read.ok) throw new CliError(PICK_FAILURES[read.reason]);
		return read.picked;
	}

	/**
	 * A new vault from a backup, as the apps' Restore screen makes one, opened with what opened the
	 * vault when it was backed up. Left open.
	 */
	async restore(
		picked: PickedBackup,
		label: string,
		key: BackupKey,
	): Promise<{ vault: VaultSummary; report: RestoreReport }> {
		const checked = await checkBackupKey(this.crypto, picked, key).catch((e: unknown) => {
			throw inWords(e);
		});
		if (!checked) throw wrong(key);
		await this.lock();
		let id = "";
		const outcome = await commitRestore(
			{
				// Always a new vault beside any already here, so nothing existing is touched.
				hasVault: true,
				createRecord: async (name) => {
					id = await addVaultRecord(this.storage, name ?? "");
					return id;
				},
				writeVaultBlob: (bytes, vaultId) => this.storage.writeVaultBlob(bytes, vaultId),
				meta: this.storage,
				unlock: async () => {},
			},
			picked,
			label,
		);
		const vault = await this.#summary(id);
		const again = "password" in key ? { ...key, factor: checked.held } : key;
		if (!(await this.unlock(vault, again))) throw wrong(key);
		if ("password" in key) await this.#ownSlotsAgain(vault, key.password);
		return { vault, report: { attachmentsNotKept: outcome.unstorable } };
	}

	/** The vault just restored opens as it did, whatever its backup needed (backup/restored.ts). */
	async #ownSlotsAgain(vault: VaultSummary, password: string): Promise<void> {
		const { storage, readDecodedBlob } = this.#reader(vault.id);
		const deps = { meta: this.storage, crypto: this.crypto };
		const { blob } = await readDecodedBlob();
		const own = await ownSlotsAgain(deps, vault.id, blob, this.settings(), password);
		if (!own) return;
		await storage.writeVaultBlob(encodeVaultBlob(own.apply(blob)));
		await own.settled();
	}

	/** What a vault can be unlocked with here. */
	async asks(vault: VaultSummary): Promise<BackupAsks> {
		return backupAsks((await this.#reader(vault.id).readDecodedBlob()).blob);
	}

	/** False for a wrong password or emergency code. Never changes the file's slots, as the apps do
	 * after an unlock: in the desktop app's folder it would take that for an older file. */
	async unlock(vault: VaultSummary, key: BackupKey): Promise<boolean> {
		await this.lock();
		const { readDecodedBlob } = this.#reader(vault.id);
		const { blob } = await readDecodedBlob();
		const took = await this.#takeKey(blob, key).catch((e: unknown) => {
			throw inWords(e);
		});
		if (!took) return false;
		try {
			await this.#opened(vault);
		} catch (e) {
			await this.lock();
			throw took === "two-factor" && /aead/.test(String(e))
				? inWords(new SecondFactorError("out-of-date"))
				: e;
		}
		return true;
	}

	/** Loads the vault's key from the slot `key` opens. */
	async #takeKey(blob: VaultBlob, key: BackupKey): Promise<false | "alone" | "two-factor"> {
		const alone = (
			slot: Pick<PasswordSlot, "slotId" | "salt" | "verifier" | "wrapIv" | "wrappedVek">,
			password: string,
		) =>
			this.crypto.unwrapVekPassword({
				password,
				saltB64: bytesToBase64(slot.salt),
				slotIdB64: bytesToBase64(slot.slotId),
				verifierB64: bytesToBase64(slot.verifier),
				wrapIvB64: bytesToBase64(slot.wrapIv),
				wrappedVekB64: bytesToBase64(slot.wrappedVek),
				magicVersion: verifierPrefix(),
			});
		if ("emergencyCode" in key) {
			const slots = findRecoverySlots(blob);
			if (slots.length === 0) throw new CliError(msg`This vault has no emergency code.`);
			for (const slot of slots) {
				if (await alone(slot, normalizeRecoveryCode(key.emergencyCode))) return "alone";
			}
			return false;
		}
		const { password, factor } = key;
		for (const slot of findPasswordSlots(blob)) {
			if (await alone(slot, password)) return "alone";
		}
		const asks = backupAsks(blob);
		if (!asks.password) throw new CliError(msg`This vault has no master password set.`);
		if (!asks.secondFactors) return false;
		if (!factor) {
			throw new SecondFactorError(asks.secondFactors.notForAll ? "or-second-factor" : "needed");
		}
		const got = await withSecondFactor(this.crypto, blob, factor, async (half) =>
			(await this.crypto.unwrapVekTwoFactor({ password, ...half })) ? true : null,
		);
		return got ? "two-factor" : false;
	}

	/** Reads the open vault again: another process (the desktop app) wrote it since. It stays
	 * open, not selected: a merge into a vault left unlocked mustn't undo `select`. */
	async reload(): Promise<void> {
		const open = this.#open;
		if (open) await this.#opened(open.vault, { select: false });
	}

	async lock(): Promise<void> {
		this.#generation++;
		const was = this.#open;
		this.#open = undefined;
		await this.crypto.lock();
		if (was) this.#tell(true);
	}

	/** Removes a vault from this device, as the apps do from the unlock screen. */
	async remove(vault: VaultSummary): Promise<void> {
		if (this.#open?.vault.id === vault.id) await this.lock();
		await eraseVaultData({ storage: this.storage, prefKeys: [] }, vault.id);
		await forgetVaultRecord(this.storage, vault.id);
	}

	/** The open vault's entries, as the apps list them (no unlock-key entries). */
	entries(): Entry[] {
		return visibleEntries(this.#require().state.entries);
	}

	// Adding, changing and importing note the save, for the desktop app sharing this folder to back up
	// (core's backup/on-save).

	async add(data: EntryData): Promise<Entry> {
		const open = this.#require();
		const before = new Set(open.state.entries.map((e) => e.id));
		open.state = await open.mutations.add(open.state, data);
		const added = open.state.entries.find((e) => !before.has(e.id));
		if (!added) throw new CliError(msg`The entry wasn't saved.`);
		await noteSave(this.storage, open.vault.id);
		return added;
	}

	async update(id: string, data: EntryData): Promise<Entry> {
		const open = this.#require();
		const was = open.state.entries.find((e) => e.id === id);
		open.state = await open.mutations.update(open.state, id, data);
		const updated = open.state.entries.find((e) => e.id === id);
		if (!updated) throw new CliError(msg`The entry wasn't saved.`);
		if (!was || contentChanged(was, updated)) await noteSave(this.storage, open.vault.id);
		return updated;
	}

	async delete(id: string): Promise<void> {
		const open = this.#require();
		open.state = await open.mutations.remove(open.state, id);
	}

	/** Entries from an import, in one write, as the apps' importEntries makes them. */
	async importMany(items: EntryData[]): Promise<void> {
		const open = this.#require();
		open.state = await open.mutations.importMany(open.state, items);
		await noteSave(this.storage, open.vault.id);
	}

	/** What core's importers ask of the platform: turning another manager's passkey into ours. */
	importContext(): ImportParserContext {
		return { passkeyImportPkcs8: (pkcs8) => this.crypto.passkeyImportPkcs8(pkcs8) };
	}

	/**
	 * A Bramble export or backup, opened to merge into the open vault, as the apps' Import does.
	 * Null for a wrong password. Its attachments come back described by nothing: this app keeps
	 * none, so they are only counted.
	 */
	async openBramble(source: RandomAccessSource, key: BackupKey): Promise<ImportResult | null> {
		const open = this.#require();
		return openBrambleFile(
			{
				crypto: this.crypto,
				describe: async () => ({ name: "attachment", mime: "application/octet-stream" }),
				held: new Set(open.state.entries.map((e) => e.id)),
			},
			source,
			key,
		).catch((e: unknown) => {
			throw inWords(e);
		});
	}

	/** The open vault's live attachments (see `Open.attachments`). */
	attachments(): number {
		return this.#require().attachments;
	}

	/**
	 * The open vault as a backup file, as the apps' Export writes one: its sealed bytes, under its
	 * master password, and a second factor where the vault's backups need one. Its slots are made with
	 * what `masterPassword` answers, which is only asked then. Only for a vault without attachments,
	 * which this app can't add.
	 */
	async backup(
		masterPassword: () => Promise<string>,
	): Promise<{ bytes: Uint8Array; twoFactor: boolean }> {
		const { vault } = this.#require();
		const { storage } = this.#reader(vault.id);
		const { body } = await buildBackup({
			vault: await storage.readVaultBlob(),
			blobs: null,
			decryptWithVek: (iv, ct) => this.crypto.decryptWithVek(iv, ct),
			protection: backupProtectionTyped(
				{ meta: this.storage, crypto: this.crypto },
				vault.id,
				masterPassword,
			),
		});
		const bytes = await body.read(0, body.size);
		const asks = secondFactorsOf(decodeVaultBlob(bytes));
		return { bytes, twoFactor: asks !== null && !asks.notForAll };
	}

	/** Whether `password` is the open vault's master password, as the apps check it again before
	 * an export that leaves it. */
	async checkPassword(password: string): Promise<boolean> {
		const { readDecodedBlob } = this.#reader(this.#require().vault.id);
		const { blob } = await readDecodedBlob();
		if (!backupAsks(blob).password) return false;
		const matches = await checkMasterPassword(this.crypto, blob, password);
		if (matches === null) throw inWords(new SecondFactorError("cannot-check"));
		return matches;
	}

	#reader(vaultId: string) {
		const scoped = makeVaultScopedStorage(this.storage, vaultId);
		// No slot marks: there is no protected store to keep them in, so the guard keeps none.
		const guard = makeSlotGuard(scoped, undefined, vaultId);
		return {
			storage: guard.storage,
			readDecodedBlob: makeReadDecodedBlob({ storage: guard.storage, slotGuard: guard }),
		};
	}

	#clock(vaultId: string): Promise<HybridClock> {
		let clock = this.#clocks.get(vaultId);
		if (!clock) {
			const key = syncKeyFor(DEVICE_ID_KEY, vaultId);
			clock = ensureDeviceId(
				() => this.storage.getMeta<string>(key),
				(_k, v) => this.storage.setMeta<string>(key, v),
			).then(makeClock);
			clock.catch(() => this.#clocks.delete(vaultId));
			this.#clocks.set(vaultId, clock);
		}
		return clock;
	}

	// ---- for sync (src/sync/host.ts) ----

	/** A vault's clock. */
	clock(vaultId: string): Promise<HybridClock> {
		return this.#clock(vaultId);
	}

	/** Give a vault a new device id, as a join does so a device added again never reuses one. */
	async rotateDeviceId(vaultId: string, id: string): Promise<void> {
		await this.storage.setMeta(syncKeyFor(DEVICE_ID_KEY, vaultId), id);
		this.#clocks.delete(vaultId);
	}

	readDecodedBlob(vaultId: string) {
		return this.#reader(vaultId).readDecodedBlob();
	}

	/** The open vault's entries as stored, for an invite to send. */
	entriesPayload() {
		return this.#require().mutations.readEntriesPayload();
	}

	/** The open vault's synced settings: the names given to devices, for one. */
	settings() {
		return this.#open?.state.settings;
	}

	/** Write one of the open vault's synced settings, stamped from this device's clock, as the apps'
	 * settings do; null clears it. It reaches the other devices with the vault. */
	async setSetting(key: string, value: unknown | null): Promise<void> {
		const open = this.#require();
		open.state = await open.mutations.setSetting(open.state, key, value);
	}

	summary(vaultId: string): Promise<VaultSummary> {
		return this.#summary(vaultId);
	}

	/** Opens `vault` here; an unlock, a create or a restore also selects it (docs/cli.md). */
	async #opened(vault: VaultSummary, { select = true } = {}): Promise<void> {
		const generation = ++this.#generation;
		const superseded = () => generation !== this.#generation;
		const { storage, readDecodedBlob } = this.#reader(vault.id);
		const clock = await this.#clock(vault.id);
		const opened = await openEntries(
			{ crypto: this.crypto, storage, readDecodedBlob, clock: async () => clock },
			vault.id,
			superseded,
		);
		if (superseded()) return;
		if (!opened) throw new CliError(msg`The vault didn't open.`);
		const base = vaultEntriesFromPayload(opened.payload ?? emptyEntriesPayload(), opened.decrypted);
		const mutations = createEntryMutations({
			crypto: this.crypto,
			storage,
			// No autofill here: nothing fills pages from a terminal.
			autofill: { setIndex: async () => {} },
			readDecodedBlob,
			clock: async () => clock,
		});
		const attachments = opened.payload ? liveFiles(opened.payload).length : 0;
		const was = this.#open?.vault.id === vault.id ? this.#open : undefined;
		this.#open = {
			vault,
			unlockedAt: was?.unlockedAt ?? Date.now(),
			state: { ...base, diskSeen: opened.diskSeen },
			mutations,
			attachments,
		};
		if (!was) this.#tell(false);
		if (select) await selectVault(this.storage, vault.id);
	}
}

const PICK_FAILURES: Record<PickFailure, MessageDescriptor> = {
	"not-a-backup": msg`That file isn't a Bramble backup.`,
	damaged: msg`That backup file is damaged and can't be read.`,
	"no-way-in": msg`That backup has no master password or emergency code to open it with.`,
};
