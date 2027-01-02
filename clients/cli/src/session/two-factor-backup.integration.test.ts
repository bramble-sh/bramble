// Backups that need a second factor, made and opened with the real crypto.

import type { CryptoAdapter } from "@core/adapters/crypto";
import type { SlotMarkAdapter } from "@core/adapters/slot-marks";
import { type AttachmentListCache, type BackupPlan, planBackup } from "@core/backup/archive";
import type { BackupKey } from "@core/backup/open-with";
import { checkBackupKey, readPickedBackup } from "@core/backup/restore";
import { ownSlotsAgain, restoredSlotsKeyFor } from "@core/backup/restored";
import {
	backupProtection,
	keepBackupSlots,
	keptSlotsKeyFor,
	keptSlotsStore,
} from "@core/backup/two-factor";
import {
	addBackupFactor,
	FactorNotProvenError,
	readBackupTwoFactor,
	removeBackupFactor,
	turnOffBackupTwoFactor,
	turnOnBackupTwoFactor,
} from "@core/backup/two-factor-setup";
import { bytesSource } from "@core/backup/zip";
import { clearOverrides, setOverride } from "@core/dev-flags";
import type { EntryData } from "@core/hooks/useVault";
import { memoryBlobStore } from "@core/test/memory-blob-store";
import { base64ToBytes, bytesToBase64 } from "@core/util/bytes";
import { keyFileLine, keyFileText, makeKeyFileCode } from "@core/vault/key-file";
import { OLD_UNLOCK_RP_ID, UNLOCK_RP_ID } from "@core/vault/reserved-rp";
import { slotsForNewPassword } from "@core/vault/two-factor";
import {
	BACKUP_TWO_FACTOR,
	type FactorRecord,
	newFactorSetting,
	readFactors,
	sealBackupSwitch,
	sealFactor,
	sealFactorRemoval,
	UNLOCK_TWO_FACTOR,
} from "@core/vault/two-factor-records";
import { securityKeyParams } from "@core/vault/two-factor-slot";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	findPasswordSlot,
	SLOT_KIND_PASSWORD,
	SLOT_KIND_RECOVERY,
	SLOT_KIND_TWO_FACTOR,
	type VaultBlob,
	verifierPrefix,
} from "@core/vault-format";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type MemoryStorage, memoryStorage } from "../testing/memory-storage";
import { wasmCrypto } from "../testing/wasm-crypto";
import { VaultSession } from "./session";

const PASSWORD = "correct horse battery 9!Xq";
const NEW_PASSWORD = "a new password 5!Pp";

let crypto: CryptoAdapter;
beforeAll(async () => {
	crypto = await wasmCrypto();
});
beforeEach(() => {
	setOverride("twoFactor", true);
});
afterEach(async () => {
	clearOverrides();
	await crypto.lock();
});

/** The desktop's credential store, which a program writing the app's files can't write. */
function credentialStore(): SlotMarkAdapter & { held: Map<string, string> } {
	const held = new Map<string, string>();
	return {
		held,
		get: async (id) => held.get(id) ?? null,
		set: async (id, value) => void held.set(id, value),
		remove: async (id) => void held.delete(id),
	};
}

/** An open vault on one device, and what a backup of it needs. */
async function device(opts: { keys?: SlotMarkAdapter } = {}) {
	const storage: MemoryStorage = memoryStorage();
	const session = new VaultSession(storage, crypto);
	const { vault, emergencyCode } = await session.create("Mine", PASSWORD);
	await session.add({ type: "note", name: "Kept", notes: "n" } as EntryData);
	const deps = { meta: storage, crypto, keys: opts.keys };
	const listed: { value: Awaited<ReturnType<AttachmentListCache["get"]>> } = { value: null };
	const listCache: AttachmentListCache = {
		get: async () => listed.value,
		set: async (list) => {
			listed.value = list;
		},
	};
	const file = () => storage.readVaultBlob(vault.id);
	const set = (name: string, value: unknown) => session.setSetting(name, value);
	return {
		storage,
		session,
		deps,
		emergencyCode,
		listed,
		id: vault.id,
		file,
		set,
		async addFactor(record: FactorRecord): Promise<string> {
			const name = newFactorSetting();
			await set(name, await sealFactor(crypto, name, record));
			return name;
		},
		turnOn: async () => set(BACKUP_TWO_FACTOR, await sealBackupSwitch(crypto, true)),
		keep: async (password = PASSWORD) =>
			keepBackupSlots(deps, vault.id, decodeVaultBlob(await file()), session.settings(), password),
		plan: async (): Promise<BackupPlan> =>
			planBackup({
				vault: await file(),
				blobs: memoryBlobStore().store,
				decryptWithVek: (iv, ct) => crypto.decryptWithVek(iv, ct),
				listCache,
				protection: backupProtection(deps, vault.id),
			}),
	};
}

/** Loads the vault's own key again. */
async function unlockAlone(vault: VaultBlob) {
	const slot = findPasswordSlot(vault)!;
	await crypto.unwrapVekPassword({
		password: PASSWORD,
		saltB64: bytesToBase64(slot.salt),
		slotIdB64: bytesToBase64(slot.slotId),
		verifierB64: bytesToBase64(slot.verifier),
		wrapIvB64: bytesToBase64(slot.wrapIv),
		wrappedVekB64: bytesToBase64(slot.wrappedVek),
		magicVersion: verifierPrefix(),
	});
}

async function bytesOf(plan: BackupPlan): Promise<Uint8Array> {
	const body = await plan.body();
	return body.read(0, body.size);
}
const kinds = (blob: VaultBlob) => blob.slots.map((s) => s.kind);

/** Whether a restore opens these bytes with `key`. Rejects with why, for a factor turned down. */
async function opens(bytes: Uint8Array, key: BackupKey): Promise<boolean> {
	const read = await readPickedBackup(bytesSource(bytes));
	if (!read.ok) throw new Error(read.reason);
	return (await checkBackupKey(crypto, read.picked, key)) !== false;
}

const about = { label: "", addedAt: 1 };
const securityKey = (first: number, rpId = UNLOCK_RP_ID, onlyHere = false): FactorRecord => ({
	kind: "security-key",
	params: bytesToBase64(
		securityKeyParams({
			credentialId: new Uint8Array([first, 2, 3]),
			prfSalt: new Uint8Array(32).fill(7),
			pin: true,
			onlyHere,
			rpId,
		}),
	),
	secret: bytesToBase64(new Uint8Array(32).fill(first)),
	...about,
});
async function keyFile(addedAt = 1): Promise<{ record: FactorRecord; text: string }> {
	const code = await makeKeyFileCode();
	return { record: { kind: "key-file", code, label: "", addedAt }, text: keyFileText(code) };
}
const withFile = (text: string, password = PASSWORD): BackupKey => ({
	password,
	factor: { kind: "key-file", text },
});

describe("a key file made here", () => {
	it("reads back from its text, its QR code and its code typed in", async () => {
		const code = await makeKeyFileCode();
		const typed = code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o");
		const read = await Promise.all(
			[keyFileText(code), keyFileLine(code), code, typed].map((text) => crypto.readKeyFile(text)),
		);
		for (const file of read) expect(file).toEqual(read[0]);
		expect(read[0]).toMatchObject({ found: "ok", keyId: code.slice(0, 4) });
		expect(base64ToBytes(read[0]!.secret)).toHaveLength(32);
	});
});

describe("a backup that needs a second factor", () => {
	it("opens with both, or the emergency code, and with neither half alone", async () => {
		const d = await device();
		const { record, text } = await keyFile();
		await d.addFactor(record);
		await d.turnOn();
		await d.keep();
		const backup = await bytesOf(await d.plan());

		expect(kinds(decodeVaultBlob(backup))).toEqual([SLOT_KIND_RECOVERY, SLOT_KIND_TWO_FACTOR]);
		expect(await opens(backup, withFile(text))).toBe(true);
		expect(await opens(backup, { emergencyCode: d.emergencyCode })).toBe(true);
		expect(await opens(backup, { password: PASSWORD })).toBe(false);
		expect(await opens(backup, withFile(text, "wrong"))).toBe(false);
		await expect(opens(backup, withFile((await keyFile()).text))).rejects.toThrow(/other-key-file/);
	});

	it("carries the vault's own entries, byte for byte, and counts as changed", async () => {
		const d = await device();
		const before = await d.plan();
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		await d.keep();
		const plan = await d.plan();
		const file = decodeVaultBlob(await d.file());
		const backup = decodeVaultBlob(await bytesOf(plan));
		expect(backup.entriesIv).toEqual(file.entriesIv);
		expect(backup.entriesCiphertext).toEqual(file.entriesCiphertext);
		expect(plan.fingerprint).not.toBe(before.fingerprint);
	});

	// New slots are new bytes, and would go up again after every unlock.
	it("stays the same file while nothing changed", async () => {
		const d = await device();
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		await d.keep();
		const { fingerprint } = await d.plan();
		await d.keep();
		expect((await d.plan()).fingerprint).toBe(fingerprint);
	});

	it("opens with the new master password after a change, and not the old one", async () => {
		const d = await device();
		const { record, text } = await keyFile();
		await d.addFactor(record);
		await d.turnOn();
		await d.keep();
		const blob = decodeVaultBlob(await d.file());
		const slots = await slotsForNewPassword(crypto, blob, NEW_PASSWORD);
		await d.storage.writeVaultBlob(encodeVaultBlob(slots.apply(blob)), d.id);

		expect((await d.plan()).blocked).toEqual({ reason: "two-factor", need: "password" });
		await d.keep(NEW_PASSWORD);
		const backup = await bytesOf(await d.plan());
		expect(await opens(backup, withFile(text, NEW_PASSWORD))).toBe(true);
		expect(await opens(backup, withFile(text))).toBe(false);
	});

	it("stops opening with a second factor once it is removed", async () => {
		const d = await device();
		const [lost, kept] = [await keyFile(1), await keyFile(2)];
		const name = await d.addFactor(lost.record);
		await d.addFactor(kept.record);
		await d.turnOn();
		await d.keep();
		expect(await opens(await bytesOf(await d.plan()), withFile(lost.text))).toBe(true);

		await d.set(name, await sealFactorRemoval(crypto, name));
		const backup = await bytesOf(await d.plan());
		await expect(opens(backup, withFile(lost.text))).rejects.toThrow(/other-key-file/);
		expect(await opens(backup, withFile(kept.text))).toBe(true);
	});

	it("takes a security key that answers anywhere, and leaves out one that doesn't", async () => {
		const d = await device();
		await d.addFactor(securityKey(1));
		await d.addFactor(securityKey(5, ""));
		await d.addFactor(securityKey(6, UNLOCK_RP_ID, true));
		await d.addFactor(securityKey(7, OLD_UNLOCK_RP_ID));
		await d.turnOn();
		await d.keep();
		expect(await readFactors(crypto, d.session.settings())).toHaveLength(4);
		const backup = await bytesOf(await d.plan());
		expect(kinds(decodeVaultBlob(backup))).toEqual([
			SLOT_KIND_RECOVERY,
			SLOT_KIND_TWO_FACTOR,
			SLOT_KIND_TWO_FACTOR,
		]);
	});
});

describe("a backup that can't be protected", () => {
	const blocked = (need: "password" | "factor") => ({ reason: "two-factor", need });

	it("waits, with nothing to upload", async () => {
		const d = await device();
		await d.turnOn();
		expect((await d.plan()).blocked).toEqual(blocked("factor"));
		await d.addFactor((await keyFile()).record);
		const plan = await d.plan();
		expect(plan.blocked).toEqual(blocked("password"));
		await expect(plan.body()).rejects.toThrow(/second factor/);
	});

	it.each([
		[
			"were deleted",
			(d: { storage: MemoryStorage; id: string }) => {
				d.storage.meta.delete(keptSlotsKeyFor(d.id));
			},
		],
		[
			"were changed",
			(d: { storage: MemoryStorage; id: string }) => {
				const kept = d.storage.meta.get(keptSlotsKeyFor(d.id)) as { slots?: string[] };
				d.storage.meta.set(keptSlotsKeyFor(d.id), { ...kept, slots: [] });
			},
		],
	])("waits when the slots kept here %s", async (_, spoil) => {
		const d = await device({ keys: credentialStore() });
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		await d.keep();
		expect((await d.plan()).blocked).toBeUndefined();
		spoil(d);
		expect((await d.plan()).blocked).toEqual(blocked("password"));
	});

	// As another window's change of the vault's key, given up on before it was written, can leave them.
	it("keeps no slots that hold another key than the vault's", async () => {
		const d = await device();
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		const vault = decodeVaultBlob(await d.file());
		const { makeTwoFactorSlots } = crypto;
		const making = vi.spyOn(crypto, "makeTwoFactorSlots").mockImplementation(async (...input) => {
			await crypto.rotateVek();
			const made = await makeTwoFactorSlots(...input);
			await unlockAlone(vault);
			return made;
		});
		const setup = { ...d.deps, set: d.set, vaultId: d.id, vault, password: PASSWORD };
		await expect(d.keep()).rejects.toThrow(/key changed/);
		await expect(turnOnBackupTwoFactor(setup, d.session.settings())).rejects.toThrow(/key changed/);
		expect((await d.plan()).blocked).toEqual(blocked("password"));
		making.mockRestore();
		await d.keep();
		expect((await d.plan()).blocked).toBeUndefined();
	});

	// Another device's word never makes this one's backups weaker.
	it("stays on when the vault says it is off", async () => {
		for (const keys of [undefined, credentialStore()]) {
			const d = await device({ keys });
			await d.addFactor((await keyFile()).record);
			await d.turnOn();
			await d.keep();
			await d.set(BACKUP_TWO_FACTOR, await sealBackupSwitch(crypto, false));
			expect(kinds(decodeVaultBlob(await bytesOf(await d.plan())))).toContain(SLOT_KIND_TWO_FACTOR);
			d.storage.meta.delete(keptSlotsKeyFor(d.id));
			expect((await d.plan()).blocked).toEqual(keys ? blocked("password") : undefined);
			// Where it is still on, the next password unlock makes them again all the same.
			await d.keep();
			const again = kinds(decodeVaultBlob(await bytesOf(await d.plan())));
			expect(again.includes(SLOT_KIND_TWO_FACTOR)).toBe(keys !== undefined);
			await crypto.lock();
		}
	});

	it("isn't turned on or off by a record nobody with the vault's key made", async () => {
		const d = await device();
		const sealed = await sealBackupSwitch(crypto, true);
		await d.set("some.other", sealed);
		await d.set(BACKUP_TWO_FACTOR, { on: true });
		expect((await d.plan()).blocked).toBeUndefined();
		const other = await sealFactor(crypto, "some.other", (await keyFile()).record);
		await d.set(newFactorSetting(), other);
		expect(await readFactors(crypto, d.session.settings())).toEqual([]);
	});
});

describe("turning it on in Settings", () => {
	type Device = Awaited<ReturnType<typeof device>>;
	const setup = async (d: Device, password = PASSWORD) => ({
		...d.deps,
		set: d.set,
		vaultId: d.id,
		vault: decodeVaultBlob(await d.file()),
		password,
	});
	const state = async (d: Device) =>
		readBackupTwoFactor(d.deps, d.id, decodeVaultBlob(await d.file()), d.session.settings());
	const add = async (d: Device, record: FactorRecord, given?: string) =>
		addBackupFactor(await setup(d), d.session.settings(), record, given);

	it("is on with the first second factor, and the next backup needs it", async () => {
		for (const keys of [undefined, credentialStore()]) {
			const d = await device({ keys });
			expect(await state(d)).toMatchObject({ on: false, waiting: null, factors: [] });
			const { record, text } = await keyFile();
			await add(d, record, text);
			expect(await state(d)).toMatchObject({ on: true, waiting: null, vaultHasIt: false });
			const backup = await bytesOf(await d.plan());
			expect(await opens(backup, withFile(text))).toBe(true);
			expect(await opens(backup, { password: PASSWORD })).toBe(false);
			// The vault itself is as it was.
			expect(kinds(decodeVaultBlob(await d.file()))).toEqual([
				SLOT_KIND_PASSWORD,
				SLOT_KIND_RECOVERY,
			]);
			await crypto.lock();
		}
	});

	it("takes a second one, and gives one up", async () => {
		const d = await device();
		const { record, text } = await keyFile(2);
		await add(d, securityKey(1));
		await add(d, record, text);
		const [key, file] = (await state(d))!.factors;
		expect([key!.factor.kind, file!.factor.kind]).toEqual(["security-key", "key-file"]);
		await removeBackupFactor(await setup(d), key!.setting);
		expect((await state(d))!.factors.map((f) => f.setting)).toEqual([file!.setting]);
		const backup = await bytesOf(await d.plan());
		expect(kinds(decodeVaultBlob(backup))).toEqual([SLOT_KIND_RECOVERY, SLOT_KIND_TWO_FACTOR]);
		expect(await opens(backup, withFile(text))).toBe(true);
	});

	it("changes nothing when the file handed back isn't the one just made", async () => {
		const d = await device();
		const before = await d.file();
		const { record } = await keyFile();
		await expect(add(d, record, (await keyFile()).text)).rejects.toThrow(/other-key-file/);
		await expect(add(d, record, "not a key file")).rejects.toThrow(/not-a-key-file/);
		expect(await d.file()).toEqual(before);
		expect(await state(d)).toMatchObject({ on: false, factors: [] });
	});

	it("changes nothing when a backup made with it doesn't open", async () => {
		const d = await device();
		const deps = await setup(d);
		const unopened = { ...deps, crypto: { ...crypto, openPortableVault: async () => null } };
		await expect(
			addBackupFactor(unopened, d.session.settings(), securityKey(1)),
		).rejects.toBeInstanceOf(FactorNotProvenError);
		expect(await state(d)).toMatchObject({ on: false, factors: [] });
	});

	it("is as it was when a write fails", async () => {
		const d = await device({ keys: credentialStore() });
		const failing = {
			...(await setup(d)),
			set: async (name: string, value: unknown) => {
				if (name === BACKUP_TWO_FACTOR) throw new Error("disk full");
				await d.set(name, value);
			},
		};
		await expect(addBackupFactor(failing, d.session.settings(), securityKey(1))).rejects.toThrow(
			"disk full",
		);
		expect(await state(d)).toMatchObject({ on: false, factors: [] });
	});

	it("goes off here, keeping the second factors for the next time", async () => {
		for (const keys of [undefined, credentialStore()]) {
			const d = await device({ keys });
			await add(d, securityKey(1));
			await turnOffBackupTwoFactor(await setup(d), d.id);
			expect(await state(d)).toMatchObject({ on: false, waiting: null });
			expect((await state(d))!.factors).toHaveLength(1);
			expect(await opens(await bytesOf(await d.plan()), { password: PASSWORD })).toBe(true);
			expect(keys?.held.size ?? 0).toBe(0);
			await turnOnBackupTwoFactor(await setup(d), d.session.settings());
			expect(await state(d)).toMatchObject({ on: true, waiting: null });
			expect(await opens(await bytesOf(await d.plan()), { password: PASSWORD })).toBe(false);
			await crypto.lock();
		}
	});

	it("says what a backup waits for", async () => {
		const d = await device();
		await d.turnOn();
		expect(await state(d)).toMatchObject({ on: true, waiting: "factor" });
		await d.addFactor(securityKey(1));
		expect(await state(d)).toMatchObject({ on: true, waiting: "password" });
		await d.keep();
		expect(await state(d)).toMatchObject({ on: true, waiting: null });
		const blob = decodeVaultBlob(await d.file());
		const slots = blob.slots.filter((s) => s.kind !== SLOT_KIND_PASSWORD);
		await d.storage.writeVaultBlob(encodeVaultBlob({ ...blob, slots }), d.id);
		expect(await state(d)).toMatchObject({ on: true, waiting: "no-password" });
	});

	it("isn't there with the feature off", async () => {
		const d = await device();
		setOverride("twoFactor", false);
		expect(await state(d)).toBeNull();
	});
});

describe("restoring a backup that needed a second factor", () => {
	const restored = async (bytes: Uint8Array, key: BackupKey) => {
		const storage = memoryStorage();
		const session = new VaultSession(storage, crypto);
		const picked = await session.readBackup(bytesSource(bytes));
		const { vault } = await session.restore(picked, "Back", key);
		const file = async () => decodeVaultBlob(await storage.readVaultBlob(vault.id));
		return { storage, session, vault, file };
	};

	it("gives back a vault that opens with its master password", async () => {
		const d = await device();
		const { record, text } = await keyFile();
		await d.addFactor(record);
		await d.turnOn();
		await d.keep();
		const r = await restored(await bytesOf(await d.plan()), withFile(text));
		expect(kinds(await r.file())).toEqual([SLOT_KIND_PASSWORD, SLOT_KIND_RECOVERY]);
		expect(r.storage.meta.has(restoredSlotsKeyFor(r.vault.id))).toBe(false);
		expect(await r.session.unlock(r.vault, { password: PASSWORD })).toBe(true);
		expect(r.session.entries().map((e) => e.name)).toEqual(["Kept"]);
		// Its backups still need the second factor.
		await expect(
			r.session.backup(async () => PASSWORD).then(({ bytes }) => opens(bytes, withFile(text))),
		).resolves.toBe(true);
	});

	// The password isn't known then: the apps do it when a new one is set.
	it("leaves its slots after an emergency code, with the note for later", async () => {
		const d = await device();
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		await d.keep();
		const { emergencyCode } = d;
		const r = await restored(await bytesOf(await d.plan()), { emergencyCode });
		expect(kinds(await r.file())).toEqual([SLOT_KIND_RECOVERY, SLOT_KIND_TWO_FACTOR]);
		expect(r.storage.meta.has(restoredSlotsKeyFor(r.vault.id))).toBe(true);
	});

	it("goes on asking for both when the slot made for it holds another key", async () => {
		const d = await device();
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		await d.keep();
		const r = await restored(await bytesOf(await d.plan()), { emergencyCode: d.emergencyCode });
		const { wrapVekPassword } = crypto;
		const wrapping = vi.spyOn(crypto, "wrapVekPassword").mockImplementation(async (input) => {
			await crypto.rotateVek();
			return wrapVekPassword(input);
		});
		const deps = { meta: r.storage, crypto };
		const again = async () =>
			ownSlotsAgain(deps, r.vault.id, await r.file(), r.session.settings(), PASSWORD);
		expect(await again()).toBeNull();
		wrapping.mockRestore();
		expect(r.storage.meta.has(restoredSlotsKeyFor(r.vault.id))).toBe(true);
	});

	// Its backups carry the vault's own two-factor slots, and the vault says so under its key.
	it("leaves a vault that asks for one itself as it was", async () => {
		const d = await device();
		const { record, text } = await keyFile();
		await d.addFactor(record);
		await d.turnOn();
		await d.keep();
		await d.set(UNLOCK_TWO_FACTOR, { v: 1 });
		const r = await restored(await bytesOf(await d.plan()), withFile(text));
		expect(kinds(await r.file())).toEqual([SLOT_KIND_RECOVERY, SLOT_KIND_TWO_FACTOR]);
	});
});

describe("while the vault is locked", () => {
	it("the desktop goes on making them from what it keeps", async () => {
		const d = await device({ keys: credentialStore() });
		const { record, text } = await keyFile();
		await d.addFactor(record);
		await d.turnOn();
		await d.keep();
		const { fingerprint } = await d.plan();
		await crypto.lock();
		const plan = await d.plan();
		expect(plan.fingerprint).toBe(fingerprint);
		expect(await opens(await bytesOf(plan), withFile(text))).toBe(true);
	});

	it("waits for the vault's own list to say so when it only came from another device", async () => {
		const d = await device({ keys: credentialStore() });
		await d.plan();
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		const { listed } = d;
		const stale = listed.value;
		await d.plan();
		await crypto.lock();
		expect((await d.plan()).blocked).toEqual({ reason: "two-factor", need: "password" });
		listed.value = stale;
		expect((await d.plan()).blocked).toEqual({ reason: "locked" });
	});

	it("without a credential store they wait for the unlock", async () => {
		const d = await device();
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		await d.keep();
		await d.plan();
		await crypto.lock();
		expect((await d.plan()).blocked).toEqual({ reason: "locked" });
	});
});

describe("another device of the same vault", () => {
	it("follows, once it is unlocked with its own password", async () => {
		const first = await device();
		const { record, text } = await keyFile();
		await first.addFactor(record);
		await first.turnOn();
		// Same key and entries, its own password and its own place to keep the slots.
		const theirs = "their own password 7!Qq";
		const blob = decodeVaultBlob(await first.file());
		const own = await slotsForNewPassword(crypto, blob, theirs);
		await first.storage.writeVaultBlob(encodeVaultBlob(own.apply(blob)), first.id);

		expect((await first.plan()).blocked).toEqual({ reason: "two-factor", need: "password" });
		await first.keep(theirs);
		expect(await opens(await bytesOf(await first.plan()), withFile(text, theirs))).toBe(true);
	});
});

describe("with the feature off", () => {
	it("reads no setting and asks no store, and the backup is the vault's own bytes", async () => {
		const keys = credentialStore();
		const d = await device({ keys });
		await d.addFactor((await keyFile()).record);
		await d.turnOn();
		setOverride("twoFactor", false);
		const get = vi.spyOn(keys, "get");
		const getMeta = vi.spyOn(d.storage, "getMeta");
		const opened = vi.spyOn(crypto, "decryptWithVek");
		await d.keep();
		expect(await bytesOf(await d.plan())).toEqual(await d.file());
		expect(get).not.toHaveBeenCalled();
		expect(getMeta).not.toHaveBeenCalled();
		// The attachment list, as before.
		expect(opened).toHaveBeenCalledTimes(1);
		opened.mockRestore();
	});
});

describe("the command-line app", () => {
	it("makes the slots with the password typed for the export", async () => {
		const d = await device();
		const typed = vi.fn(async () => PASSWORD);
		expect(await d.session.backup(typed)).toMatchObject({ twoFactor: false });
		expect(typed).not.toHaveBeenCalled();

		await d.turnOn();
		await expect(d.session.backup(typed)).rejects.toThrow(/second factor/);
		const { record, text } = await keyFile();
		await d.addFactor(record);
		const { bytes, twoFactor } = await d.session.backup(typed);
		expect(twoFactor).toBe(true);
		expect(await opens(bytes, withFile(text))).toBe(true);
		expect(await opens(bytes, { password: PASSWORD })).toBe(false);
		// What the apps keep is theirs: this one leaves nothing behind.
		expect(d.storage.meta.has(keptSlotsKeyFor(d.id))).toBe(false);
	});
});

describe("the slots a device keeps", () => {
	it("are read back as they were written, and forgotten whole", async () => {
		for (const keys of [undefined, credentialStore()]) {
			const d = await device({ keys });
			const store = keptSlotsStore(d.deps, d.id);
			expect(await store.read()).toEqual({ on: false, kept: null, closed: false });
			const kept = { madeFor: "id", slots: ["AA=="] };
			await store.write(kept);
			expect((await store.read()).kept).toEqual(kept);
			// Another vault's are not this one's.
			const mine = d.storage.meta.get(keptSlotsKeyFor(d.id));
			d.storage.meta.set(keptSlotsKeyFor("other"), mine);
			keys?.held.set("other", keys.held.get(d.id)!);
			expect((await keptSlotsStore(d.deps, "other").read()).kept).toBeNull();
			await store.forget();
			expect(await store.read()).toEqual({ on: false, kept: null, closed: false });
			await crypto.lock();
		}
	});
});
