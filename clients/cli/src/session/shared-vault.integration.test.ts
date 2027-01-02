// A vault file more than one person's master password opens, with the real crypto: Sam's needs a key
// file, Alex's too (the same one), and Robin's needs nothing more.

import { readFileSync } from "node:fs";
import type { CryptoAdapter } from "@core/adapters/crypto";
import { backupAsks, openBackupWith } from "@core/backup/open-with";
import { noteRestored, ownSlotsAgain } from "@core/backup/restored";
import { backupProtection, backupProtectionTyped, keepBackupSlots } from "@core/backup/two-factor";
import {
	addBackupFactor,
	readBackupTwoFactor,
	turnOnBackupTwoFactor,
} from "@core/backup/two-factor-setup";
import { bytesSource } from "@core/backup/zip";
import { clearOverrides, setOverride } from "@core/dev-flags";
import { base64ToBytes, bytesToBase64 } from "@core/util/bytes";
import { wrapPasswordSlot } from "@core/vault/build-vault";
import {
	checkMasterPassword,
	type SecondFactor,
	secondFactorsOf,
	slotsForNewPassword,
	tidySlots,
	withSecondFactor,
} from "@core/vault/two-factor";
import { BACKUP_TWO_FACTOR, sealBackupSwitch } from "@core/vault/two-factor-records";
import {
	findTwoFactorSlots,
	isShared,
	personSlotPayload,
	twoFactorPayloads,
} from "@core/vault/two-factor-slot";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	findRecoverySlots,
	type OpaqueSlot,
	SLOT_KIND_TWO_FACTOR,
	type Slot,
	type VaultBlob,
	verifierPrefix,
} from "@core/vault-format";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { secondFactorFor } from "../commands/context";
import { memoryStorage } from "../testing/memory-storage";
import { wasmCrypto } from "../testing/wasm-crypto";
import { VaultSession } from "./session";

vi.mock("../commands/files", async (importOriginal) => ({
	...(await importOriginal<object>()),
	openFile: async () => bytesSource(new TextEncoder().encode(made.keyFile)),
}));

const FIXTURES = `${process.cwd()}/../extension/src/fixtures/two-factor`;
const made: {
	password: string;
	emergencyCode: string;
	login: { name: string };
	keyFile: string;
} = JSON.parse(readFileSync(`${FIXTURES}/vault.json`, "utf8"));

const SAM = made.password;
const ALEX = "alex has another one 7!Qq";
const ROBIN = "robin has a third 9!Rr";
const KEY_FILE: SecondFactor = { kind: "key-file", text: made.keyFile };
const nothing = new Set<string>();

let crypto: CryptoAdapter;
/** Sam's file, before anyone else's password opens it. */
let sams: VaultBlob;
let robin: Slot;
let sam: OpaqueSlot;
let alex: OpaqueSlot;
let shared: VaultBlob;

const person = (id: number, payloads: Uint8Array[]): OpaqueSlot => ({
	kind: SLOT_KIND_TWO_FACTOR,
	payload: personSlotPayload({ personId: new Uint8Array(16).fill(id), payloads }),
});

async function open(blob: VaultBlob, password: string) {
	const got = await withSecondFactor(crypto, blob, KEY_FILE, async (slot) =>
		(await crypto.unwrapVekTwoFactor({ password, ...slot })) ? true : null,
	);
	return got?.slot ?? null;
}

beforeAll(async () => {
	crypto = await wasmCrypto();
	sams = decodeVaultBlob(new Uint8Array(readFileSync(`${FIXTURES}/on.bramble`)));
	expect(await open(sams, SAM)).not.toBeNull();
	const file = await crypto.readKeyFile(made.keyFile);
	if (file.found !== "ok") throw new Error("the fixture's key file doesn't read");
	const [alexs] = await crypto.makeTwoFactorSlots(ALEX, [
		{
			factor: 3,
			paramsB64: bytesToBase64(new TextEncoder().encode(file.keyId)),
			secretB64: file.secret,
		},
	]);
	robin = await wrapPasswordSlot(crypto, ROBIN);
	sam = person(1, twoFactorPayloads(sams));
	alex = person(2, [base64ToBytes(alexs!)]);
	shared = { ...sams, slots: [...findRecoverySlots(sams), sam, alex, robin] };
});

beforeEach(async () => {
	await crypto.lock();
});

describe("a file several people's passwords open", () => {
	it("comes back byte for byte", () => {
		const again = decodeVaultBlob(encodeVaultBlob(shared));
		expect(again.slots).toEqual(shared.slots);
		expect(isShared(again)).toBe(true);
		expect(isShared(sams)).toBe(false);
	});

	it("asks for a second factor without needing one from everybody", () => {
		expect(secondFactorsOf(shared)).toEqual({ keyFile: true, securityKey: false, notForAll: true });
		const all = { ...shared, slots: [sam, alex] };
		expect(secondFactorsOf(all)).toEqual({ keyFile: true, securityKey: false });
	});

	it("opens with each password, also where two people have the same key file", async () => {
		expect(await open(shared, SAM)).not.toBeNull();
		expect(await open(shared, ALEX)).not.toBeNull();
		expect(await open(shared, ROBIN)).toBeNull();
	});

	it("leaves everyone's way in after any of them unlocks", async () => {
		for (const password of [SAM, ALEX]) {
			const slot = await open(shared, password);
			expect(
				await tidySlots(crypto, shared, { password, slot: slot!, outOfDate: nothing }),
			).toBeNull();
		}
		expect(await tidySlots(crypto, shared, { password: ROBIN, outOfDate: nothing })).toBeNull();
	});

	it("takes out one person's out-of-date slot and nothing else", async () => {
		await crypto.generateVek();
		const [stale] = await crypto.makeTwoFactorSlots(ALEX, [
			{
				factor: 3,
				paramsB64: bytesToBase64(new TextEncoder().encode("AB12")),
				secretB64: bytesToBase64(new Uint8Array(32)),
			},
		]);
		await crypto.lock();
		const good = twoFactorPayloads({ ...shared, slots: [alex] });
		const blob = {
			...shared,
			slots: [sam, person(2, [base64ToBytes(stale!), ...good]), robin],
		};
		const slot = await open(blob, SAM);
		const tidy = await tidySlots(crypto, blob, {
			password: SAM,
			slot: slot!,
			outOfDate: new Set([stale!]),
		});
		expect(tidy!.changes).toEqual(["out-of-date-removed"]);
		expect(tidy!.apply(blob).slots).toEqual([sam, alex, robin]);
		// With nothing left of that person's, their slot goes too.
		const only = { ...blob, slots: [sam, person(2, [base64ToBytes(stale!)]), robin] };
		const gone = await tidySlots(crypto, only, { outOfDate: new Set([stale!]) });
		expect(gone!.apply(only).slots).toEqual([sam, robin]);
	});

	it("checks any of its passwords while open", async () => {
		await open(shared, SAM);
		for (const password of [SAM, ALEX, ROBIN])
			expect(await checkMasterPassword(crypto, shared, password)).toBe(true);
		expect(await checkMasterPassword(crypto, shared, "none of theirs")).toBe(false);
		// Alex's can't be read by this build, so it may be theirs.
		const payload = alex.payload.slice(0, -1);
		const newer = { ...shared, slots: [sam, { kind: SLOT_KIND_TWO_FACTOR, payload }, robin] };
		expect(await checkMasterPassword(crypto, newer, ROBIN)).toBe(true);
		expect(await checkMasterPassword(crypto, newer, ALEX)).toBeNull();
	});

	it("doesn't change a password it can't tell the owner of", async () => {
		await open(shared, SAM);
		await expect(slotsForNewPassword(crypto, shared, "a new one 5!Pp")).rejects.toMatchObject({
			reason: "several-people",
		});
		const passwords = { ...shared, slots: [robin, await wrapPasswordSlot(crypto, "x")] };
		await expect(slotsForNewPassword(crypto, passwords, "a new one 5!Pp")).rejects.toMatchObject({
			reason: "several-people",
		});
	});
});

describe("a slot this build can't take apart", () => {
	it("stays in the file as it is, and opens nothing", () => {
		const whole = personSlotPayload({
			personId: new Uint8Array(16),
			payloads: twoFactorPayloads(sams),
		});
		const nested = personSlotPayload({ personId: new Uint8Array(16), payloads: [whole] });
		const broken = [
			whole.slice(0, -1),
			Uint8Array.from([...whole, 0]),
			whole.slice(0, 18),
			Uint8Array.from([2]),
			nested,
		];
		for (const payload of broken) {
			const blob = { ...sams, slots: [{ kind: SLOT_KIND_TWO_FACTOR, payload }, robin] };
			expect(decodeVaultBlob(encodeVaultBlob(blob)).slots).toEqual(blob.slots);
			expect(findTwoFactorSlots(blob)).toEqual([]);
			// Someone's all the same: nothing here may take it for a leftover.
			expect(isShared(blob)).toBe(true);
		}
	});
});

describe("a backup several people's passwords open", () => {
	const read = (key: Parameters<typeof openBackupWith>[2]) =>
		openBackupWith(crypto, shared, key, (file, password) =>
			crypto.openPortableVault!({ file, password, magicVersion: verifierPrefix() }),
		);

	it("opens with each, and says when a second factor may be missing", async () => {
		expect(backupAsks(shared)).toEqual({
			password: true,
			secondFactors: { keyFile: true, securityKey: false, notForAll: true },
			emergencyCode: true,
		});
		expect(await read({ password: ROBIN })).not.toBeNull();
		expect(await read({ password: SAM, factor: KEY_FILE })).not.toBeNull();
		expect(await read({ password: ALEX, factor: KEY_FILE })).not.toBeNull();
		expect(await read({ password: "none of theirs", factor: KEY_FILE })).toBeNull();
		await expect(read({ password: SAM })).rejects.toMatchObject({ reason: "or-second-factor" });
	});
});

describe("backups of it that need a second factor", () => {
	beforeEach(() => setOverride("twoFactor", true));
	afterEach(() => clearOverrides());
	const asked = (on: boolean) => ({ on, factors: [] });
	const both = () => {
		const deps = { meta: memoryStorage(), crypto };
		const nobodyThere = async (): Promise<string> => {
			throw new Error("asked for a password");
		};
		return [backupProtection(deps, "v")!, backupProtectionTyped(deps, "v", nobodyThere)!];
	};

	it("keep each person's own two-factor slots, and no password that opens it alone", async () => {
		for (const protection of both()) {
			expect(await protection.apply(shared, asked(false))).toEqual({ vault: null });
			const made = await protection.apply(shared, asked(true));
			if (!("vault" in made) || !made.vault) throw new Error("no backup");
			// One that only answers on the device that made it stays there.
			const elsewhere = findTwoFactorSlots({ ...shared, slots: [sam] })
				.filter((s) => s.factor.kind !== "this-device")
				.map((s) => s.payload);
			expect(elsewhere).toHaveLength(2);
			expect(made.vault.slots).toEqual([...findRecoverySlots(shared), person(1, elsewhere), alex]);
			expect(made.vault.entriesCiphertext).toEqual(shared.entriesCiphertext);
			for (const [password, opens] of [
				[SAM, true],
				[ALEX, true],
				[ROBIN, false],
			] as const) {
				expect((await open(made.vault, password)) !== null).toBe(opens);
			}
		}
	});

	it("wait where nobody has a second factor", async () => {
		await open(shared, SAM);
		const passwords = { ...shared, slots: [robin, await wrapPasswordSlot(crypto, "x")] };
		for (const protection of both()) {
			expect(await protection.apply(passwords, asked(true))).toEqual({ need: "factor" });
		}
	});

	it("aren't set up by a build that knows one password only", async () => {
		await open(shared, SAM);
		const meta = memoryStorage();
		const deps = { meta, crypto };
		await keepBackupSlots(deps, "v", shared, undefined, SAM);
		expect((await readBackupTwoFactor(deps, "v", shared, undefined))?.vaultHasIt).toBe(false);
		const on = { ...deps, vaultId: "v", vault: shared, password: SAM } as never;
		const refused = { reason: "several-people" };
		await expect(turnOnBackupTwoFactor(on, undefined)).rejects.toMatchObject(refused);
		await expect(addBackupFactor(on, undefined, {} as never)).rejects.toMatchObject(refused);
	});

	it("give nobody's second factor up after a restore", async () => {
		await open(shared, SAM);
		const meta = memoryStorage();
		const hlc = { wall: 1, counter: 0, node: "n" };
		const settings = { [BACKUP_TWO_FACTOR]: { hlc, value: await sealBackupSwitch(crypto, true) } };
		await noteRestored(meta, "v", shared);
		expect(await ownSlotsAgain({ meta, crypto }, "v", shared, settings, SAM)).toBeNull();
		await noteRestored(meta, "v", sams);
		expect(await ownSlotsAgain({ meta, crypto }, "v", sams, settings, SAM)).not.toBeNull();
	});
});

describe("the command-line app", () => {
	it("asks for no key file up front, and passes on one that's given", async () => {
		const asks = backupAsks(shared);
		for (const what of ["vault", "backup"] as const) {
			expect(await secondFactorFor(asks, undefined, what)).toBeUndefined();
		}
		expect(await secondFactorFor(asks, "/my.key", "vault")).toEqual(KEY_FILE);
	});

	it("unlocks with each password and saves without touching a slot", async () => {
		const storage = memoryStorage();
		const session = new VaultSession(storage, crypto);
		const { vault } = await session.create("Family", "x");
		await storage.writeVaultBlob(encodeVaultBlob(shared), vault.id);
		const slots = async () => decodeVaultBlob(await storage.readVaultBlob(vault.id)).slots;
		for (const key of [
			{ password: ROBIN },
			{ password: SAM, factor: KEY_FILE },
			{ password: ALEX, factor: KEY_FILE },
		]) {
			expect(await session.unlock(vault, key)).toBe(true);
			expect(session.entries().map((e) => e.name)).toContain(made.login.name);
			await session.add({ type: "note", name: `from ${key.password}`, note: "n" } as never);
			expect(await slots()).toEqual(shared.slots);
		}
		await expect(session.unlock(vault, { password: SAM })).rejects.toThrow(
			"Incorrect master password, or it also needs a second factor",
		);
		expect(await session.unlock(vault, { password: "none of theirs", factor: KEY_FILE })).toBe(
			false,
		);
	});
});
