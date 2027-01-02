import type { PortableVaultBlob, VaultCrypto } from "@core/wasm";
import { describe, expect, it, vi } from "vitest";

// Control the NativeCrypto plugin that registerPlugin() returns at import time.
const native = vi.hoisted(() => ({
	mailboxId: vi.fn(async () => ({ value: "id" })),
	mailboxSeal: vi.fn(async () => ({ value: "sealed" })),
	mailboxOpen: vi.fn(async () => ({ value: "opened" })),
	pairingPakeStart: vi.fn(async () => ({ value: "Y" })),
	pairingPakeFinish: vi.fn(async () => ({ value: "T" })),
	pairingPakeVerify: vi.fn(async () => ({ value: true })),
	shortCodeKemKeypair: vi.fn(async () => ({ value: "EK" })),
	shortCodeKemSeal: vi.fn(async () => ({ value: { kem: "C", sealed: "S" } })),
	shortCodeKemOpen: vi.fn(async () => ({ value: "full" })),
	handshakeStartInitiator: vi.fn(async (_o: object) => ({ sessionId: 3, message: "M" })),
	handshakeStartResponder: vi.fn(async (_o: object) => ({ value: 4 })),
	unwrapVekPassword: vi.fn(async (): Promise<{ value: boolean }> => ({ value: true })),
	// The outer layer's key check opens what it seals; nothing here needs real crypto.
	encryptWithVek: vi.fn(async ({ plaintext }: { plaintext: string }) => ({
		iv: "iv",
		ciphertext: plaintext,
	})),
	decryptWithVek: vi.fn(async ({ ciphertextB64 }: { ciphertextB64: string }) => ({
		value: ciphertextB64,
	})),
	isLocked: vi.fn(async (_o: object) => ({ value: false })),
	lock: vi.fn(async () => {}),
	closeVault: vi.fn(async (_o: object) => {}),
	openVaults: vi.fn(async () => ({ values: ["v1", "v2"] })),
	generateVek: vi.fn(async () => "V"),
	unlockWithVek: vi.fn(async (_o: object) => {}),
	rotateVek: vi.fn(async () => "V"),
	unwrapVekWebauthn: vi.fn(async (_o: object) => ({ value: true })),
	twoFactorUnlock: vi.fn(async (_o: object): Promise<{ value: boolean }> => ({ value: true })),
	twoFactorPasswordMatches: vi.fn(async (_o: object) => ({ value: null })),
	twoFactorRekey: vi.fn(async (_o: object) => ({ values: ["slot", null] })),
	twoFactorMake: vi.fn(async (_o: object) => ({ values: ["made"] })),
	twoFactorKeyFile: vi.fn(async (_o: object) => ({ found: "newer", keyId: "", secret: "" })),
	encryptEntries: vi.fn(async (_o: object) => ({
		values: [{ ciphertext: "c", iv: "i", wrappedDek: "w", dekIv: "d" }],
	})),
}));
vi.mock("@capacitor/core", () => ({ registerPlugin: () => native }));

const { loadNativeCrypto, nativeSyncCrypto } = await import("./native-crypto");
const { MEMO_FROM } = await import("./outer-memo");
const { UnlockWaitError } = await import("@core/adapters/crypto");

describe("native crypto: mailbox", () => {
	it("sends the mailbox calls to the native plugin by name and returns their value", async () => {
		const m = await loadNativeCrypto();
		expect(await m.mailbox_id("G")).toBe("id");
		expect(await m.mailbox_seal("G", "A", "P")).toBe("sealed");
		expect(await m.mailbox_open("G", "A", "S")).toBe("opened");
		expect(native.mailboxId).toHaveBeenCalledWith({ groupKeyB64: "G" });
		expect(native.mailboxSeal).toHaveBeenCalledWith({ groupKeyB64: "G", aad: "A", plaintext: "P" });
		expect(native.mailboxOpen).toHaveBeenCalledWith({ groupKeyB64: "G", aad: "A", sealedB64: "S" });
	});
});

describe("native crypto: entries", () => {
	it("seals a whole vault's entries in one call to the native plugin", async () => {
		const m = await loadNativeCrypto();
		expect(await m.encrypt_entries?.(["{}"])).toEqual([
			{ ciphertext: "c", iv: "i", wrappedDek: "w", dekIv: "d" },
		]);
		expect(native.encryptEntries).toHaveBeenCalledWith({ plaintextJsons: ["{}"] });
	});
});

describe("native crypto: two-factor slots", () => {
	it("sends each call to the native plugin with named arguments and returns its value", async () => {
		const m = await loadNativeCrypto();
		expect(await m.two_factor_unlock("pw", "P", "S")).toBe(true);
		expect(await m.two_factor_password_matches("pw", "P")).toBeNull();
		expect(await m.two_factor_rekey("pw", ["P", "Q"])).toEqual(["slot", null]);
		expect(await m.two_factor_key_file("text")).toEqual({ found: "newer", keyId: "", secret: "" });
		expect(native.twoFactorUnlock).toHaveBeenCalledWith({
			password: "pw",
			payloadB64: "P",
			secretB64: "S",
		});
		expect(native.twoFactorPasswordMatches).toHaveBeenCalledWith({
			password: "pw",
			payloadB64: "P",
		});
		expect(native.twoFactorRekey).toHaveBeenCalledWith({ password: "pw", payloadsB64: ["P", "Q"] });
		expect(native.twoFactorKeyFile).toHaveBeenCalledWith({ text: "text" });
		const factors = [{ factor: 3 as const, paramsB64: "I", secretB64: "S" }];
		expect(await m.two_factor_make("pw", factors)).toEqual(["made"]);
		expect(native.twoFactorMake).toHaveBeenCalledWith({ password: "pw", factors });
	});

	it("says when a slot is another one for the password just tried", async () => {
		const m = await loadNativeCrypto();
		await m.two_factor_unlock("pw", "P", "S", undefined, true);
		await m.unwrap_vek_password(
			"pw",
			"s",
			"id",
			"v",
			"wi",
			"wv",
			new Uint8Array([1]),
			undefined,
			true,
		);
		for (const call of [native.twoFactorUnlock, native.unwrapVekPassword]) {
			expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ sameTry: true }));
		}
	});

	it("says how long to wait when Android makes the next try wait", async () => {
		const m = await loadNativeCrypto();
		native.twoFactorUnlock.mockRejectedValueOnce({ code: "UNLOCK_WAIT", data: { waitMs: 30_000 } });
		await expect(m.two_factor_unlock("pw", "P", "S")).rejects.toBeInstanceOf(UnlockWaitError);
	});
});

describe("native crypto: the outer layer", () => {
	const vault = "x".repeat(MEMO_FROM);
	const vaultDecrypts = () =>
		native.decryptWithVek.mock.calls.filter(([o]) => o.ciphertextB64 === vault).length;

	it.each([
		["generate_vek", (m: VaultCrypto) => m.generate_vek()],
		["unlock_with_vek", (m: VaultCrypto) => m.unlock_with_vek("V")],
		["rotate_vek", (m: VaultCrypto) => m.rotate_vek()],
		[
			"unwrap_vek_password",
			(m: VaultCrypto) => m.unwrap_vek_password("pw", "s", "i", "v", "w", "k", new Uint8Array()),
		],
		[
			"unwrap_vek_webauthn",
			(m: VaultCrypto) => m.unwrap_vek_webauthn("h", "i", "v", "w", "k", new Uint8Array()),
		],
		["two_factor_unlock", (m: VaultCrypto) => m.two_factor_unlock("pw", "P", "S")],
	])("is decrypted again after %s, which can load another key", async (_name, load) => {
		const m = await loadNativeCrypto();
		await m.lock();
		native.decryptWithVek.mockClear();
		await m.decrypt_with_vek("iv", vault);
		await m.decrypt_with_vek("iv", vault);
		expect(vaultDecrypts()).toBe(1);
		await load(m);
		await m.decrypt_with_vek("iv", vault);
		expect(vaultDecrypts()).toBe(2);
	});

	it("is remembered for each open vault, and forgotten when that one closes", async () => {
		const m = await loadNativeCrypto();
		await m.lock();
		native.decryptWithVek.mockClear();
		for (const id of ["v1", "v2", "v1", "v2"]) await m.decrypt_with_vek("iv", vault, id);
		expect(vaultDecrypts()).toBe(2);
		await m.close_vault("v1");
		for (const id of ["v1", "v2"]) await m.decrypt_with_vek("iv", vault, id);
		expect(vaultDecrypts()).toBe(3);
		expect(native.decryptWithVek).toHaveBeenCalledWith({
			ivB64: "iv",
			ciphertextB64: vault,
			vaultId: "v2",
		});
	});
});

// A call that loses the vault's name on the way finds no key at all (core-rust keys.rs).
describe("native crypto: several vaults open", () => {
	const mv = new Uint8Array([1]);
	const calls: [string, (m: VaultCrypto) => unknown][] = [
		["isLocked", (m) => m.is_locked("v2")],
		["closeVault", (m) => m.close_vault("v2")],
		["generateVek", (m) => m.generate_vek("v2")],
		["unlockWithVek", (m) => m.unlock_with_vek("V", "v2")],
		["exportVek", (m) => m.export_vek("v2")],
		["rotateVek", (m) => m.rotate_vek("v2")],
		["wrapVekPassword", (m) => m.wrap_vek_password("pw", "s", "i", mv, "v2")],
		["unwrapVekPassword", (m) => m.unwrap_vek_password("pw", "s", "i", "v", "w", "k", mv, "v2")],
		["wrapVekWebauthn", (m) => m.wrap_vek_webauthn("h", "i", mv, "v2")],
		["unwrapVekWebauthn", (m) => m.unwrap_vek_webauthn("h", "i", "v", "w", "k", mv, "v2")],
		["twoFactorUnlock", (m) => m.two_factor_unlock("pw", "P", "S", "v2")],
		["twoFactorPasswordMatches", (m) => m.two_factor_password_matches("pw", "P", "v2")],
		["twoFactorRekey", (m) => m.two_factor_rekey("pw", ["P"], "v2")],
		["twoFactorMake", (m) => m.two_factor_make("pw", [], "v2")],
		["encryptEntry", (m) => m.encrypt_entry("{}", "v2")],
		["encryptEntries", (m) => m.encrypt_entries?.(["{}"], "v2")],
		["decryptEntry", (m) => m.decrypt_entry("c", "i", "w", "d", "v2")],
		["decryptEntries", (m) => m.decrypt_entries?.([], "v2")],
		["encryptWithVek", (m) => m.encrypt_with_vek("P", "v2")],
		["decryptWithVek", (m) => m.decrypt_with_vek("i", "c", "v2")],
		[
			"openVaultBackup",
			(m) => m.open_vault_backup?.("pw", {} as PortableVaultBlob, mv, [], [], "v2"),
		],
		["mailboxId", (m) => m.mailbox_id("G", "v2")],
		["mailboxSeal", (m) => m.mailbox_seal("G", "A", "P", "v2")],
		["mailboxOpen", (m) => m.mailbox_open("G", "A", "S", "v2")],
	];

	it.each(calls)("%s says which one it is for", async (name, run) => {
		const plugin = native as unknown as Record<string, ReturnType<typeof vi.fn>>;
		plugin[name] ??= vi.fn(async (_o: object) => ({ value: "", values: [] }));
		await run(await loadNativeCrypto());
		expect(plugin[name]).toHaveBeenLastCalledWith(expect.objectContaining({ vaultId: "v2" }));
	});

	it("covers every call that uses a vault's key", async () => {
		const m = await loadNativeCrypto();
		const none = [
			"lock",
			"open_vaults",
			"generate_salt",
			"generate_slot_id",
			"verify_password_slot",
			"verify_webauthn_slot",
			"two_factor_key_file",
			"seal_portable_vault",
			"open_portable_vault",
			"passkey_make_credential",
			"passkey_get_assertion",
			"passkey_import_pkcs8",
			"passkey_prf_eval",
			"open_kdbx4",
		];
		expect(calls).toHaveLength(Object.keys(m).length - none.length);
	});
});

describe("native crypto: pairing exchange", () => {
	it("sends the exchange to the native plugin with named arguments and returns its value", async () => {
		expect(await nativeSyncCrypto.pairing_pake_start(7, "pw", "salt", "S", true)).toBe("Y");
		expect(await nativeSyncCrypto.pairing_pake_finish(7, "peer")).toBe("T");
		expect(await nativeSyncCrypto.pairing_pake_verify(7, "tag")).toBe(true);
		expect(native.pairingPakeStart).toHaveBeenCalledWith({
			sessionId: 7,
			password: "pw",
			saltB64: "salt",
			ownStaticB64: "S",
			initiator: true,
		});
		expect(native.pairingPakeFinish).toHaveBeenCalledWith({ sessionId: 7, peerMessageB64: "peer" });
		expect(native.pairingPakeVerify).toHaveBeenCalledWith({ sessionId: 7, peerTagB64: "tag" });
	});
});

describe("native crypto: short code seal", () => {
	it("sends the seal to the native plugin with named arguments and returns its value", async () => {
		expect(await nativeSyncCrypto.short_code_kem_keypair(7)).toBe("EK");
		expect(await nativeSyncCrypto.short_code_kem_seal(8, "EK", "full")).toEqual({
			kem: "C",
			sealed: "S",
		});
		expect(await nativeSyncCrypto.short_code_kem_open(7, "C", "S")).toBe("full");
		expect(native.shortCodeKemKeypair).toHaveBeenCalledWith({ sessionId: 7 });
		expect(native.shortCodeKemSeal).toHaveBeenCalledWith({
			sessionId: 8,
			ekB64: "EK",
			plaintext: "full",
		});
		expect(native.shortCodeKemOpen).toHaveBeenCalledWith({
			sessionId: 7,
			kemB64: "C",
			sealedB64: "S",
		});
	});
});

describe("native crypto: KK start", () => {
	it("hands the plugin the pre-shared key when there is one, and no key otherwise", async () => {
		expect(await nativeSyncCrypto.handshake_start_initiator("P", "R", "K")).toEqual({
			sessionId: 3,
			message: "M",
		});
		expect(await nativeSyncCrypto.handshake_start_responder("P", "R", "K")).toBe(4);
		const withKey = { localPrivB64: "P", remotePubB64: "R", pskB64: "K" };
		expect(native.handshakeStartInitiator.mock.lastCall?.[0]).toStrictEqual(withKey);
		expect(native.handshakeStartResponder.mock.lastCall?.[0]).toStrictEqual(withKey);

		await nativeSyncCrypto.handshake_start_initiator("P", "R");
		await nativeSyncCrypto.handshake_start_responder("P", "R");
		const without = { localPrivB64: "P", remotePubB64: "R" };
		expect(native.handshakeStartInitiator.mock.lastCall?.[0]).toStrictEqual(without);
		expect(native.handshakeStartResponder.mock.lastCall?.[0]).toStrictEqual(without);
	});
});

describe("native crypto: password unwrap", () => {
	const unwrap = async () =>
		(await loadNativeCrypto()).unwrap_vek_password(
			"pw",
			"s",
			"i",
			"v",
			"w",
			"k",
			new Uint8Array([1]),
		);

	it("returns the plugin's answer", async () => {
		native.unwrapVekPassword.mockResolvedValueOnce({ value: false });
		expect(await unwrap()).toBe(false);
	});

	// Android counts wrong tries and refuses the next until a wait has passed (UnlockAttempts.kt).
	it("turns a refused try into how long to wait", async () => {
		native.unwrapVekPassword.mockRejectedValueOnce(
			Object.assign(new Error("Too many tries"), { code: "UNLOCK_WAIT", data: { waitMs: 30_000 } }),
		);
		const e = await unwrap().catch((e: unknown) => e);
		expect(e).toBeInstanceOf(UnlockWaitError);
		expect((e as InstanceType<typeof UnlockWaitError>).waitMs).toBe(30_000);
	});

	it("passes every other failure through", async () => {
		const boom = Object.assign(new Error("boom"), { code: "OTHER" });
		native.unwrapVekPassword.mockRejectedValueOnce(boom);
		await expect(unwrap()).rejects.toBe(boom);
	});
});
