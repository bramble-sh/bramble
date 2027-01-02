import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VAULT_REGISTRY_KEY } from "../../vault/vault-registry";
import { mailboxStatusKey } from "./config";
import { createInProcessMailbox, type InProcessMailboxPlatform } from "./in-process";

// The mailbox as mobile and desktop run it: what starts and stops a round, and which vault a
// round may still judge messages for. The driver is the real one; the engine is a fake, and the
// platform is a plain object standing in for the app's own pieces.

interface VaultPortDeps {
	current(): boolean;
	vaultId: string;
}

const h = vi.hoisted(() => ({
	rounds: [] as string[],
	switchedOff: 0,
	/** Held open by a test to act mid-round. */
	gate: null as Promise<void> | null,
	built: [] as {
		vault: VaultPortDeps & { apply(r: unknown): Promise<unknown>; flush(): Promise<boolean> };
		mover: unknown;
	}[],
	applied: [] as string[],
	flushed: [] as string[],
}));

vi.mock("./api", async (importOriginal) => ({
	...(await importOriginal<typeof import("./api")>()),
	mailboxApi: () => ({
		members: async () => ({ members: [{ sigKey: "K", status: "active", lastCheckedDay: 1 }] }),
	}),
}));
vi.mock("./vault-port", () => ({
	createMailboxVaultPort: (deps: VaultPortDeps) => ({
		...deps,
		apply: async () => {
			h.applied.push(deps.vaultId);
			return null;
		},
		flush: async () => {
			h.flushed.push(deps.vaultId);
			return true;
		},
	}),
}));
vi.mock("./sync", () => ({
	mailboxSync: (opts: {
		vault: VaultPortDeps & { apply(r: unknown): Promise<unknown>; flush(): Promise<boolean> };
		blobs: { mover: unknown };
	}) => {
		h.built.push({ vault: opts.vault, mover: opts.blobs.mover });
		return {
			sync: async () => {
				h.rounds.push(opts.vault.vaultId);
				if (h.gate) await h.gate;
				return "synced";
			},
			caughtUp: () => true,
			switchOff: async () => {
				h.switchedOff++;
			},
		};
	},
}));

const A = "vault-a";
const B = "vault-b";
const SERVER = { kind: "custom", url: "https://mailbox.example" };

function fakePlatform(isLocked: () => Promise<boolean>) {
	const meta = new Map<string, unknown>();
	const subs = new Map<string, () => void>();
	const cues = {
		state: null as ((locked: boolean) => void) | null,
		written: null as ((vaultId: string) => void) | null,
		tick: null as (() => void) | null,
		wake: null as (() => void) | null,
		closed: null as ((vaultId: string) => void) | null,
	};
	const queued: string[] = [];
	const platform: InProcessMailboxPlatform & { active: string | undefined } = {
		active: A,
		storage: {
			getMeta: async (k: string) => meta.get(k),
			setMeta: async (k: string, v: unknown) => {
				meta.set(k, v);
			},
			subscribeMeta: (k: string, cb: () => void) => {
				subs.set(k, cb);
				return () => subs.delete(k);
			},
			readQuarantine: async () => null,
			writeQuarantine: async () => {},
		} as unknown as InProcessMailboxPlatform["storage"],
		crypto: {
			mailboxId: async () => "M".repeat(43),
			mailboxSeal: async () => "",
			mailboxOpen: async () => "",
			isLocked,
		} as unknown as InProcessMailboxPlatform["crypto"],
		http: { send: async () => ({ status: 200, ok: true, body: new Uint8Array() }) },
		sigKey: async () => "K",
		sign: async () => "sig",
		verify: async () => true,
		group: async (vaultId) => meta.get(`sync.group:${vaultId}`) as { groupKey: string } | undefined,
		vaultDeps: (vaultId) =>
			({
				readEntries: async () => ({
					entries: [],
					tombstones: [],
					settings: meta.get(`config:${vaultId}`)
						? { "pref.mailbox": { value: meta.get(`config:${vaultId}`) } }
						: {},
				}),
			}) as unknown as ReturnType<InProcessMailboxPlatform["vaultDeps"]>,
		refusedFor: () => new Set(),
		queueApply: async (apply) => {
			queued.push("queued");
			return apply();
		},
		blobs: () => ({ store: {} as never, mover: "the platform's mover" as never }),
		activeVaultId: async () => platform.active,
		onVaultStateChange: (cb) => {
			cues.state = cb;
			return () => {};
		},
		onVaultWritten: (cb) => {
			cues.written = cb;
			return () => {};
		},
		onTick: (cb) => {
			cues.tick = cb;
			return () => {};
		},
		onWake: (cb) => {
			cues.wake = cb;
			return () => {};
		},
		hosted: false,
	};
	/** Vault `id` in a group, with a mailbox configured. */
	const ready = (id: string, config: unknown = SERVER) => {
		meta.set(`sync.group:${id}`, { groupKey: "G", roster: { devices: [], revoked: [] } });
		meta.set(`config:${id}`, config);
	};
	const status = (id: string) => (meta.get(mailboxStatusKey(id)) as { status?: string })?.status;
	return { platform, meta, subs, cues, queued, ready, status };
}

/** `isLocked` answers the window's first look at the lock; a fresh launch is locked. */
function setup(isLocked: () => Promise<boolean> = async () => true) {
	const fake = fakePlatform(isLocked);
	const mailbox = createInProcessMailbox(fake.platform);
	const stop = mailbox.init();
	return { ...fake, mailbox, driver: mailbox.driver, stop };
}

/** An answer the test gives when it chooses. */
function later<T>() {
	let give!: (value: T) => void;
	const promise = new Promise<T>((resolve) => {
		give = resolve;
	});
	return { promise, give };
}

beforeEach(() => {
	vi.useFakeTimers();
	h.rounds.length = 0;
	h.switchedOff = 0;
	h.gate = null;
	h.built.length = 0;
	h.applied.length = 0;
	h.flushed.length = 0;
});
afterEach(() => vi.useRealTimers());

/** Hold the next round open until the returned release is called. */
function holdRound(): () => void {
	let release!: () => void;
	h.gate = new Promise<void>((r) => {
		release = r;
	});
	return () => {
		h.gate = null;
		release();
	};
}

describe("the in-process mailbox", () => {
	it("unlock runs a round for the active vault; lock stops it", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(A)).toBe("synced"));
		expect(h.rounds).toEqual([A]);
		const { at } = t.meta.get(mailboxStatusKey(A)) as { at: number };
		expect(t.meta.get(`sync.lastSyncedAt:${A}`)).toBe(at);

		t.cues.state?.(true);
		expect(t.driver.current(A)).toBe(false);
		t.cues.tick?.();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([A]);
	});

	it("a lock reported while an unlock is still finding the vault wins", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		t.cues.state?.(true);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([]);
		expect(t.driver.current(A)).toBe(false);
	});

	it("a lock mid-round leaves the vault no longer current, so nothing more is acknowledged", async () => {
		const t = setup();
		t.ready(A);
		const release = holdRound();
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.rounds).toEqual([A]));
		expect(h.built[0]?.vault.current()).toBe(true);
		t.cues.state?.(true);
		expect(h.built[0]?.vault.current()).toBe(false);
		release();
	});

	it("switching vault mid-round makes the old vault not current; re-reporting it changes nothing", async () => {
		const t = setup();
		t.ready(A);
		const release = holdRound();
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.rounds).toEqual([A]));
		t.mailbox.vaultSwitching(A);
		expect(h.built[0]?.vault.current()).toBe(true);
		t.mailbox.vaultSwitching(B);
		expect(h.built[0]?.vault.current()).toBe(false);
		release();
	});

	it("mailbox merges, and the write that lands them, go through the platform's merge queue", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.built).toHaveLength(1));
		await h.built[0]?.vault.apply({});
		await h.built[0]?.vault.flush();
		expect(t.queued).toEqual(["queued", "queued"]);
		expect(h.applied).toEqual([A]);
		expect(h.flushed).toEqual([A]);
	});

	it("a wake, a tick and a vault write together run one round, not a burst", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.rounds).toHaveLength(1));
		t.cues.wake?.();
		t.cues.written?.(A);
		t.cues.tick?.();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toHaveLength(2);
	});

	it("a tick runs a round at once while the mailbox is on, with no webview timer in between", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.rounds).toHaveLength(1));
		t.cues.tick?.();
		// Microtasks only: a hidden window's timers are throttled, so the tick must not wait on one.
		await vi.advanceTimersByTimeAsync(0);
		expect(h.rounds).toHaveLength(2);
	});

	it("a tick runs nothing while the mailbox is off", async () => {
		const t = setup();
		t.ready(A, null);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(A)).toBe("off"));
		// Every round writes a fresh status record; an untouched one means no round ran.
		const record = t.meta.get(mailboxStatusKey(A));
		t.cues.tick?.();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(t.meta.get(mailboxStatusKey(A))).toBe(record);
	});

	it("a write to another vault is not this vault's change", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.rounds).toHaveLength(1));
		t.cues.written?.(B);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toHaveLength(1);
	});

	it("turning this device's mailbox off triggers a round that switches it off", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(A)).toBe("synced"));
		t.meta.set(`pref.mailboxOff:${A}`, true);
		t.subs.get(`pref.mailboxOff:${A}`)?.();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.switchedOff).toBe(1);
		expect(t.status(A)).toBe("off");
	});

	it("blobs move through the platform's mover", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.built).toHaveLength(1));
		expect(h.built[0]?.mover).toBe("the platform's mover");
	});

	it("Sync now answers the round's status, and the members come from the engine's api", async () => {
		const t = setup();
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(A)).toBe("synced"));
		expect(await t.driver.syncNow()).toBe("synced");
		expect(await t.driver.members()).toEqual([
			{ sigKey: "K", status: "active", lastCheckedDay: 1 },
		]);
	});
});

// Desktop: every reopen on Wayland, where closing destroys the window and the key stays in Rust.
describe("a window that opens onto a vault already unlocked", () => {
	it("runs one round for it, as an unlock would, and Sync now reaches the mailbox", async () => {
		const t = setup(async () => false);
		t.ready(A);
		await vi.waitFor(() => expect(t.status(A)).toBe("synced"));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([A]);
		expect(await t.driver.syncNow()).toBe("synced");
		expect(h.rounds).toEqual([A, A]);
	});

	it("runs nothing while the vault is still locked, until it unlocks", async () => {
		const t = setup();
		t.ready(A);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([]);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.rounds).toEqual([A]));
	});

	it("an unlock reported before its first look answers is one round, not two", async () => {
		const first = later<boolean>();
		const t = setup(() => first.promise);
		t.ready(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.rounds).toEqual([A]));
		first.give(false);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([A]);
	});

	it("a lock reported before its first look answers wins", async () => {
		const first = later<boolean>();
		const t = setup(() => first.promise);
		t.ready(A);
		t.cues.state?.(true);
		first.give(false);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([]);
		expect(t.driver.current(A)).toBe(false);
	});

	it("a lock reported while its first look is still finding the vault wins", async () => {
		const t = setup(async () => false);
		const found = later<string | undefined>();
		t.platform.activeVaultId = () => found.promise;
		t.ready(A);
		await vi.advanceTimersByTimeAsync(0);
		t.cues.state?.(true);
		found.give(A);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([]);
		expect(t.driver.current(A)).toBe(false);
	});

	it("an answer that comes after the window is gone starts nothing", async () => {
		const first = later<boolean>();
		const t = setup(() => first.promise);
		t.ready(A);
		t.stop();
		first.give(false);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([]);
	});

	it("a lock state it can't read starts nothing, says so, and an unlock still starts it", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const t = setup(async () => {
				throw new Error("no answer");
			});
			t.ready(A);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(h.rounds).toEqual([]);
			expect(warn).toHaveBeenCalled();
			t.cues.state?.(false);
			await vi.waitFor(() => expect(h.rounds).toEqual([A]));
		} finally {
			warn.mockRestore();
		}
	});

	it("a focus landing during its round, or just after, adds no round", async () => {
		const t = setup(async () => false);
		t.ready(A);
		const release = holdRound();
		await vi.waitFor(() => expect(h.rounds).toEqual([A]));
		t.cues.wake?.();
		release();
		await vi.waitFor(() => expect(t.status(A)).toBe("synced"));
		t.cues.wake?.();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([A]);
	});
});

describe("a device with the mailbox in two vaults", () => {
	/** Both vaults on this device, each in a group with a mailbox. */
	const twoVaults = (t: ReturnType<typeof setup>, configB: unknown = SERVER) => {
		t.meta.set(VAULT_REGISTRY_KEY, {
			vaults: [A, B].map((id) => ({ id, label: "", createdAt: 1 })),
		});
		t.ready(A);
		t.ready(B, configB);
	};
	/** Lock, then unlock onto `id`, as switching vaults does. */
	const switchTo = (t: ReturnType<typeof setup>, id: string) => {
		t.cues.state?.(true);
		t.platform.active = id;
		t.cues.state?.(false);
	};

	it("syncs each vault while it's the one unlocked, and stays on in the other", async () => {
		const t = setup();
		twoVaults(t, { kind: "custom", url: "https://other.example" });
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(A)).toBe("synced"));
		switchTo(t, B);
		await vi.waitFor(() => expect(t.status(B)).toBe("synced"));
		switchTo(t, A);
		await vi.waitFor(() => expect(h.rounds).toEqual([A, B, A]));
		expect(h.switchedOff).toBe(0);
	});

	it("an older version's claim and status for the first vault don't hold the second back", async () => {
		const t = setup();
		twoVaults(t);
		t.meta.set("mailbox.keyVault", A);
		t.meta.set(mailboxStatusKey(B), { status: "other_vault", at: 1 });
		t.platform.active = B;
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(B)).toBe("synced"));
		expect(h.rounds).toEqual([B]);
	});
});

describe("a device that keeps several vaults open", () => {
	/** Each vault with its own key, and the ones in `open` unlocked. */
	function severalOpen(...open: string[]) {
		const fake = fakePlatform(async () => false);
		const unlocked = new Set(open);
		const ids: string[] = [];
		fake.platform.crypto = {
			...fake.platform.crypto,
			isLocked: async () => unlocked.size === 0,
			withVault: (id: string) =>
				({
					mailboxId: async () => {
						ids.push(id);
						return "M".repeat(43);
					},
					mailboxSeal: async () => "",
					mailboxOpen: async () => "",
					isLocked: async () => !unlocked.has(id),
				}) as never,
		};
		fake.platform.onVaultClosed = (cb) => {
			fake.cues.closed = cb;
			return () => {};
		};
		fake.ready(A);
		fake.ready(B);
		const mailbox = createInProcessMailbox(fake.platform);
		mailbox.init();
		return { ...fake, mailbox, driver: mailbox.driver, unlocked, ids };
	}

	it("syncs the active vault with that vault's own key", async () => {
		const t = severalOpen(A, B);
		t.platform.active = B;
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(B)).toBe("synced"));
		expect(h.rounds).toEqual([B]);
		expect(new Set(t.ids)).toEqual(new Set([B]));
	});

	it("runs nothing for an active vault that is locked while another is open", async () => {
		const t = severalOpen(B);
		t.cues.state?.(false);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(h.rounds).toEqual([]);
		t.unlocked.add(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(h.rounds).toEqual([A]));
	});

	it("stops when its vault closes, and runs on when another does", async () => {
		const t = severalOpen(A, B);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(A)).toBe("synced"));
		t.cues.closed?.(B);
		expect(t.driver.current(A)).toBe(true);
		t.unlocked.delete(A);
		t.cues.closed?.(A);
		expect(t.driver.current(A)).toBe(false);
	});

	it("another vault opening adds no round for the one it already follows", async () => {
		const t = severalOpen(A);
		t.cues.state?.(false);
		await vi.waitFor(() => expect(t.status(A)).toBe("synced"));
		await vi.advanceTimersByTimeAsync(60_000);
		const before = h.rounds.length;
		t.unlocked.add(B);
		t.cues.state?.(false);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.rounds.length).toBe(before);
	});
});
