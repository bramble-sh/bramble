import type { SavePasskeyPrompt } from "@core/adapters/autofill";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CeremonyHost } from "./webauthn-proxy";

// The passkey-provider enabled flag: one in-memory boolean that gates both deliveries (Chrome's
// attach, Firefox's content transport). Both ways it used to end up disagreeing with reality (a
// stale startup read overwriting a newer toggle, and a failed apply leaving it claiming enabled)
// are covered here.
//
// See webauthn-proxy-init.test.ts for the attach state machine itself, and
// docs/passkey-provider.md for the spike these came out of.

const h = vi.hoisted(() => ({
	/** Router handlers the module registers, by message type. */
	handlers: new Map<string, (m: unknown) => Promise<unknown>>(),
	/** Resolver for the pref read, so a test can hold startup mid-flight. */
	settlePref: undefined as ((enabled: boolean) => void) | undefined,
	/** Enabled values the apply hook was called with, in order. */
	applied: [] as boolean[],
	/** Whether the apply hook throws, as a failing attach() does. */
	hookThrows: false,
	/** Settles the running ceremony, so a test can hold one mid-flight. */
	releaseCeremony: undefined as (() => void) | undefined,
	/** What the mocked get ceremony does with its host (default: wait for releaseCeremony). */
	runGet: undefined as ((host: CeremonyHost) => Promise<unknown>) | undefined,
	runCreate: undefined as ((host: CeremonyHost) => Promise<unknown>) | undefined,
	/** The stored "Confirm passkeys once per unlock" pref. */
	/** The vaults set to "Confirm passkeys once per unlock". */
	confirmOnce: [] as string[],
	/** App routes the provider opened in a detached window, and the handlers marked extension-only. */
	openedPaths: [] as string[],
	extensionOnly: new Set<unknown>(),
	/** Detached windows the provider closed. */
	closedWindows: [] as number[],
	/** The cards the provider showed, in order. */
	cards: [] as SavePasskeyPrompt[],
	/** The open vaults, the one on screen first, and what each holds (null: can't be read). */
	open: ["v1"] as string[],
	entries: {} as Record<string, unknown[] | null>,
	/** The vault each confirm-it's-you window was opened in. */
	verifiedIn: [] as (string | undefined)[],
	saved: [] as { plan: unknown; vaultId: string }[],
	/** Calls that count as activity, which put off the worker's idle stop. */
	pings: 0,
	registry: {} as unknown,
}));

vi.mock("./prefs", () => ({
	getPasskeyConfirmOncePerUnlock: async (vaultId?: string) =>
		vaultId !== undefined && h.confirmOnce.includes(vaultId),
	getPasskeyProviderEnabled: () =>
		new Promise<boolean>((resolve) => {
			h.settlePref = resolve;
		}),
}));

vi.mock("./router", () => ({
	on: (type: string, handler: (m: unknown) => Promise<unknown>) => h.handlers.set(type, handler),
	extensionOnly: (handler: unknown) => {
		h.extensionOnly.add(handler);
		return handler;
	},
}));

vi.mock("./popout", () => ({
	openUnlockView: async () => undefined,
	openPopoutAt: async (path: string, vaultId?: string) => {
		h.openedPaths.push(path);
		h.verifiedIn.push(vaultId);
		return 99;
	},
}));

vi.mock("../platform-api", () => ({
	api: {
		runtime: {
			sendMessage: async () => {},
			getPlatformInfo: async () => {
				h.pings++;
			},
		},
		tabs: {
			query: async () => [],
			sendMessage: async (_tab: number, m: { payload: SavePasskeyPrompt }) => {
				h.cards.push(m.payload);
			},
		},
		storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
		action: {},
		windows: {
			create: async () => ({ id: 1 }),
			remove: async (id: number) => {
				h.closedWindows.push(id);
			},
		},
	},
}));

vi.mock("./passkey-store", () => ({
	loadDecryptedEntries: async (vaultId: string) => {
		const held = h.entries[vaultId];
		if (held === null) throw new Error("unreadable");
		return held ?? [];
	},
	passkeyGetAssertion: async () => ({ authenticatorData: "", signature: "" }),
	passkeyMakeCredential: async () => ({}),
	passkeyPrfEval: async () => ({ first: "" }),
	savePlacement: async (plan: unknown, vaultId: string) => {
		h.saved.push({ plan, vaultId });
	},
}));

vi.mock("./session", () => ({
	anyVaultOpen: () => h.open.length > 0,
	vaultIsOpen: (id: string) => h.open.includes(id),
}));

vi.mock("./vek-store", () => ({
	openVaultIds: () => h.open,
	resolveActiveVaultId: async () => h.open[0] ?? null,
}));

vi.mock("../storage", () => ({
	extensionStorage: {
		getMeta: async (key: string) => (key === "vault.registry" ? h.registry : null),
	},
}));

vi.mock("./webauthn-proxy", () => ({
	runCreateCeremony: async (_req: unknown, host: CeremonyHost) =>
		h.runCreate ? h.runCreate(host) : { approved: false },
	runGetCeremony: (_req: unknown, host: CeremonyHost) =>
		h.runGet
			? h.runGet(host)
			: new Promise((resolve) => {
					h.releaseCeremony = () => resolve({ approved: true, userVerified: true });
				}),
}));

async function load() {
	vi.resetModules();
	h.handlers.clear();
	h.settlePref = undefined;
	h.applied = [];
	h.hookThrows = false;
	h.runGet = undefined;
	h.runCreate = undefined;
	h.confirmOnce = [];
	h.openedPaths = [];
	h.closedWindows = [];
	h.cards = [];
	h.open = ["v1"];
	h.entries = {};
	h.registry = { vaults: [{ id: "v1", label: "Personal", createdAt: 1 }] };
	h.verifiedIn = [];
	h.saved = [];
	h.extensionOnly.clear();
	const mod = await import("./webauthn-provider");
	mod.setProviderApplyHook(async (enabled) => {
		h.applied.push(enabled);
		if (h.hookThrows) throw new Error("attach failed: another extension is attached");
	});
	return mod;
}

/** Drive the settings toggle, as GeneralSection does through the shell. */
const setEnabled = (enabled: boolean) =>
	h.handlers.get("PASSKEY_PROVIDER_SET_ENABLED")?.({ payload: { enabled } });

describe("the provider enabled flag", () => {
	it("defaults to off, because attaching intercepts all browser WebAuthn", async () => {
		const m = await load();
		expect(m.isProviderEnabled()).toBe(false);
	});

	it("enables, runs the apply hook, and disables again", async () => {
		const m = await load();
		await setEnabled(true);
		expect(m.isProviderEnabled()).toBe(true);
		await setEnabled(false);
		expect(m.isProviderEnabled()).toBe(false);
		expect(h.applied).toEqual([true, false]);
	});

	it("keeps an explicit toggle when a slower startup read lands afterwards", async () => {
		// The load is now part of the hydration barrier the router gates dispatch on, so this
		// ordering should not arise; the module refuses it anyway, in case a future caller reads
		// the pref off that path.
		const m = await load();
		const startup = m.loadProviderEnabled(); // read pending

		await setEnabled(true); // user turns it on
		expect(m.isProviderEnabled()).toBe(true);

		h.settlePref?.(false); // the stale read finally lands
		await startup;

		expect(m.isProviderEnabled()).toBe(true); // the user's choice survives
		expect(h.applied).toEqual([true]);
	});

	it("still takes the stored value when the user has not toggled", async () => {
		const m = await load();
		const startup = m.loadProviderEnabled();
		h.settlePref?.(true);
		await startup;
		expect(m.isProviderEnabled()).toBe(true);
	});

	it("rolls the flag back when the apply hook fails", async () => {
		// Chrome's attach() fails outright if another extension holds the proxy. Leaving the flag
		// on would claim we are the provider with nothing attached, and on Firefox that flag alone
		// gates the transport.
		const m = await load();
		h.hookThrows = true;
		await expect(setEnabled(true)).rejects.toThrow(/another extension is attached/);
		expect(m.isProviderEnabled()).toBe(false);
	});

	it("rolls back to the previous value, not to off", async () => {
		const m = await load();
		await setEnabled(true);
		h.hookThrows = true;
		await expect(setEnabled(false)).rejects.toThrow();
		expect(m.isProviderEnabled()).toBe(true);
	});
});

describe("one ceremony at a time", () => {
	const req = { kind: "get" as const, rpId: "example.com", origin: "https://example.com" };

	// The corner card has one slot: a second ceremony used to replace the first's card, leaving the
	// first to auto-decline minutes later.
	it("declines a second ceremony while one is in progress, then serves the next", async () => {
		const m = await load();
		const first = m.depsForTab(1).ceremony(req);
		await Promise.resolve();
		expect(await m.depsForTab(2).ceremony(req)).toEqual({ approved: false });

		h.releaseCeremony?.();
		expect(await first).toEqual({ approved: true, userVerified: true });

		const next = m.depsForTab(1).ceremony(req);
		await Promise.resolve();
		h.releaseCeremony?.();
		expect(await next).toEqual({ approved: true, userVerified: true });
	});
});

// The site's request, its card and what answers them are all in the worker's memory.
describe("a card left on the page", () => {
	const req = { kind: "get" as const, rpId: "example.com", origin: "https://example.com" };
	afterEach(() => vi.useRealTimers());

	it("keeps the worker from stopping until the card is answered", async () => {
		const m = await load();
		vi.useFakeTimers();
		h.pings = 0;
		h.runGet = async (host) => ({ approved: (await host.showCard({})).approved });
		const pending = m.depsForTab(1).ceremony(req);
		await vi.advanceTimersByTimeAsync(100_000);
		// Chrome and Firefox stop a worker after 30 seconds with nothing to do.
		expect(h.pings).toBe(5);

		await h.handlers.get("PASSKEY_PROMPT_RESPONSE")?.({
			payload: { promptId: h.cards[0]?.promptId, approved: true },
		});
		expect(await pending).toEqual({ approved: true });
		await vi.advanceTimersByTimeAsync(100_000);
		expect(h.pings).toBe(5);
	});
});

describe("confirm it's you", () => {
	const req = { kind: "get" as const, rpId: "example.com", origin: "https://example.com" };
	const flush = () => new Promise((r) => setTimeout(r, 0));

	it("resolves the ceremony from its own verify window's answer, and only from that", async () => {
		const m = await load();
		h.runGet = async (host) => ({ approved: await host.verifyUser({}) });
		const pending = m.depsForTab(1).ceremony(req);
		await flush();

		expect(h.openedPaths).toHaveLength(1);
		const url = new URL(h.openedPaths[0] ?? "", "chrome-extension://x");
		expect(url.pathname).toBe("/passkey-verify");
		expect(url.searchParams.get("rp")).toBe("example.com");
		const answer = h.handlers.get("PASSKEY_VERIFY_RESULT");
		expect(h.extensionOnly.has(answer)).toBe(true);

		await answer?.({ payload: { id: "someone-else", verified: true, vaultId: "v1" } });
		await answer?.({ payload: { id: url.searchParams.get("id"), verified: true, vaultId: "v1" } });
		expect(await pending).toEqual({ approved: true });
	});

	it("takes a yes only for the vault it asked about", async () => {
		const m = await load();
		h.open = ["v1", "v2"];
		h.runGet = async (host) => ({ approved: await host.verifyUser({ vaultId: "v2" }) });
		for (const [vaultId, approved] of [
			["v1", false],
			[undefined, false],
			["v2", true],
		] as const) {
			const pending = m.depsForTab(1, () => true).ceremony(req);
			await flush();
			const id = new URL(h.openedPaths.at(-1) ?? "", "chrome-extension://x").searchParams.get("id");
			const reply = await h.handlers.get("PASSKEY_VERIFY_RESULT")?.({
				payload: { id, verified: true, vaultId },
			});
			expect(reply).toEqual({ ok: true, data: { signInAgain: approved } });
			expect(await pending).toMatchObject({ approved });
		}
	});

	it("goes by the once-per-unlock setting of the vault the passkey is in", async () => {
		const m = await load();
		h.open = ["v1", "v2"];
		h.confirmOnce = ["v2"];
		h.runGet = async (host) => ({
			open: await host.unlockVerifies({}),
			v1: await host.unlockVerifies({ vaultId: "v1" }),
			v2: await host.unlockVerifies({ vaultId: "v2" }),
		});
		expect(await m.depsForTab(1).ceremony(req)).toEqual({ open: false, v1: false, v2: true });
	});

	it("a no from the window is a no", async () => {
		const m = await load();
		h.runGet = async (host) => ({ approved: await host.verifyUser({}) });
		const pending = m.depsForTab(1).ceremony(req);
		await flush();
		const id = new URL(h.openedPaths[0] ?? "", "chrome-extension://x").searchParams.get("id");
		await h.handlers.get("PASSKEY_VERIFY_RESULT")?.({
			payload: { id, verified: false, vaultId: "v1" },
		});
		expect(await pending).toEqual({ approved: false });
	});

	// A key tap detaches Chrome's proxy, which ends the site's request (docs/passkey-provider.md).
	describe("when the confirm ended the site's request", () => {
		const verifying = async (host: CeremonyHost) => {
			const verified = await host.verifyUser({});
			return { approved: verified, userVerified: verified };
		};

		async function confirmed(m: Awaited<ReturnType<typeof load>>, gone: boolean, verified = true) {
			h.runGet = verifying;
			const pending = m.depsForTab(1, () => gone).ceremony(req);
			await flush();
			const id = new URL(h.openedPaths.at(-1) ?? "", "chrome-extension://x").searchParams.get("id");
			const reply = await h.handlers.get("PASSKEY_VERIFY_RESULT")?.({
				payload: { id, verified, vaultId: h.verifiedIn.at(-1) },
			});
			await pending;
			return reply;
		}

		it("tells the window to send the user back, and leaves it open", async () => {
			const m = await load();
			expect(await confirmed(m, true)).toEqual({ ok: true, data: { signInAgain: true } });
			expect(h.closedWindows).toEqual([]);
		});

		it("lets the site's next try skip the prompt, once", async () => {
			const m = await load();
			await confirmed(m, true);
			const opened = h.openedPaths.length;

			expect(await m.depsForTab(1).ceremony(req)).toEqual({ approved: true, userVerified: true });
			expect(h.openedPaths).toHaveLength(opened);

			void m.depsForTab(1).ceremony(req);
			await flush();
			expect(h.openedPaths).toHaveLength(opened + 1);
		});

		it("doesn't carry over to another origin", async () => {
			const m = await load();
			await confirmed(m, true);
			const opened = h.openedPaths.length;
			h.runGet = verifying;
			void m.depsForTab(1).ceremony({ ...req, origin: "https://sub.example.com" });
			await flush();
			expect(h.openedPaths).toHaveLength(opened + 1);
		});

		it("doesn't carry over to a passkey in another vault", async () => {
			const m = await load();
			h.open = ["v1", "v2"];
			await confirmed(m, true);
			const opened = h.openedPaths.length;
			h.runGet = async (host) => ({ approved: await host.verifyUser({ entryId: "v2/login" }) });
			void m.depsForTab(1).ceremony(req);
			await flush();
			expect(h.openedPaths).toHaveLength(opened + 1);
			expect(h.verifiedIn.at(-1)).toBe("v2");
		});

		it("expires", async () => {
			const m = await load();
			await confirmed(m, true);
			const opened = h.openedPaths.length;
			const later = Date.now() + 61_000;
			const now = vi.spyOn(Date, "now").mockReturnValue(later);
			void m.depsForTab(1).ceremony(req);
			await flush();
			now.mockRestore();
			expect(h.openedPaths).toHaveLength(opened + 1);
		});

		it("grants nothing while the site's request is still alive", async () => {
			const m = await load();
			expect(await confirmed(m, false)).toEqual({ ok: true, data: { signInAgain: false } });
			expect(h.closedWindows).toEqual([99]);
			const opened = h.openedPaths.length;
			void m.depsForTab(1).ceremony(req);
			await flush();
			expect(h.openedPaths).toHaveLength(opened + 1);
		});

		it("grants nothing for a no", async () => {
			const m = await load();
			expect(await confirmed(m, true, false)).toEqual({ ok: true, data: { signInAgain: false } });
			expect(h.closedWindows).toEqual([99]);
			const opened = h.openedPaths.length;
			void m.depsForTab(1).ceremony(req);
			await flush();
			expect(h.openedPaths).toHaveLength(opened + 1);
		});
	});
});

describe("a passkey card the user dismisses", () => {
	const req = { kind: "get" as const, rpId: "example.com", origin: "https://example.com" };
	const oneCard = async (host: CeremonyHost) => ({ approved: (await host.showCard({})).approved });
	afterEach(() => vi.useRealTimers());

	it("passes the request through", async () => {
		const m = await load();
		h.runGet = oneCard;
		const pending = m.depsForTab(1).ceremony(req);
		await new Promise((r) => setTimeout(r, 0));
		await h.handlers.get("PASSKEY_PROMPT_RESPONSE")?.({
			payload: { promptId: h.cards[0]?.promptId, approved: false },
		});
		expect(await pending).toEqual({ approved: false, passthrough: true });
	});

	it("unlike one nobody answers", async () => {
		vi.useFakeTimers();
		const m = await load();
		h.runGet = oneCard;
		const pending = m.depsForTab(1).ceremony(req);
		await vi.advanceTimersByTimeAsync(150_000);
		expect(await pending).toEqual({ approved: false });
	});
});

describe("with several vaults open", () => {
	const req = { kind: "create" as const, rpId: "example.com", origin: "https://example.com" };
	const LABELS = { v1: { name: "Personal", color: "leaf" }, v2: { name: "Family" } };
	const entry = (id: string) => ({ id, type: "login", name: "Example", urls: [], username: "" });

	async function loadSeveral() {
		const m = await load();
		(await import("@core/dev-flags")).setOverride("severalVaults", true);
		h.open = ["v1", "v2"];
		h.registry = {
			vaults: [
				{ id: "v1", label: "Personal", createdAt: 1, color: "leaf" },
				{ id: "v2", label: "Family", createdAt: 2 },
				{ id: "v3", label: "Work", createdAt: 3 },
			],
		};
		return m;
	}

	/** The card shown for these options. */
	async function cardFor(
		m: Awaited<ReturnType<typeof load>>,
		opts: Parameters<CeremonyHost["showCard"]>[0],
	) {
		h.runCreate = async (host) => host.showCard(opts);
		void m.depsForTab(1).ceremony(req);
		await vi.waitFor(() => expect(h.cards).not.toEqual([]));
		return h.cards[0];
	}

	it("reads them all, each entry under its own vault's name, and does without one it can't read", async () => {
		const m = await loadSeveral();
		h.entries = { v1: [entry("same")], v2: [entry("same"), entry("b")] };
		const ids = async () => (await m.depsForTab(1).loadEntries()).map((e) => e.id);
		expect(await ids()).toEqual(["v1/same", "v2/same", "v2/b"]);
		h.entries = { v1: null, v2: [entry("b")] };
		expect(await ids()).toEqual(["v2/b"]);
		h.entries = { v1: null, v2: null };
		await expect(ids()).rejects.toThrow();
	});

	it("says which vault each login on the card is in, and starts a new one beside them", async () => {
		const card = await cardFor(await loadSeveral(), {
			candidates: [{ id: "v2/b", name: "Example", username: "sam" }],
		});
		expect(card?.candidates).toEqual([
			{ id: "v2/b", name: "Example", username: "sam", vault: LABELS.v2 },
		]);
		expect(card?.vaultId).toBe("v2");
		expect(card?.vaults).toEqual([
			{ id: "v1", ...LABELS.v1, locked: false },
			{ id: "v2", ...LABELS.v2, locked: false },
			{ id: "v3", name: "Work", locked: true },
		]);
	});

	it("offers no choice for a login that is there already", async () => {
		const card = await cardFor(await loadSeveral(), {
			existingLogin: { id: "v1/a", name: "Example" },
		});
		expect(card).toMatchObject({ existingLoginName: "Example", existingLoginVault: LABELS.v1 });
		expect(card).not.toHaveProperty("vaults");
	});

	it("takes the vault picked on the card only when the card could list it", async () => {
		const m = await loadSeveral();
		h.registry = {
			vaults: [
				{ id: "v1", label: "Personal", createdAt: 1 },
				{ id: "v2", label: "Family", createdAt: 2 },
				{ id: "v3", label: "Old", createdAt: 3, hidden: { at: 1, blobHash: "h", into: "v1" } },
			],
		};
		const replyTo = async (vaultId: unknown) => {
			h.cards = [];
			h.runCreate = async (host) => host.showCard({ candidates: [] });
			const reply = m.depsForTab(1).ceremony(req);
			await vi.waitFor(() => expect(h.cards).toHaveLength(1));
			await h.handlers.get("PASSKEY_PROMPT_RESPONSE")?.({
				payload: { promptId: h.cards[0]!.promptId, approved: true, vaultId },
			});
			return reply;
		};
		expect(await replyTo("v2")).toMatchObject({ approved: true, vaultId: "v2" });
		expect(await replyTo(undefined)).toMatchObject({ approved: true });
		for (const vaultId of ["v3", "nope", "", 7, null]) {
			expect(await replyTo(vaultId)).toEqual({ approved: false });
		}
	});

	it("saves into the vault of the login picked, or the one picked for a new login", async () => {
		const m = await loadSeveral();
		const { savePlacement } = m.depsForTab(1);
		const passkey = {} as never;
		await savePlacement({ kind: "attach", entryId: "v2/b", passkey });
		await savePlacement({ kind: "create", data: {} as never }, "v2");
		expect(h.saved).toEqual([
			{ plan: { kind: "attach", entryId: "b", passkey }, vaultId: "v2" },
			{ plan: { kind: "create", data: {} }, vaultId: "v2" },
		]);
		h.open = ["v1"];
		await expect(
			(async () => savePlacement({ kind: "create", data: {} as never }, "v2"))(),
		).rejects.toThrow("vault locked");
		await expect(
			(async () => savePlacement({ kind: "attach", entryId: "v2/b", passkey }))(),
		).rejects.toThrow("vault locked");
		expect(h.saved).toHaveLength(2);
	});
});
