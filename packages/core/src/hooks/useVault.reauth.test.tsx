/** @vitest-environment happy-dom */
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { mountVault } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import { normalizeRecoveryCode } from "../vault/recovery-code";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { browserBackend, setWebauthnBackend } from "../vault/webauthn-ceremony";
import { LEN_SLOT_ID, LEN_VERIFIER, LEN_WRAP_IV, LEN_WRAPPED_VEK } from "../vault-format";

// Handing the vault out (a .kdbx, a .bramble selection, another app) and adding a way in (a key, a
// password, biometric unlock) each ask again who is at the device: an unlocked vault left alone is
// not enough. The master password where the vault has one; a tap of one of its keys, or its
// emergency code, where it has none.

const MASTER = "master-pw";
const CODE = "ABCD-EFGH-JKMN";
/** Slot ids, so the password check can tell the master password's slot from the code's. */
const PASSWORD_SLOT = bytesToBase64(new Uint8Array(LEN_SLOT_ID).fill(1));
const RECOVERY_SLOT = bytesToBase64(new Uint8Array(LEN_SLOT_ID).fill(3));
const CRED = new Uint8Array([7, 7, 7]);
const zeros = (n: number) => new Uint8Array(n);
const vault = vi.hoisted(() => ({ passwordless: false }));
const gate = vi.hoisted(() => ({ armed: false, enable: vi.fn(async () => {}) }));

vi.mock("../vault/biometric-unlock", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault/biometric-unlock")>()),
	enableBiometricUnlock: gate.enable,
}));
// Writing a password slot is someone else's test: getting this far means the check let it through.
vi.mock("../vault/build-vault", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault/build-vault")>()),
	wrapPasswordSlot: vi.fn(async () => {
		throw new Error("got to writing the password");
	}),
}));

vi.mock("../vault-format", async (importOriginal) => {
	const real = await importOriginal<typeof import("../vault-format")>();
	const password = {
		kind: real.SLOT_KIND_PASSWORD,
		slotId: new Uint8Array(real.LEN_SLOT_ID).fill(1),
		salt: new Uint8Array(real.LEN_SALT),
		verifier: new Uint8Array(real.LEN_VERIFIER),
		wrapIv: new Uint8Array(real.LEN_WRAP_IV),
		wrappedVek: new Uint8Array(real.LEN_WRAPPED_VEK),
	};
	const key = {
		kind: real.SLOT_KIND_WEBAUTHN,
		slotId: new Uint8Array(real.LEN_SLOT_ID).fill(2),
		credentialId: new Uint8Array([7, 7, 7]),
		salt: new Uint8Array(real.LEN_HMAC_SECRET_SALT).fill(5),
		verifier: new Uint8Array(real.LEN_VERIFIER),
		wrapIv: new Uint8Array(real.LEN_WRAP_IV),
		wrappedVek: new Uint8Array(real.LEN_WRAPPED_VEK),
	};
	const recovery = {
		...password,
		kind: real.SLOT_KIND_RECOVERY,
		slotId: new Uint8Array(real.LEN_SLOT_ID).fill(3),
	};
	return {
		...real,
		decodeVaultBlob: () => ({
			slots: vault.passwordless ? [key, recovery] : [password, key, recovery],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array(0),
		}),
	};
});

afterEach(() => {
	cleanup();
	setWebauthnBackend(browserBackend);
	vault.passwordless = false;
	gate.armed = false;
	gate.enable.mockClear();
});

/** A key that answers each read with `tap` (its credential, or a stranger's), and can be added. */
function installKey(tap: Uint8Array | "refused" = CRED) {
	const get = vi.fn(async () => {
		if (tap === "refused") throw new DOMException("cancelled", "NotAllowedError");
		return { rawId: tap, prfFirst: new Uint8Array(32).fill(1), uv: true };
	});
	const create = vi.fn(async () => ({
		rawId: new Uint8Array([9]),
		prfEnabled: true,
		uv: true,
		synced: false,
	}));
	setWebauthnBackend({ create, get });
	return { get, create };
}

async function mountUnlocked() {
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }] }],
	]);
	const saveKdbx = vi.fn(async () => new Uint8Array([1]));
	const exportBytes = vi.fn(async () => true);
	const verifyPasswordSlot = vi.fn(async (i: { password: string; slotIdB64: string }) =>
		i.slotIdB64 === PASSWORD_SLOT
			? i.password === MASTER
			: i.slotIdB64 === RECOVERY_SLOT && i.password === normalizeRecoveryCode(CODE),
	);
	const sealPortableVault = vi.fn(async () => {
		throw new Error("got to sealing the file");
	});
	const exchangeExport = vi.fn(async () => {});
	const platform = {
		target: "chromium",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVault: async () => true,
			hasVaultHandle: async () => true,
			readVaultBlob: async () => new Uint8Array([1]),
			writeVaultBlob: async () => {},
		},
		crypto: {
			isLocked: async () => false,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			verifyPasswordSlot,
			saveKdbx,
			sealPortableVault,
			wrapVekWebauthn: async () => ({
				verifier: bytesToBase64(zeros(LEN_VERIFIER)),
				wrapIv: bytesToBase64(zeros(LEN_WRAP_IV)),
				wrappedVek: bytesToBase64(zeros(LEN_WRAPPED_VEK)),
			}),
			generateSlotId: async () => bytesToBase64(new Uint8Array(LEN_SLOT_ID).fill(9)),
			decryptEntries: async () => [],
			encryptWithVek: async () => ({ iv: "", ciphertext: "" }),
			decryptWithVek: async () => "{}",
			lock: async () => {},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		biometric: {
			isAvailable: async () => true,
			isEnabled: async () => gate.armed,
			disable: async () => {},
		},
		exchange: {
			exporterId: "bramble.test",
			availability: async () => ({ passkeyExtensions: [] }),
			exportToApp: exchangeExport,
		},
		shell: {
			exportBytes,
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	const mounted = mountVault(platform);
	await waitFor(() => expect(mounted.state().ready).toBe(true));
	await waitFor(() => expect(mounted.state().isLocked).toBe(false));
	return {
		...mounted,
		saveKdbx,
		exportBytes,
		verifyPasswordSlot,
		sealPortableVault,
		exchangeExport,
	};
}

describe("exporting a .kdbx", () => {
	it("writes the file once the master password checks out", async () => {
		const { actions, saveKdbx, exportBytes } = await mountUnlocked();

		await act(() => actions().exportKdbx("file-pw", { password: MASTER }));

		expect(saveKdbx).toHaveBeenCalledWith(expect.objectContaining({ password: "file-pw" }));
		expect(exportBytes).toHaveBeenCalledOnce();
	});

	it("refuses a wrong master password and writes nothing", async () => {
		const { actions, saveKdbx, exportBytes } = await mountUnlocked();

		await expect(actions().exportKdbx("file-pw", { password: "guess" })).rejects.toThrow(
			/Incorrect master password/,
		);
		expect(saveKdbx).not.toHaveBeenCalled();
		expect(exportBytes).not.toHaveBeenCalled();
	});

	it("won't take a key tap in place of the master password the vault has", async () => {
		const key = installKey();
		const { actions, saveKdbx } = await mountUnlocked();

		await expect(actions().exportKdbx("file-pw", { webauthnKey: true })).rejects.toThrow(
			/Incorrect master password/,
		);
		expect(key.get).not.toHaveBeenCalled();
		expect(saveKdbx).not.toHaveBeenCalled();
	});

	it("asks a vault with no master password for a tap of one of its keys", async () => {
		vault.passwordless = true;
		const key = installKey();
		const { actions, saveKdbx } = await mountUnlocked();

		await act(() => actions().exportKdbx("file-pw", { webauthnKey: true }));

		expect(key.get).toHaveBeenCalledOnce();
		expect(saveKdbx).toHaveBeenCalledOnce();
	});

	it("writes nothing when that tap is refused, or comes from a key the vault doesn't have", async () => {
		vault.passwordless = true;
		installKey("refused");
		const { actions, saveKdbx } = await mountUnlocked();
		await expect(actions().exportKdbx("file-pw", { webauthnKey: true })).rejects.toThrow(
			/Couldn't verify your key/,
		);

		installKey(new Uint8Array([1, 2, 3]));
		await expect(actions().exportKdbx("file-pw", { webauthnKey: true })).rejects.toThrow(
			/Couldn't verify your key/,
		);
		expect(saveKdbx).not.toHaveBeenCalled();
	});
});

describe("adding a key", () => {
	it("adds it once the master password checks out", async () => {
		const key = installKey();
		const { actions } = await mountUnlocked();

		await act(() => actions().registerWebauthnKey("Key", "securityKey", { password: MASTER }));

		expect(key.create).toHaveBeenCalledOnce();
	});

	it("refuses a wrong master password before asking the new key for anything", async () => {
		const key = installKey();
		const { actions, state } = await mountUnlocked();
		const before = state().webauthnKeys.length;

		await expect(
			actions().registerWebauthnKey("Key", "platform", { password: "guess" }),
		).rejects.toThrow(/Incorrect master password/);
		expect(key.create).not.toHaveBeenCalled();
		expect(key.get).not.toHaveBeenCalled();
		expect(state().webauthnKeys).toHaveLength(before);
	});

	it("asks a vault with no master password to tap a key it already has, then adds the new one", async () => {
		vault.passwordless = true;
		const key = installKey();
		const { actions } = await mountUnlocked();

		await act(() => actions().registerWebauthnKey("Spare", "securityKey", { webauthnKey: true }));

		// The tap that proves it's you comes before the new key is created.
		expect(key.get.mock.invocationCallOrder[0]).toBeLessThan(
			key.create.mock.invocationCallOrder[0] ?? 0,
		);
		expect(key.create).toHaveBeenCalledOnce();
	});
});

describe("a vault without a master password", () => {
	it("takes its emergency code in place of a tap, for when the keys are gone", async () => {
		vault.passwordless = true;
		const key = installKey();
		const { actions, saveKdbx } = await mountUnlocked();

		await act(() => actions().exportKdbx("file-pw", { recoveryCode: CODE }));

		expect(key.get).not.toHaveBeenCalled();
		expect(saveKdbx).toHaveBeenCalledOnce();
	});

	it("refuses a wrong emergency code", async () => {
		vault.passwordless = true;
		const key = installKey();
		const { actions, saveKdbx } = await mountUnlocked();

		await expect(
			actions().registerWebauthnKey("Spare", "securityKey", { recoveryCode: "WRONG-CODE" }),
		).rejects.toThrow(/Incorrect emergency code/);
		expect(key.create).not.toHaveBeenCalled();
		expect(saveKdbx).not.toHaveBeenCalled();
	});

	it("won't take the emergency code where the vault has a master password", async () => {
		const { actions, saveKdbx } = await mountUnlocked();

		await expect(actions().exportKdbx("file-pw", { recoveryCode: CODE })).rejects.toThrow(
			/Incorrect master password/,
		);
		expect(saveKdbx).not.toHaveBeenCalled();
	});

	// A password set here is itself a lasting way in, and the other checks would then take it.
	it("sets a master password only after a tap of one of its keys", async () => {
		vault.passwordless = true;
		const key = installKey();
		const { actions } = await mountUnlocked();

		await expect(
			actions().setMasterPassword("chosen-by-whoever", { webauthnKey: true }),
		).rejects.toThrow(/got to writing the password/);
		expect(key.get).toHaveBeenCalledOnce();
	});

	it("sets none when that tap is refused", async () => {
		vault.passwordless = true;
		installKey("refused");
		const { actions } = await mountUnlocked();

		await expect(
			actions().setMasterPassword("chosen-by-whoever", { webauthnKey: true }),
		).rejects.toThrow(/Couldn't verify your key/);
	});
});

describe("adding a key, again", () => {
	it("won't take a key tap where the vault has a master password", async () => {
		const key = installKey();
		const { actions } = await mountUnlocked();

		await expect(
			actions().registerWebauthnKey("Key", "securityKey", { webauthnKey: true }),
		).rejects.toThrow(/Incorrect master password/);
		expect(key.get).not.toHaveBeenCalled();
		expect(key.create).not.toHaveBeenCalled();
	});

	it("asks the key nothing once cancelled during the check", async () => {
		const key = installKey();
		const { actions } = await mountUnlocked();
		const cancel = new AbortController();
		cancel.abort();

		await expect(
			actions().registerWebauthnKey(
				"Key",
				"securityKey",
				{ password: MASTER },
				{ signal: cancel.signal },
			),
		).rejects.toThrow();
		expect(key.create).not.toHaveBeenCalled();
	});
});

describe("handing the vault out", () => {
	it("seals a selection only once the master password checks out", async () => {
		const { actions, sealPortableVault } = await mountUnlocked();
		const entries = [{ type: "note" as const, name: "n" }];

		await expect(
			actions().exportSelection(entries, "file-pw", { password: "guess" }),
		).rejects.toThrow(/Incorrect master password/);
		expect(sealPortableVault).not.toHaveBeenCalled();

		await expect(
			actions().exportSelection(entries, "file-pw", { password: MASTER }),
		).rejects.toThrow(/got to sealing the file/);
		expect(sealPortableVault).toHaveBeenCalledWith(
			expect.objectContaining({ password: "file-pw" }),
		);
	});

	it("sends to another app only once the master password checks out", async () => {
		const { actions, exchangeExport } = await mountUnlocked();

		await expect(actions().exportToApp({ password: "guess" })).rejects.toThrow(
			/Incorrect master password/,
		);
		expect(exchangeExport).not.toHaveBeenCalled();

		await act(async () => {
			await actions().exportToApp({ password: MASTER });
		});
		expect(exchangeExport).toHaveBeenCalledOnce();
	});
});

describe("biometric unlock", () => {
	it("is turned on only once the master password checks out", async () => {
		const { actions } = await mountUnlocked();

		await expect(actions().enableBiometric(false)).rejects.toThrow(/Incorrect master password/);
		await expect(actions().enableBiometric(false, { password: "guess" })).rejects.toThrow(
			/Incorrect master password/,
		);
		expect(gate.enable).not.toHaveBeenCalled();

		await act(() => actions().enableBiometric(false, { password: MASTER }));
		expect(gate.enable).toHaveBeenCalledOnce();
	});

	it("lets the passcode in only once the master password checks out", async () => {
		gate.armed = true;
		const { actions } = await mountUnlocked();

		await expect(actions().enableBiometric(true)).rejects.toThrow(/Incorrect master password/);
		expect(gate.enable).not.toHaveBeenCalled();
	});

	it("shuts the passcode back out without asking", async () => {
		gate.armed = true;
		const { actions } = await mountUnlocked();

		await act(() => actions().enableBiometric(false));
		expect(gate.enable).toHaveBeenCalledWith(expect.anything(), "v1", false);
	});
});
