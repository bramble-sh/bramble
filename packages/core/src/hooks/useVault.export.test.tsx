/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackupIncompleteError } from "../backup/archive";
import { keptSlotsKeyFor } from "../backup/two-factor";
import { type Platform, PlatformProvider } from "../context/PlatformContext";
import { clearOverrides, setOverride } from "../dev-flags";
import { mountVaultActions } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { useVaultActions, VaultProvider } from "./useVault";

afterEach(cleanup);

// exportKdbx asks for the master password again, so the vault it reads holds a password slot.
// exportVault never decodes the blob, so it is untouched by this.
vi.mock("../vault-format", async (importOriginal) => {
	const real = await importOriginal<typeof import("../vault-format")>();
	return {
		...real,
		decodeVaultBlob: () => ({
			slots: [
				{
					kind: real.SLOT_KIND_PASSWORD,
					slotId: new Uint8Array(real.LEN_SLOT_ID),
					salt: new Uint8Array(real.LEN_SALT),
					verifier: new Uint8Array(real.LEN_VERIFIER),
					wrapIv: new Uint8Array(real.LEN_WRAP_IV),
					wrappedVek: new Uint8Array(real.LEN_WRAPPED_VEK),
				},
			],
			entriesIv: new Uint8Array(12),
			entriesCiphertext: new Uint8Array(0),
		}),
	};
});
const MASTER = { password: "master-pw" };

// VaultProvider translates the errors it rejects with; an empty catalog keeps source strings.
i18n.load("en", {});
i18n.activate("en");

// hasVaultHandle=false makes the mount effect return early (no crypto/decrypt), which is all
// exportVault needs: it reads the blob straight from storage and hands it to shell.exportBytes.
type Exported = Uint8Array | { size: number; read(o: number, l: number): Promise<Uint8Array> };
function makePlatform(exportBytes?: (n: string, b: Exported, m: string) => Promise<boolean>) {
	const storage = {
		hasVaultHandle: vi.fn(async () => false),
		readVaultBlob: vi.fn(async () => new Uint8Array([1, 2, 3, 4])),
	};
	const crypto = {
		isLocked: vi.fn(async () => true),
		onExternalLock: vi.fn(() => () => {}),
		onExternalChange: vi.fn(() => () => {}),
	};
	const platform = {
		storage,
		crypto,
		autofill: { setIndex: async () => {} },
		shell: exportBytes ? { exportBytes } : {},
		clipboard: {},
	} as unknown as Platform;
	return { platform, storage };
}

function mountActions(platform: Platform) {
	let actions: ReturnType<typeof useVaultActions> | null = null;
	function Consumer() {
		actions = useVaultActions();
		return null;
	}
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<VaultProvider>
					<Consumer />
				</VaultProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
	return () => {
		if (!actions) throw new Error("actions not captured");
		return actions;
	};
}

describe("exportVault", () => {
	it("reads the vault blob and hands it to shell.exportBytes as a dated .bramble file", async () => {
		const exportBytes = vi.fn<(n: string, b: Exported, m: string) => Promise<boolean>>(
			async () => true,
		);
		const { platform, storage } = makePlatform(exportBytes);
		const getActions = mountActions(platform);
		await act(async () => {});

		let saved: boolean | undefined;
		await act(async () => {
			saved = await getActions().exportVault();
		});

		expect(saved).toBe(true);
		expect(storage.readVaultBlob).toHaveBeenCalledTimes(1);
		expect(exportBytes).toHaveBeenCalledTimes(1);
		const call = exportBytes.mock.calls[0];
		if (!call) throw new Error("exportBytes was not called");
		const [name, bytes, mime] = call;
		expect(name).toMatch(/^bramble-vault-\d{4}-\d{2}-\d{2}\.bramble$/);
		// A backup streams to the file: the platform reads it on demand rather than being handed it.
		const body = bytes as Exclude<Exported, Uint8Array>;
		expect(await body.read(0, body.size)).toEqual(new Uint8Array([1, 2, 3, 4]));
		expect(mime).toBe("application/octet-stream");
	});

	it("says when the user backed out of saving it", async () => {
		const { platform } = makePlatform(async () => false);
		const getActions = mountActions(platform);
		await act(async () => {});
		await expect(getActions().exportVault()).resolves.toBe(false);
	});

	it("rejects when the platform can't save files (no shell.exportBytes)", async () => {
		const { platform } = makePlatform(undefined);
		const getActions = mountActions(platform);
		await act(async () => {});
		await expect(getActions().exportVault()).rejects.toThrow();
	});
});

it("exports no backup without the second factor this device was told it needs", async () => {
	const exportBytes = vi.fn(async () => true);
	const platform = makeKdbxPlatform({ exportBytes });
	const kept = vi.fn(async (k: string) =>
		k === keptSlotsKeyFor("v1") ? {} : { vaults: [{ id: "v1", label: "", createdAt: 1 }] },
	);
	Object.assign(platform.storage, { getMeta: kept });
	const getActions = mountVaultActions(platform);
	await act(async () => {});
	setOverride("twoFactor", true);
	await expect(getActions().exportVault()).rejects.toThrow(BackupIncompleteError);
	clearOverrides();
	expect(exportBytes).not.toHaveBeenCalled();
});

// exportKdbx needs a saveKdbx-capable crypto adapter as well as a save mechanism; both are
// optional on the CryptoAdapter/ShellAdapter, so each absence has its own guard.
function makeKdbxPlatform(opts: {
	exportBytes?: (n: string, b: Uint8Array, m: string) => Promise<boolean>;
	saveKdbx?: (i: {
		entries: unknown[];
		password: string;
		files: unknown[];
		vaultId: string;
		name: string;
	}) => Promise<Exported & { release?: () => Promise<void> }>;
}) {
	// One registered vault, open, so it is the active one the export is scoped to.
	const storage = {
		hasVaultHandle: vi.fn(async () => true),
		readVaultBlob: vi.fn(async () => new Uint8Array([1, 2, 3, 4])),
		getMeta: vi.fn(async (k: string) =>
			k === VAULT_REGISTRY_KEY ? { vaults: [{ id: "v1", label: "", createdAt: 1 }] } : undefined,
		),
		setMeta: vi.fn(async () => {}),
	};
	const crypto = {
		isLocked: vi.fn(async () => false),
		onExternalLock: vi.fn(() => () => {}),
		onExternalChange: vi.fn(() => () => {}),
		decryptWithVek: vi.fn(async () => JSON.stringify({ entries: [], tombstones: [] })),
		decryptEntries: vi.fn(async () => []),
		verifyPasswordSlot: vi.fn(async (i: { password: string }) => i.password === MASTER.password),
		...(opts.saveKdbx ? { saveKdbx: opts.saveKdbx } : {}),
	};
	const platform = {
		storage,
		crypto,
		autofill: { setIndex: async () => {} },
		shell: opts.exportBytes ? { exportBytes: opts.exportBytes } : {},
		clipboard: {},
	} as unknown as Platform;
	return platform;
}

describe("exportKdbx", () => {
	it("saves a dated .kdbx from the file saveKdbx writes", async () => {
		const exportBytes = vi.fn<(n: string, b: Exported, m: string) => Promise<boolean>>(
			async () => true,
		);
		// Handed on as it came: a source read on demand, never assembled here.
		const release = vi.fn(async () => {});
		const written = { size: 4, read: async () => new Uint8Array([222, 173, 190, 239]), release };
		const saveKdbx = vi.fn(async () => written);
		const getActions = mountVaultActions(makeKdbxPlatform({ exportBytes, saveKdbx }));
		await act(async () => {}); // the registry loads, and its one vault is the active one

		await act(async () => {
			await getActions().exportKdbx("file-password", MASTER);
		});

		const name = expect.stringMatching(/^bramble-vault-\d{4}-\d{2}-\d{2}\.kdbx$/);
		expect(saveKdbx).toHaveBeenCalledWith({
			entries: [],
			files: [],
			password: "file-password",
			vaultId: "v1",
			name,
		});
		const call = exportBytes.mock.calls[0];
		if (!call) throw new Error("exportBytes was not called");
		expect(call[0]).toEqual(name);
		expect(call[1]).toBe(written);
		// What it left on disk goes once the file is saved.
		expect(release).toHaveBeenCalledOnce();
	});

	// The file written for a save the user backed out of is the vault under a weaker password, so
	// it goes all the same. Trying again writes a new one rather than reaching for that one.
	it("says when the save was cancelled, deletes the file anyway, and writes it afresh to retry", async () => {
		const exportBytes = vi
			.fn<(n: string, b: Exported, m: string) => Promise<boolean>>()
			.mockResolvedValueOnce(false)
			.mockResolvedValueOnce(true);
		const written: { release: () => Promise<void> }[] = [];
		const saveKdbx = vi.fn(async () => {
			const file = { size: 1, read: async () => new Uint8Array(1), release: vi.fn(async () => {}) };
			written.push(file);
			return file;
		});
		const getActions = mountVaultActions(makeKdbxPlatform({ exportBytes, saveKdbx }));
		await act(async () => {});

		const tries: boolean[] = [];
		for (let i = 0; i < 2; i++) {
			await act(async () => {
				tries.push(await getActions().exportKdbx("file-password", MASTER));
			});
		}

		expect(tries).toEqual([false, true]);
		expect(saveKdbx).toHaveBeenCalledTimes(2);
		const [cancelled, saved] = written;
		expect(exportBytes.mock.calls[0]?.[1]).toBe(cancelled);
		expect(exportBytes.mock.calls[1]?.[1]).toBe(saved);
		expect(cancelled?.release).toHaveBeenCalledOnce();
		expect(saved?.release).toHaveBeenCalledOnce();
	});

	it("rejects without a save mechanism, before asking for any crypto", async () => {
		const saveKdbx = vi.fn(async (): Promise<Exported> => new Uint8Array(0));
		const getActions = mountActions(makeKdbxPlatform({ saveKdbx }));

		await expect(getActions().exportKdbx("pw", MASTER)).rejects.toThrow(/Export isn't available/);
		expect(saveKdbx).not.toHaveBeenCalled();
	});

	it("rejects where the crypto adapter can't write a .kdbx", async () => {
		const getActions = mountActions(makeKdbxPlatform({ exportBytes: async () => true }));

		await expect(getActions().exportKdbx("pw", MASTER)).rejects.toThrow(
			/KDBX export isn't available/,
		);
	});

	it("rejects an empty password rather than writing an unopenable file", async () => {
		const saveKdbx = vi.fn(async (): Promise<Exported> => new Uint8Array(0));
		const getActions = mountActions(makeKdbxPlatform({ exportBytes: async () => true, saveKdbx }));

		await expect(getActions().exportKdbx("", MASTER)).rejects.toThrow(/Choose a password/);
		expect(saveKdbx).not.toHaveBeenCalled();
	});
});
