/** @vitest-environment happy-dom */
// Switching from the header: lock, then the other vault's unlock screen, whose "Unlock on open"
// may prompt because the user asked to open it. The vault being left must never look like it was
// auto-locked, or its own prompt would fire on the way out. See docs/multiple-vaults.md.
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ExternalLockCause } from "../adapters/crypto";
import { type Platform, PlatformProvider } from "../context/PlatformContext";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { useVault, useVaultActions, VaultProvider } from "./useVault";
import { useVaultRegistry, VaultRegistryProvider } from "./useVaultRegistry";

afterEach(cleanup);

vi.mock("../vault-format", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault-format")>()),
	decodeVaultBlob: () => ({
		slots: [
			{
				kind: 0x01,
				slotId: new Uint8Array(16),
				salt: new Uint8Array(16),
				verifier: new Uint8Array(32),
				wrapIv: new Uint8Array(12),
				wrappedVek: new Uint8Array(32),
			},
		],
		entriesIv: new Uint8Array(12),
		entriesCiphertext: new Uint8Array([1]),
	}),
	encodeVaultBlob: () => new Uint8Array([1, 2, 3]),
}));

function makePlatform() {
	const meta = new Map<string, unknown>([
		[
			VAULT_REGISTRY_KEY,
			{
				vaults: [
					{ id: "vault-1", label: "Personal", createdAt: 1 },
					{ id: "vault-2", label: "Family", createdAt: 2 },
				],
			},
		],
	]);
	let externalLock: ((cause?: ExternalLockCause) => void) | undefined;
	const lock = vi.fn(async () => externalLock?.());
	const platform = {
		target: "desktop",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVault: async () => true,
			readVaultBlob: async () => new Uint8Array([1]),
			writeVaultBlob: async () => {},
			restoreVaultFromBackup: async () => false,
			readQuarantine: async () => null,
			writeQuarantine: async () => {},
		},
		crypto: {
			isLocked: async () => false,
			onExternalLock: (cb: (cause?: ExternalLockCause) => void) => {
				externalLock = cb;
				return () => {};
			},
			onExternalChange: () => () => {},
			unwrapVekPassword: async () => true,
			decryptWithVek: async () => JSON.stringify({ entries: [], tombstones: [] }),
			decryptEntries: async () => [],
			// As desktop's adapter: the lock is announced before lock() resumes.
			lock,
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			getActiveVault: async () => "vault-1",
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	return { platform, lock };
}

function mount(platform: Platform) {
	const seen = {
		renders: [] as { activeId?: string; isLocked: boolean; lockedByUser: boolean }[],
		actions: null as ReturnType<typeof useVaultActions> | null,
		state: null as ReturnType<typeof useVault> | null,
		registry: null as ReturnType<typeof useVaultRegistry> | null,
	};
	function Consumer() {
		seen.actions = useVaultActions();
		seen.state = useVault();
		seen.registry = useVaultRegistry();
		seen.renders.push({
			activeId: seen.registry.activeId,
			isLocked: seen.state.isLocked,
			lockedByUser: seen.state.lockedByUser,
		});
		return null;
	}
	i18n.load("en", {});
	i18n.activate("en");
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<VaultRegistryProvider>
					<VaultProvider>
						<Consumer />
					</VaultProvider>
				</VaultRegistryProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
	return seen;
}

async function openFirst(seen: ReturnType<typeof mount>) {
	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-1"));
	await seen.actions?.unlock("pw");
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));
}

it.each([false, true])(
	"cancels a password change across an unlock boundary (switch: %s)",
	async (switchVault) => {
		const { platform } = makePlatform();
		const item = {
			id: "shared",
			iv: "i",
			wrappedDek: "w",
			dekIv: "d",
			ciphertext: "entry",
			hlc: { wall: 1, counter: 0, node: "desktop" },
		};
		Object.assign(platform.crypto, {
			decryptWithVek: async () => JSON.stringify({ entries: [item], tombstones: [] }),
			decryptEntries: async () => [
				JSON.stringify({ type: "login", name: "Personal", username: "u", urls: [], password: "p" }),
			],
		});
		const seen = mount(platform);
		await openFirst(seen);
		await waitFor(() => expect(seen.state?.entries[0]?.id).toBe("shared"));
		const opened = seen.actions!.openVersion("shared")!;
		let release!: () => void;
		const check = vi.fn(
			() =>
				new Promise<undefined>((resolve) => {
					release = () => resolve(undefined);
				}),
		);
		const write = vi.spyOn(platform.storage, "writeVaultBlob");
		const save = seen.actions!.changeLoginPassword(opened, "different", check);
		await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
		if (switchVault) {
			await seen.actions!.switchVault("vault-2");
			await waitFor(() => expect(seen.registry?.activeId).toBe("vault-2"));
		} else await seen.actions!.lock();
		await waitFor(() => expect(seen.state?.isLocked).toBe(true));
		await seen.actions!.unlock("pw");
		await waitFor(() => expect(seen.state?.vaultOpen).toBe(true));
		release();
		expect(await save).toBe(false);
		expect(write).not.toHaveBeenCalled();
	},
);

it("never publishes a breach save that finishes after opening another vault", async () => {
	const { platform } = makePlatform();
	const first = {
		id: "a",
		ciphertext: "first",
		iv: "i",
		dekIv: "d",
		wrappedDek: "w",
		hlc: { wall: 1, counter: 0, node: "desktop" },
	};
	let disk = JSON.stringify({ entries: [first], tombstones: [] });
	Object.assign(platform.crypto, {
		decryptWithVek: async () => disk,
		decryptEntries: async (items: unknown[]) =>
			items.map(() =>
				JSON.stringify({ type: "login", name: "Personal", username: "u", urls: [], password: "p" }),
			),
		encryptEntry: async () => first,
		encryptWithVek: async () => ({ iv: "AAAAAAAAAAAAAAAA", ciphertext: "AA==" }),
	});
	const seen = mount(platform);
	await openFirst(seen);
	await waitFor(() => expect(seen.state?.entries[0]?.id).toBe("a"));
	let finish!: () => void;
	const write = vi.spyOn(platform.storage, "writeVaultBlob").mockImplementationOnce(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
	);
	const save = seen.actions!.setEntriesBreach([
		{ id: "a", password: "p", breach: { leaked: true, checkedAt: 1 } },
	]);
	await waitFor(() => expect(write).toHaveBeenCalledOnce());
	await seen.actions!.switchVault("vault-2");
	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-2"));
	disk = JSON.stringify({ entries: [], tombstones: [] });
	await seen.actions!.unlock("pw");
	await waitFor(() => expect(seen.state?.vaultOpen).toBe(true));
	const index = vi.spyOn(platform.autofill, "setIndex");
	await act(async () => {
		finish();
		await save;
	});
	expect(seen.state?.entries).toEqual([]);
	expect(index).not.toHaveBeenCalled();
});

it("locks the open vault and lands on the other one's unlock screen", async () => {
	const p = makePlatform();
	const seen = mount(p.platform);
	await openFirst(seen);

	await seen.actions?.switchVault("vault-2");

	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-2"));
	expect(p.lock).toHaveBeenCalledTimes(1);
	expect(seen.state?.isLocked).toBe(true);
	// The user asked to open it, so its "Unlock on open" may prompt.
	expect(seen.state?.lockedByUser).toBe(false);
});

it("never shows the vault it left as if it had been auto-locked", async () => {
	const p = makePlatform();
	const seen = mount(p.platform);
	await openFirst(seen);
	const from = seen.renders.length;

	await seen.actions?.switchVault("vault-2");
	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-2"));

	const leftLooksAutoLocked = seen.renders
		.slice(from)
		.some((r) => r.activeId === "vault-1" && r.isLocked && !r.lockedByUser);
	expect(leftLooksAutoLocked).toBe(false);
});
