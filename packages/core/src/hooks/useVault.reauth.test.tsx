/** @vitest-environment happy-dom */
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { mountVault } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { browserBackend, setWebauthnBackend } from "../vault/webauthn-ceremony";
import { LEN_SLOT_ID, LEN_VERIFIER, LEN_WRAP_IV, LEN_WRAPPED_VEK } from "../vault-format";

// Exporting a .kdbx and adding a key each ask again who is at the device: an unlocked vault left
// alone is not enough. The master password where the vault has one; a tap of one of its keys
// where it has none.

const MASTER = "master-pw";
const CRED = new Uint8Array([7, 7, 7]);
const zeros = (n: number) => new Uint8Array(n);
const vault = vi.hoisted(() => ({ passwordless: false }));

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
	return {
		...real,
		decodeVaultBlob: () => ({
			slots: vault.passwordless ? [key] : [password, key],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array(0),
		}),
	};
});

afterEach(() => {
	cleanup();
	setWebauthnBackend(browserBackend);
	vault.passwordless = false;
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
	const exportBytes = vi.fn(async () => {});
	const verifyPasswordSlot = vi.fn(async (i: { password: string }) => i.password === MASTER);
	const platform = {
		target: "chromium",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVault: async () => true,
			readVaultBlob: async () => new Uint8Array([1]),
			writeVaultBlob: async () => {},
		},
		crypto: {
			isLocked: async () => false,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			verifyPasswordSlot,
			saveKdbx,
			wrapVekWebauthn: async () => ({
				verifier: bytesToBase64(zeros(LEN_VERIFIER)),
				wrapIv: bytesToBase64(zeros(LEN_WRAP_IV)),
				wrappedVek: bytesToBase64(zeros(LEN_WRAPPED_VEK)),
			}),
			generateSlotId: async () => bytesToBase64(new Uint8Array(LEN_SLOT_ID).fill(9)),
			decryptEntries: async () => [],
			lock: async () => {},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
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
	return { ...mounted, saveKdbx, exportBytes, verifyPasswordSlot };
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

		await expect(
			actions().registerWebauthnKey("Key", "platform", { password: "guess" }),
		).rejects.toThrow(/Incorrect master password/);
		expect(key.create).not.toHaveBeenCalled();
		expect(key.get).not.toHaveBeenCalled();
		expect(state().webauthnKeys).toHaveLength(0);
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
