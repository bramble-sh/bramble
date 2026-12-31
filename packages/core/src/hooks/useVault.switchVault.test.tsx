/** @vitest-environment happy-dom */
// Switching from the header. Where one key is held at a time: lock, then the other vault's unlock
// screen, whose "Unlock on open" may prompt because the user asked to open it. The vault being left
// must never look like it was auto-locked, or its own prompt would fire on the way out. Where each
// vault's key is held apart, the one left stays open. See docs/multiple-vaults.md.
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ExternalLockCause } from "../adapters/crypto";
import { type Platform, PlatformProvider } from "../context/PlatformContext";
import { clearOverrides, setOverride } from "../dev-flags";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { useVault, useVaultActions, VaultProvider } from "./useVault";
import { useVaultRegistry, VaultRegistryProvider } from "./useVaultRegistry";

afterEach(() => {
	cleanup();
	clearOverrides();
});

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

/** `open`: the vaults whose keys are held, on a platform that holds each apart. */
function makePlatform({ open }: { open?: Set<string> } = {}) {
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
	const lock = vi.fn(async () => {
		open?.clear();
		externalLock?.();
	});
	const calls: string[] = [];
	/** What an unlock waits on; a test puts its own here to act while one is under way. */
	const unwrap = { until: Promise.resolve(true) };
	const reads = { fail: false, until: Promise.resolve() };
	/** Another window, or AutoFill, unlocked a vault. */
	const elsewhere = { unlocked: (_vaultId: string) => {} };
	const crypto = {
		isLocked: async () => false,
		onExternalLock: (cb: (cause?: ExternalLockCause) => void) => {
			externalLock = cb;
			return () => {};
		},
		onExternalChange: () => () => {},
		onExternalUnlock: (cb: (vaultId: string) => void) => {
			elsewhere.unlocked = cb;
			return () => {};
		},
		unwrapVekPassword: () => unwrap.until,
		decryptWithVek: async () => {
			await reads.until;
			if (reads.fail) throw new Error("unreadable");
			return JSON.stringify({ entries: [], tombstones: [] });
		},
		decryptEntries: async () => [],
		// As desktop's adapter: the lock is announced before lock() resumes.
		lock,
	};
	const heldApart = open && {
		withVault: (id: string) => ({
			...crypto,
			isLocked: async () => !open.has(id),
			unwrapVekPassword: async () => {
				const ok = await unwrap.until;
				if (ok) open.add(id);
				return ok;
			},
			closeVault: async () => {
				calls.push(`close ${id}`);
				open.delete(id);
			},
		}),
	};
	const platform = {
		target: "desktop",
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => void meta.set(k, v),
			removeMeta: async (k: string) => void meta.delete(k),
			hasVault: async () => true,
			// Opens what is held on mount, as a reopened window does.
			...(open ? { hasVaultHandle: async () => true } : {}),
			readVaultBlob: async () => new Uint8Array([1]),
			writeVaultBlob: async () => {},
			restoreVaultFromBackup: async () => false,
			readQuarantine: async () => null,
			writeQuarantine: async () => {},
		},
		crypto: { ...crypto, ...heldApart },
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async (id: string | null) => void calls.push(`active ${id}`),
			notifyVaultOpened: async (id: string) => void calls.push(`opened ${id}`),
			getActiveVault: async () => "vault-1",
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	return { platform, lock, calls, unwrap, reads, elsewhere };
}

function mount(platform: Platform) {
	const seen = {
		renders: [] as {
			activeId?: string;
			isLocked: boolean;
			lockedByUser: boolean;
			opening: boolean;
		}[],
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
			opening: seen.state.opening,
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

it("locks it where each key is held apart too, with several open vaults turned off", async () => {
	const open = new Set(["vault-1"]);
	const p = makePlatform({ open });
	const seen = mount(p.platform);
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));

	await seen.actions?.switchVault("vault-2");
	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-2"));
	expect(p.lock).toHaveBeenCalledTimes(1);
	expect(open.size).toBe(0);
	expect(seen.state?.isLocked).toBe(true);
	expect(seen.state?.opening).toBe(false);
});

it("leaves the vault it switches from open, and asks for nothing on the way back", async () => {
	setOverride("severalVaults", true);
	const open = new Set(["vault-1"]);
	const p = makePlatform({ open });
	const seen = mount(p.platform);
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));

	await seen.actions?.switchVault("vault-2");
	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-2"));
	expect(seen.state?.isLocked).toBe(true);
	expect(seen.state?.opening).toBe(false);
	expect(p.lock).not.toHaveBeenCalled();
	expect([...open]).toEqual(["vault-1"]);
	await seen.actions?.unlock("pw");
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));

	const from = seen.renders.length;
	p.calls.length = 0;
	await seen.actions?.switchVault("vault-1");
	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-1"));
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));
	expect([...open]).toEqual(["vault-1", "vault-2"]);
	// Never a moment that would put up an unlock screen, for either vault.
	expect(seen.renders.slice(from).filter((r) => r.isLocked && !r.opening)).toEqual([]);
	// Named as the active vault before it counts as opened, which is refused otherwise.
	expect(p.calls.indexOf("active vault-1")).toBeGreaterThanOrEqual(0);
	expect(p.calls.indexOf("active vault-1")).toBeLessThan(p.calls.indexOf("opened vault-1"));
});

it("does not read a default vault while the picker is waiting for a choice", async () => {
	const { platform } = makePlatform({ open: new Set(["vault-2"]) });
	vi.spyOn(platform.shell, "getActiveVault").mockResolvedValue(null);
	const read = vi.spyOn(platform.storage, "readVaultBlob");
	const seen = mount(platform);
	await waitFor(() => expect(seen.state?.ready).toBe(true));
	expect(seen.registry?.activeId).toBeUndefined();
	expect(read).not.toHaveBeenCalled();
	expect(seen.state?.isLocked).toBe(true);

	await seen.actions?.showVault("vault-2");
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));
	expect(read).toHaveBeenCalledWith("vault-2");
});

it("opens a vault picked from the list at once if it's open already", async () => {
	const p = makePlatform({ open: new Set(["vault-1", "vault-2"]) });
	const seen = mount(p.platform);
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));
	seen.registry?.clearSelection();
	await waitFor(() => expect(seen.registry?.activeId).toBeUndefined());

	await seen.actions?.showVault("vault-2");
	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-2"));
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));
	await waitFor(() => expect(seen.state?.opening).toBe(false));
});

it("Lock closes the vaults behind the one on screen too", async () => {
	const open = new Set(["vault-1", "vault-2"]);
	const p = makePlatform({ open });
	const seen = mount(p.platform);
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));

	await seen.actions?.lock();
	expect(open.size).toBe(0);
	await waitFor(() => expect(seen.state?.isLocked).toBe(true));
});

it("locks the vault on screen alone, which stays there on its unlock screen", async () => {
	setOverride("severalVaults", true);
	const open = new Set(["vault-1", "vault-2"]);
	const p = makePlatform({ open });
	const seen = mount(p.platform);
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));

	await seen.actions?.lockVault("vault-1");
	await waitFor(() => expect(seen.state?.isLocked).toBe(true));
	expect([...open]).toEqual(["vault-2"]);
	expect(p.lock).not.toHaveBeenCalled();
	expect(seen.registry?.activeId).toBe("vault-1");
	// By hand, so "Unlock on open" leaves it be.
	expect(seen.state?.lockedByUser).toBe(true);
});

it("locks a vault behind the one on screen, which stays open", async () => {
	setOverride("severalVaults", true);
	const open = new Set(["vault-1", "vault-2"]);
	const p = makePlatform({ open });
	const seen = mount(p.platform);
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));

	await seen.actions?.lockVault("vault-2");
	expect([...open]).toEqual(["vault-1"]);
	expect(seen.state?.isLocked).toBe(false);
	expect(seen.state?.lockedByUser).toBe(false);
});

/** Both vaults locked, with "vault-1" picked and its unlock held until `finish`. */
async function unlocking(opts: { platform?: Partial<Platform> } = {}) {
	const open = new Set<string>();
	const p = makePlatform({ open });
	const seen = mount({ ...p.platform, ...opts.platform });
	await waitFor(() => expect(seen.state?.ready).toBe(true));
	expect(seen.registry?.activeId).toBe("vault-1");
	let finish!: (ok: boolean) => void;
	p.unwrap.until = new Promise((r) => {
		finish = r;
	});
	const unlocked = seen.actions?.unlock("pw").then(
		() => "opened",
		() => "refused",
	);
	return { ...p, open, seen, unlocked, finish };
}

it("a vault asked for during an unlock doesn't take the place of the one that opens", async () => {
	const v = await unlocking();
	const shown = v.seen.actions?.showVault("vault-2");
	v.finish(true);
	expect(await v.unlocked).toBe("opened");
	await shown;
	await waitFor(() => expect(v.seen.state?.isLocked).toBe(false));
	expect(v.seen.registry?.activeId).toBe("vault-1");
	expect([...v.open]).toEqual(["vault-1"]);
	// The shell goes by what the window says is open.
	expect(v.calls).not.toContain("active vault-2");
	expect(v.seen.renders.some((r) => r.activeId === "vault-2")).toBe(false);
});

it("a vault asked for during an unlock comes up once that unlock is refused", async () => {
	const v = await unlocking();
	const shown = v.seen.actions?.showVault("vault-2");
	v.finish(false);
	expect(await v.unlocked).toBe("refused");
	await shown;
	await waitFor(() => expect(v.seen.registry?.activeId).toBe("vault-2"));
	expect(v.seen.state?.isLocked).toBe(true);
	expect(v.open.size).toBe(0);
});

it("a switch during an unlock leaves the vault that opened, once it has", async () => {
	const v = await unlocking();
	const switched = v.seen.actions?.switchVault("vault-2");
	v.finish(true);
	expect(await v.unlocked).toBe("opened");
	await switched;
	await waitFor(() => expect(v.seen.registry?.activeId).toBe("vault-2"));
	expect(v.seen.state?.isLocked).toBe(true);
	expect(v.open.size).toBe(0);
	expect(v.seen.renders.some((r) => r.activeId === "vault-2" && !r.isLocked)).toBe(false);
});

it("a vault asked for while one unlocked elsewhere opens doesn't take its place", async () => {
	const open = new Set<string>();
	const p = makePlatform({ open });
	const seen = mount(p.platform);
	await waitFor(() => expect(seen.state?.ready).toBe(true));
	expect(seen.state?.isLocked).toBe(true);
	let read!: () => void;
	p.reads.until = new Promise((r) => {
		read = r;
	});
	open.add("vault-1");
	p.elsewhere.unlocked("vault-1");
	const shown = seen.actions?.showVault("vault-2");
	read();
	await shown;
	await waitFor(() => expect(seen.state?.isLocked).toBe(false));
	expect(seen.registry?.activeId).toBe("vault-1");
	expect(seen.renders.some((r) => r.activeId === "vault-2")).toBe(false);
});

it("closes a vault a finger opened after the screen moved on to another", async () => {
	const open = new Set<string>();
	const p = makePlatform({ open });
	let touch!: () => void;
	const biometric = {
		isAvailable: async () => true,
		isEnabled: async () => true,
		sessionOnly: async () => true,
		disable: async () => {},
		unlock: async (id: string) => {
			await new Promise<void>((r) => {
				touch = r;
			});
			open.add(id);
		},
	};
	const seen = mount({ ...p.platform, biometric } as unknown as Platform);
	await waitFor(() => expect(seen.state?.biometricSessionOnly).toBe(true));

	// It listens for as long as the unlock screen shows, so it can't hold the screen.
	const scanned = seen.actions?.unlockWithBiometric(false);
	await seen.actions?.showVault("vault-2");
	await waitFor(() => expect(seen.registry?.activeId).toBe("vault-2"));
	touch();
	await scanned;
	expect(open.size).toBe(0);
	expect(seen.renders.some((r) => r.activeId === "vault-2" && !r.isLocked)).toBe(false);
});

it("locks a vault that was open but couldn't be read, as its unlock screen says", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const open = new Set(["vault-1"]);
	const p = makePlatform({ open });
	p.reads.fail = true;
	const seen = mount(p.platform);
	await waitFor(() => expect(seen.state?.ready).toBe(true));
	expect(seen.state?.isLocked).toBe(true);
	expect(open.size).toBe(0);
	vi.restoreAllMocks();
});
