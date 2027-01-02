import { describe, expect, it, vi } from "vitest";
import type { VaultCrypto } from "../wasm";
import { buildCryptoAdapter } from "./crypto-wasm";

// A fake wasm module: each method records its args and returns a marker so we can
// assert the adapter maps method -> wasm call with the right positional args. Stays
// strongly typed (a record of vi mocks) so `.mock` is visible; cast to VaultCrypto
// only when handing it to buildCryptoAdapter.
function fakeWasm() {
	return {
		is_locked: vi.fn((_vault?: string) => false),
		lock: vi.fn(),
		close_vault: vi.fn(),
		open_vaults: vi.fn((): string[] => []),
		generate_vek: vi.fn(() => "vek"),
		unlock_with_vek: vi.fn(),
		export_vek: vi.fn(() => "exported"),
		rotate_vek: vi.fn(() => "rotated"),
		generate_salt: vi.fn(() => "salt"),
		generate_slot_id: vi.fn(() => "slot"),
		wrap_vek_password: vi.fn(() => ({ verifier: "v", wrapIv: "wi", wrappedVek: "wv" })),
		unwrap_vek_password: vi.fn(() => true),
		verify_password_slot: vi.fn(() => true),
		wrap_vek_webauthn: vi.fn(() => ({ verifier: "v", wrapIv: "wi", wrappedVek: "wv" })),
		unwrap_vek_webauthn: vi.fn(() => true),
		verify_webauthn_slot: vi.fn(() => true),
		two_factor_unlock: vi.fn(() => true),
		two_factor_password_matches: vi.fn((): boolean | undefined => undefined),
		two_factor_rekey: vi.fn(() => ["slot", null]),
		two_factor_make: vi.fn(() => ["made"]),
		two_factor_key_file: vi.fn(() => ({ found: "ok", keyId: "K7QM", secret: "s" })),
		encrypt_entry: vi.fn(() => ({ ciphertext: "c", iv: "i", wrappedDek: "wd", dekIv: "di" })),
		decrypt_entry: vi.fn(() => "plain"),
		encrypt_with_vek: vi.fn(() => ({ iv: "i", ciphertext: "c" })),
		decrypt_with_vek: vi.fn(() => "plain"),
		mailbox_id: vi.fn(() => "id"),
		mailbox_seal: vi.fn(() => "sealed"),
		mailbox_open: vi.fn(() => "opened"),
		passkey_make_credential: vi.fn(() => ({
			credentialId: "cid",
			publicKeyCose: "pk",
			privateKey: "sk",
			attestationObject: "att",
			authenticatorData: "ad",
			publicKey: "spki",
			prf: { credWithUV: "uv", credWithoutUV: "nouv" },
		})),
		passkey_import_pkcs8: vi.fn(() => ({ privateKey: "sk", publicKeyCose: "pk" })),
		passkey_get_assertion: vi.fn(() => ({ authenticatorData: "ad", signature: "sig" })),
		passkey_prf_eval: vi.fn(() => ({ first: "b3V0" })),
		open_kdbx4: vi.fn((_file: Uint8Array, _password: string, _keyfile?: Uint8Array) => ({
			entries: [{ strings: [], binaries: [{ name: "scan.pdf", index: 0 }] }],
			attachments: [new Uint8Array([7, 8, 9])],
		})),
	};
}

/** The vault an adapter bound to none names. */
const none = undefined;

const asWasm = (w: ReturnType<typeof fakeWasm>) => async () => w as unknown as VaultCrypto;

describe("buildCryptoAdapter", () => {
	const magicVersion = new Uint8Array([1, 0]);

	it("hands the core a two-factor slot whole, and says when it opened the vault", async () => {
		const wasm = fakeWasm();
		const onUnlocked = vi.fn();
		const a = buildCryptoAdapter(asWasm(wasm), { onUnlocked });
		const slot = { password: "pw", payloadB64: "P", secretB64: "S" };
		expect(await a.unwrapVekTwoFactor(slot)).toBe(true);
		expect(wasm.two_factor_unlock).toHaveBeenCalledWith("pw", "P", "S", none, undefined);
		expect(onUnlocked).toHaveBeenCalledTimes(1);

		wasm.two_factor_unlock.mockReturnValueOnce(false);
		expect(await a.unwrapVekTwoFactor(slot)).toBe(false);
		expect(onUnlocked).toHaveBeenCalledTimes(1);
	});

	it("maps the calls an open vault makes on its two-factor slots", async () => {
		const wasm = fakeWasm();
		const a = buildCryptoAdapter(asWasm(wasm));
		expect(await a.verifyTwoFactorPassword("pw", "P")).toBeNull();
		wasm.two_factor_password_matches.mockReturnValueOnce(false);
		expect(await a.verifyTwoFactorPassword("pw", "P")).toBe(false);
		expect(wasm.two_factor_password_matches).toHaveBeenCalledWith("pw", "P", none);
		expect(await a.rewrapTwoFactorSlots("new", ["P", "Q"])).toEqual(["slot", null]);
		expect(wasm.two_factor_rekey).toHaveBeenCalledWith("new", ["P", "Q"], none);
		const factor = { factor: 3 as const, paramsB64: "I", secretB64: "S" };
		expect(await a.makeTwoFactorSlots("pw", [factor])).toEqual(["made"]);
		expect(wasm.two_factor_make).toHaveBeenCalledWith("pw", [factor], none);
		expect(await a.readKeyFile("text")).toEqual({ found: "ok", keyId: "K7QM", secret: "s" });
	});

	it("maps the mailbox calls to the core positionally", async () => {
		const wasm = fakeWasm();
		const a = buildCryptoAdapter(asWasm(wasm));
		expect(await a.mailboxId!("G")).toBe("id");
		expect(await a.mailboxSeal!("G", "AAD", "plain")).toBe("sealed");
		expect(await a.mailboxOpen!("G", "AAD", "SEALED")).toBe("opened");
		expect(wasm.mailbox_id).toHaveBeenCalledWith("G", none);
		expect(wasm.mailbox_seal).toHaveBeenCalledWith("G", "AAD", "plain", none);
		expect(wasm.mailbox_open).toHaveBeenCalledWith("G", "AAD", "SEALED", none);
	});

	// The UI holds this adapter. Pairing, the one thing that needs the raw key, goes to the
	// platform's own crypto for it.
	it("has no call that returns the vault key", () => {
		expect("exportVek" in buildCryptoAdapter(asWasm(fakeWasm()))).toBe(false);
	});

	it("maps each method onto the wasm call with positional args", async () => {
		const wasm = fakeWasm();
		const a = buildCryptoAdapter(asWasm(wasm));

		expect(await a.generateVek()).toBeUndefined();
		expect(wasm.generate_vek).toHaveBeenCalledOnce();
		expect(await a.rotateVek()).toBeUndefined();
		expect(wasm.rotate_vek).toHaveBeenCalledOnce();
		expect(await a.isLocked()).toBe(false);
		await a.unlockWithVek("v");
		expect(wasm.unlock_with_vek).toHaveBeenCalledWith("v", none);

		await a.wrapVekPassword({ password: "p", saltB64: "s", slotIdB64: "id", magicVersion });
		expect(wasm.wrap_vek_password).toHaveBeenCalledWith("p", "s", "id", magicVersion, none);

		await a.unwrapVekPassword({
			password: "p",
			saltB64: "s",
			slotIdB64: "id",
			verifierB64: "ver",
			wrapIvB64: "wi",
			wrappedVekB64: "wv",
			magicVersion,
		});
		expect(wasm.unwrap_vek_password).toHaveBeenCalledWith(
			"p",
			"s",
			"id",
			"ver",
			"wi",
			"wv",
			magicVersion,
			none,
			undefined,
		);

		await a.decryptEntry({ ciphertext: "c", iv: "i", wrappedDek: "wd", dekIv: "di" });
		expect(wasm.decrypt_entry).toHaveBeenCalledWith("c", "i", "wd", "di", none);
		await a.decryptWithVek("iv", "ct");
		expect(wasm.decrypt_with_vek).toHaveBeenCalledWith("iv", "ct", none);

		await a.passkeyMakeCredential("github.com", true);
		expect(wasm.passkey_make_credential).toHaveBeenCalledWith("github.com", true);
		await a.passkeyImportPkcs8("pkcs8");
		expect(wasm.passkey_import_pkcs8).toHaveBeenCalledWith("pkcs8");
		await a.passkeyGetAssertion("github.com", "sk", -7, "hash", false);
		expect(wasm.passkey_get_assertion).toHaveBeenCalledWith("github.com", "sk", -7, "hash", false);
	});

	it("maps passkeyPrfEval to the core positionally, with no second input", async () => {
		const wasm = fakeWasm();
		const a = buildCryptoAdapter(asWasm(wasm));
		expect(await a.passkeyPrfEval("c2Vj", "Zmlyc3Q=")).toEqual({ first: "b3V0" });
		expect(wasm.passkey_prf_eval).toHaveBeenCalledWith("c2Vj", "Zmlyc3Q=", undefined);
	});

	it("encryptEntries falls back to a per-entry loop when the module has no batch", async () => {
		const wasm = fakeWasm(); // no encrypt_entries (wasm module)
		const a = buildCryptoAdapter(asWasm(wasm));
		const sealed = { ciphertext: "c", iv: "i", wrappedDek: "wd", dekIv: "di" };
		expect(await a.encryptEntries?.(["p1", "p2"])).toEqual([sealed, sealed]);
		expect(wasm.encrypt_entry).toHaveBeenCalledTimes(2);
	});

	it("encryptEntries uses the module batch (one call) when present", async () => {
		const sealed = [
			{ ciphertext: "c1", iv: "i1", wrappedDek: "w1", dekIv: "d1" },
			{ ciphertext: "c2", iv: "i2", wrappedDek: "w2", dekIv: "d2" },
		];
		const wasm = { ...fakeWasm(), encrypt_entries: vi.fn(() => sealed) };
		const a = buildCryptoAdapter(asWasm(wasm));
		expect(await a.encryptEntries?.(["p1", "p2"])).toEqual(sealed);
		expect(wasm.encrypt_entries).toHaveBeenCalledTimes(1);
		expect(wasm.encrypt_entries).toHaveBeenCalledWith(["p1", "p2"], none);
		expect(wasm.encrypt_entry).not.toHaveBeenCalled();
	});

	it("decryptEntries falls back to a per-entry loop when the module has no batch", async () => {
		const wasm = fakeWasm(); // no decrypt_entries (wasm module)
		const a = buildCryptoAdapter(asWasm(wasm));
		const entries = [
			{ ciphertext: "c1", iv: "i1", wrappedDek: "w1", dekIv: "d1" },
			{ ciphertext: "c2", iv: "i2", wrappedDek: "w2", dekIv: "d2" },
		];
		expect(await a.decryptEntries(entries)).toEqual(["plain", "plain"]);
		expect(wasm.decrypt_entry).toHaveBeenCalledTimes(2);
	});

	it("decryptEntries uses the module batch (one call) when present", async () => {
		const wasm = { ...fakeWasm(), decrypt_entries: vi.fn(() => ["a", "b"]) };
		const a = buildCryptoAdapter(asWasm(wasm));
		const entries = [
			{ ciphertext: "c1", iv: "i1", wrappedDek: "w1", dekIv: "d1" },
			{ ciphertext: "c2", iv: "i2", wrappedDek: "w2", dekIv: "d2" },
		];
		expect(await a.decryptEntries(entries)).toEqual(["a", "b"]);
		expect(wasm.decrypt_entries).toHaveBeenCalledTimes(1);
		expect(wasm.decrypt_entries).toHaveBeenCalledWith(entries, none);
		// The batch path must not also fall back to the per-entry call.
		expect(wasm.decrypt_entry).not.toHaveBeenCalled();
	});

	it("hands openKdbx's bytes to the core and its attachments on as Blobs", async () => {
		const wasm = fakeWasm();
		const a = buildCryptoAdapter(asWasm(wasm));
		const opened = await a.openKdbx({
			file: new Uint8Array([0, 0, 0]),
			password: "pw",
			keyfile: new Uint8Array([1, 2, 3]),
		});
		expect(opened.attachments).toHaveLength(1);
		expect(opened.attachments[0]?.size).toBe(3);
		const source = opened.attachments[0]?.source;
		if (source?.kind !== "blob") throw new Error("expected a Blob source");
		expect(new Uint8Array(await source.blob.arrayBuffer())).toEqual(new Uint8Array([7, 8, 9]));
		const call = wasm.open_kdbx4.mock.calls[0];
		if (!call) throw new Error("open_kdbx4 was not called");
		const [file, password, keyfile] = call;
		expect(file).toBeInstanceOf(Uint8Array);
		expect(password).toBe("pw");
		expect(keyfile).toBeInstanceOf(Uint8Array);
	});

	it("fires onUnlocked on unlock paths and onLocked on lock", async () => {
		const onUnlocked = vi.fn();
		const onLocked = vi.fn();
		const wasm = fakeWasm();
		const a = buildCryptoAdapter(asWasm(wasm), { onUnlocked, onLocked });

		await a.generateVek();
		await a.unlockWithVek("v");
		await a.unwrapVekPassword({
			password: "p",
			saltB64: "s",
			slotIdB64: "id",
			verifierB64: "ver",
			wrapIvB64: "wi",
			wrappedVekB64: "wv",
			magicVersion,
		});
		expect(onUnlocked).toHaveBeenCalledTimes(3);

		await a.lock();
		expect(onLocked).toHaveBeenCalledTimes(1);
	});

	it("does NOT fire onUnlocked when an unwrap fails (wrong password)", async () => {
		const onUnlocked = vi.fn();
		const wasm = fakeWasm();
		wasm.unwrap_vek_password = vi.fn(() => false);
		const a = buildCryptoAdapter(asWasm(wasm), { onUnlocked });
		const ok = await a.unwrapVekPassword({
			password: "wrong",
			saltB64: "s",
			slotIdB64: "id",
			verifierB64: "ver",
			wrapIvB64: "wi",
			wrappedVekB64: "wv",
			magicVersion,
		});
		expect(ok).toBe(false);
		expect(onUnlocked).not.toHaveBeenCalled();
	});

	it("verify* does not load the VEK, so it never fires onUnlocked", async () => {
		const onUnlocked = vi.fn();
		const wasm = fakeWasm();
		const a = buildCryptoAdapter(asWasm(wasm), { onUnlocked });
		await a.verifyPasswordSlot({
			password: "p",
			saltB64: "s",
			slotIdB64: "id",
			verifierB64: "ver",
			magicVersion,
		});
		expect(onUnlocked).not.toHaveBeenCalled();
	});
});

describe("an adapter bound to one vault", () => {
	const magicVersion = new Uint8Array([1, 0]);
	const slot = {
		saltB64: "s",
		slotIdB64: "id",
		verifierB64: "ver",
		wrapIvB64: "wi",
		wrappedVekB64: "wv",
		magicVersion,
	};
	const sealed = { ciphertext: "c", iv: "i", wrappedDek: "wd", dekIv: "di" };

	// A call that names no vault finds the core locked, or worse: another vault's key.
	it("names its vault in every call that uses a key", async () => {
		const wasm = {
			...fakeWasm(),
			encrypt_entries: vi.fn(() => [sealed]),
			decrypt_entries: vi.fn(() => ["plain"]),
			open_vault_backup: vi.fn(() => undefined),
		};
		const a = buildCryptoAdapter(asWasm(wasm)).withVault?.("v1");
		if (!a) throw new Error("the adapter binds to no vault");
		await a.generateVek();
		await a.unlockWithVek("v");
		await a.rotateVek();
		await a.isLocked();
		await a.wrapVekPassword({ password: "p", saltB64: "s", slotIdB64: "id", magicVersion });
		await a.unwrapVekPassword({ password: "p", ...slot });
		await a.wrapVekWebauthn({ hmacSecretB64: "h", slotIdB64: "id", magicVersion });
		await a.unwrapVekWebauthn({ hmacSecretB64: "h", ...slot });
		await a.unwrapVekTwoFactor({ password: "p", payloadB64: "P", secretB64: "S" });
		await a.verifyTwoFactorPassword("p", "P");
		await a.rewrapTwoFactorSlots("p", ["P"]);
		await a.makeTwoFactorSlots("p", []);
		await a.encryptEntry("{}");
		await a.encryptEntries?.(["{}"]);
		await a.decryptEntry(sealed);
		await a.decryptEntries([sealed]);
		await a.encryptWithVek("t");
		await a.decryptWithVek("i", "c");
		await a.mailboxId?.("G");
		await a.mailboxSeal?.("G", "A", "p");
		await a.mailboxOpen?.("G", "A", "s");
		await a.openVaultBackup?.({
			password: "p",
			file: { ...slot, slotId: "id" } as never,
			magicVersion,
			entries: [],
			files: [],
		});
		const calls = [
			wasm.generate_vek,
			wasm.unlock_with_vek,
			wasm.rotate_vek,
			wasm.is_locked,
			wasm.wrap_vek_password,
			wasm.unwrap_vek_password,
			wasm.wrap_vek_webauthn,
			wasm.unwrap_vek_webauthn,
			wasm.two_factor_unlock,
			wasm.two_factor_password_matches,
			wasm.two_factor_rekey,
			wasm.two_factor_make,
			wasm.encrypt_entry,
			wasm.encrypt_entries,
			wasm.decrypt_entry,
			wasm.decrypt_entries,
			wasm.encrypt_with_vek,
			wasm.decrypt_with_vek,
			wasm.mailbox_id,
			wasm.mailbox_seal,
			wasm.mailbox_open,
			wasm.open_vault_backup,
		];
		for (const [i, call] of calls.entries()) {
			expect(call, `call ${i}`).toHaveBeenCalledOnce();
			expect(call.mock.calls[0], `call ${i}`).toContain("v1");
		}
	});

	it("says which vault opened, and closes only that one", async () => {
		const onUnlocked = vi.fn();
		const onLocked = vi.fn();
		const wasm = fakeWasm();
		const a = buildCryptoAdapter(asWasm(wasm), { onUnlocked, onLocked });
		// The unbound one has no vault of its own to close: lock() closes them all.
		expect(a.closeVault).toBeUndefined();
		const one = a.withVault?.("v1");
		await one?.unlockWithVek("v");
		expect(onUnlocked).toHaveBeenCalledExactlyOnceWith("v1");

		wasm.open_vaults.mockReturnValueOnce(["v2"]);
		await one?.closeVault?.();
		expect(wasm.close_vault).toHaveBeenLastCalledWith("v1");
		expect(onLocked).toHaveBeenLastCalledWith("v1", true);
		await a.withVault?.("v2").closeVault?.();
		expect(onLocked).toHaveBeenLastCalledWith("v2", false);
		expect(wasm.lock).not.toHaveBeenCalled();
	});

	it("hears of its own vault only, and the unbound one of any", async () => {
		const wasm = fakeWasm();
		wasm.is_locked.mockImplementation((vault) => vault !== "v1");
		wasm.open_vaults.mockReturnValue(["v1"]);
		const heard = {
			onExternalLock: vi.fn(() => () => {}),
			onExternalChange: vi.fn(() => () => {}),
		};
		const a = buildCryptoAdapter(asWasm(wasm), heard);
		expect(await a.withVault?.("v1").isLocked()).toBe(false);
		expect(await a.withVault?.("v2").isLocked()).toBe(true);
		expect(await a.isLocked()).toBe(false);
		wasm.open_vaults.mockReturnValue([]);
		expect(await a.isLocked()).toBe(true);

		const cb = () => {};
		a.withVault?.("v1").onExternalLock(cb);
		a.withVault?.("v1").onExternalChange(cb);
		a.onExternalLock(cb);
		expect(heard.onExternalLock.mock.calls).toEqual([
			[cb, "v1"],
			[cb, undefined],
		]);
		expect(heard.onExternalChange.mock.calls).toEqual([[cb, "v1"]]);
	});
});
