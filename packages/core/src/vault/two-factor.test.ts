// Which key is asked for, and how. What the slots open with is tested against the real crypto:
// clients/cli/src/session/two-factor.integration.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeVaultCrypto } from "../test/fake-vault-crypto";
import {
	fill,
	passwordSlot,
	personSlot,
	securityKeySlot,
	testVaultBlob,
	twoFactorSlot,
} from "../test/vault-fixtures";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { SLOT_KIND_TWO_FACTOR, type Slot, type VaultBlob } from "../vault-format";
import { OLD_UNLOCK_RP_ID, UNLOCK_RP_ID } from "./reserved-rp";
import {
	hasTriedWayIn,
	removePasswordSlot,
	takesLoneKeys,
	upsertPasswordSlot,
} from "./slot-policy";
import {
	everySlotOpens,
	masterPasswordId,
	secondFactorsOf,
	slotsForNewPassword,
	withSecondFactor,
} from "./two-factor";
import {
	type BackendGetResult,
	browserBackend,
	setWebauthnBackend,
	setWebauthnRpId,
} from "./webauthn-ceremony";

const vault = (...slots: Slot[]): VaultBlob => ({ ...testVaultBlob(), slots });
const crypto = { readKeyFile: vi.fn() };
const secret = (n: number) => fill(32, n);

const get = vi.fn();
const answer = (credential: string, prf: number, uv = true): BackendGetResult => ({
	rawId: new TextEncoder().encode(credential),
	prfFirst: secret(prf),
	uv,
});

beforeEach(() => {
	get.mockReset();
	setWebauthnRpId(UNLOCK_RP_ID);
	setWebauthnBackend({ create: vi.fn(), get });
});
afterEach(() => {
	setWebauthnRpId(undefined);
	setWebauthnBackend(browserBackend);
});

/** Opens with the one secret, as the core would. */
const opensWith = (prf: number) =>
	vi.fn(async ({ secretB64 }: { secretB64: string }) =>
		secretB64 === bytesToBase64(secret(prf)) ? true : null,
	);
const tap = (blob: VaultBlob, open: ReturnType<typeof opensWith>) =>
	withSecondFactor(crypto, blob, { kind: "security-key" }, open);

describe("asking for a security key", () => {
	it("offers every key in one prompt and opens the slot of the one that answered", async () => {
		get.mockResolvedValue(answer("bbb", 2));
		const open = opensWith(2);
		const blob = vault(securityKeySlot("aaa"), securityKeySlot("bbb"));
		const got = await tap(blob, open);
		expect(got!.slot.factor).toMatchObject({ credentialId: new TextEncoder().encode("bbb") });
		expect(get).toHaveBeenCalledTimes(1);
		expect(get.mock.calls[0]![0].allow).toHaveLength(2);
		expect(open).toHaveBeenCalledTimes(1);
	});

	it.each([
		["required", 1, 1],
		["discouraged", 0, 0],
		["preferred", 0, 1],
	])("asks for the PIN as the keys were added: %s", async (wanted, a, b) => {
		get.mockResolvedValue(answer("aaa", 1, a === 1));
		await tap(
			vault(securityKeySlot("aaa", { flags: a }), securityKeySlot("bbb", { flags: b })),
			opensWith(1),
		);
		expect(get.mock.calls[0]![0].userVerification).toBe(wanted);
	});

	it("asks the key alone when it answered the other way", async () => {
		get.mockResolvedValueOnce(answer("bbb", 9, false)).mockResolvedValueOnce(answer("bbb", 2));
		const blob = vault(securityKeySlot("aaa", { flags: 0 }), securityKeySlot("bbb"));
		expect(await tap(blob, opensWith(2))).not.toBeNull();
		expect(get).toHaveBeenCalledTimes(2);
		expect(get.mock.calls[1]![0]).toMatchObject({ userVerification: "required" });
		expect(get.mock.calls[1]![0].allow).toHaveLength(1);
	});

	it("asks the key alone when it may have been given another key's salt", async () => {
		get.mockResolvedValueOnce(answer("bbb", 9)).mockResolvedValueOnce(answer("bbb", 2));
		const blob = vault(securityKeySlot("aaa"), securityKeySlot("bbb", { prfSalt: 0x60 }));
		expect(await tap(blob, opensWith(2))).not.toBeNull();
		expect(get).toHaveBeenCalledTimes(2);
	});

	it("asks once when every key has the same salt, so a wrong password costs one tap", async () => {
		get.mockResolvedValue(answer("bbb", 9));
		expect(
			await tap(vault(securityKeySlot("aaa"), securityKeySlot("bbb")), opensWith(2)),
		).toBeNull();
		expect(get).toHaveBeenCalledTimes(1);
	});

	it("asks under the shared site first, then the browser's own", async () => {
		get
			.mockRejectedValueOnce(new DOMException("", "NotAllowedError"))
			.mockResolvedValueOnce(answer("aaa", 1));
		const blob = vault(securityKeySlot("aaa", { rpId: "" }), securityKeySlot("bbb"));
		await tap(blob, opensWith(1));
		expect(get.mock.calls.map(([o]) => o.rpId)).toEqual(["bramble.sh", undefined]);
	});

	it("asks for keys of both ages, each under its own site", async () => {
		get
			.mockRejectedValueOnce(new DOMException("", "NotAllowedError"))
			.mockResolvedValueOnce(answer("bbb", 2));
		const newer = securityKeySlot("aaa", { rpId: UNLOCK_RP_ID });
		await tap(vault(securityKeySlot("bbb"), newer), opensWith(2));
		expect(get.mock.calls.map(([o]) => o.rpId)).toEqual([UNLOCK_RP_ID, OLD_UNLOCK_RP_ID]);
	});

	it("never asks under a site the file names", async () => {
		const blob = vault(securityKeySlot("aaa", { rpId: "example.com" }));
		expect(secondFactorsOf(blob)).toEqual({ keyFile: false, securityKey: false });
		await expect(tap(blob, opensWith(1))).rejects.toMatchObject({ reason: "other-key" });
		expect(get).not.toHaveBeenCalled();
	});
});

describe("a two-factor slot among the other ways in", () => {
	const keyFile = twoFactorSlot(3, new TextEncoder().encode("K7QM"));
	const newer = { ...keyFile, payload: Uint8Array.from([3, ...keyFile.payload.slice(1)]) };

	it("is one, though not one known to work on this device", () => {
		expect(removePasswordSlot(vault(passwordSlot(), keyFile)).slots).toEqual([keyFile]);
		expect(() => removePasswordSlot(vault(passwordSlot(), newer))).toThrow(/Can't disable/);
		expect(hasTriedWayIn(vault(keyFile), {}, bytesToBase64)).toBe(false);
	});

	it("keeps lone keys out", () => {
		expect(takesLoneKeys(vault(passwordSlot()))).toBe(true);
		expect(takesLoneKeys(vault(passwordSlot(), keyFile))).toBe(false);
	});
});

describe("a vault several people's passwords open", () => {
	const key = securityKeySlot("aaa");
	const robin = { ...passwordSlot(), slotId: fill(16, 0x90) };

	it("asks for a key two people have once, and tries it for both", async () => {
		get.mockResolvedValue(answer("aaa", 1));
		const theirs = securityKeySlot("aaa");
		theirs.payload[19] = 0x99;
		const tries: { sameTry: boolean; payloadB64: string }[] = [];
		const got = await withSecondFactor(
			crypto,
			vault(personSlot(1, key), personSlot(2, theirs)),
			{ kind: "security-key" },
			async ({ payloadB64 }, { sameTry }) => {
				tries.push({ sameTry, payloadB64 });
				return payloadB64 === bytesToBase64(theirs.payload) ? true : null;
			},
		);
		expect(got!.slot.payload).toEqual(theirs.payload);
		expect(get).toHaveBeenCalledTimes(1);
		expect(get.mock.calls[0]![0].allow).toHaveLength(1);
		expect(tries).toEqual([
			{ sameTry: false, payloadB64: bytesToBase64(key.payload) },
			{ sameTry: true, payloadB64: bytesToBase64(theirs.payload) },
		]);
	});

	it("has no one password to go by, and keeps every one of them", () => {
		for (const blob of [vault(passwordSlot(), robin), vault(personSlot(1, key), robin)]) {
			expect(masterPasswordId(blob)).toBeUndefined();
			expect(() => upsertPasswordSlot(blob, passwordSlot())).toThrow(/more than one/);
			expect(() => removePasswordSlot(blob)).toThrow(/more than one/);
		}
		expect(masterPasswordId(vault(passwordSlot()))).toBeDefined();
	});

	it("asks for nothing more where every password opens it alone", () => {
		expect(secondFactorsOf(vault(passwordSlot(), robin))).toBeNull();
	});
});

describe("whether every slot opens the file it goes into", () => {
	const NEW = "a new password";
	/** A vault with something sealed under the key loaded now. */
	async function sealedVault(...slots: Slot[]) {
		const crypto = fakeVaultCrypto();
		await crypto.generateVek();
		const { iv, ciphertext } = await crypto.encryptWithVek("{}");
		const blob: VaultBlob = {
			slots,
			entriesIv: base64ToBytes(iv),
			entriesCiphertext: base64ToBytes(ciphertext),
		};
		return { crypto, blob };
	}

	it("doesn't take a password's slot for one because its verifier matches", async () => {
		const { crypto, blob } = await sealedVault(passwordSlot());
		const slots = await slotsForNewPassword(crypto, blob, NEW);
		expect(await everySlotOpens(crypto, slots.apply(blob), NEW)).toBe(true);
		expect(await everySlotOpens(crypto, slots.apply(blob), "another password")).toBe(false);

		await crypto.rotateVek();
		const made = await slotsForNewPassword(crypto, blob, NEW);
		expect(await everySlotOpens(crypto, made.apply(blob), NEW)).toBe(false);
	});

	it("goes by the file, whatever key is loaded by then", async () => {
		const { crypto, blob } = await sealedVault(passwordSlot());
		const slots = await slotsForNewPassword(crypto, blob, NEW);
		await crypto.rotateVek();
		expect(await everySlotOpens(crypto, slots.apply(blob), NEW)).toBe(true);
	});

	it("holds one with a second factor to the loaded key, which has to be the file's", async () => {
		const { crypto, blob } = await sealedVault();
		const factor = { factor: 3 as const, paramsB64: "", secretB64: "" };
		const [payload] = await crypto.makeTwoFactorSlots(NEW, [factor]);
		const both: Slot = { kind: SLOT_KIND_TWO_FACTOR, payload: base64ToBytes(payload!) };
		expect(await everySlotOpens(crypto, { ...blob, slots: [both] }, NEW)).toBe(true);

		await crypto.rotateVek();
		const [other] = await crypto.makeTwoFactorSlots(NEW, [factor]);
		both.payload = base64ToBytes(other!);
		expect(await everySlotOpens(crypto, { ...blob, slots: [both] }, NEW)).toBe(false);
	});

	it("goes by the verifier in a vault that never held an entry", async () => {
		const { crypto } = await sealedVault();
		const empty = vault(passwordSlot());
		const slots = await slotsForNewPassword(crypto, empty, NEW);
		expect(await everySlotOpens(crypto, slots.apply(empty), NEW)).toBe(true);
	});
});
