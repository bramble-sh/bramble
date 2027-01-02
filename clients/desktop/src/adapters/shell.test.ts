import { beforeEach, describe, expect, it, vi } from "vitest";

// Issue #27 on desktop: before the app records a new active vault, the mailbox and P2P must both
// have stopped writing to the old one, the mailbox first.

const h = vi.hoisted(() => ({
	order: [] as string[],
	calls: [] as { cmd: string; args: unknown }[],
	replies: {} as Record<string, unknown>,
	streamed: [] as unknown[],
	meta: new Map<string, unknown>(),
	/** The vaults that are open. */
	open: new Set<string>(),
	navigate: null as ((e: { payload: unknown }) => void) | null,
	focused: false,
	onFocus: null as ((e: { payload: boolean }) => void) | null,
	unlistened: 0,
}));

vi.mock("@tauri-apps/api/window", () => ({
	getCurrentWindow: () => ({
		isFocused: async () => h.focused,
		onFocusChanged: async (cb: (e: { payload: boolean }) => void) => {
			h.onFocus = cb;
			return () => {
				h.unlistened++;
			};
		},
	}),
}));

vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.0.0" }));
vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args: unknown) => {
		h.calls.push({ cmd, args });
		return h.replies[cmd] ?? null;
	},
}));
vi.mock("@tauri-apps/api/event", () => ({
	listen: async (event: string, cb: (e: { payload: unknown }) => void) => {
		if (event === "navigate") h.navigate = cb;
		return () => {};
	},
}));
vi.mock("../sync/bus", () => ({ onSyncEvent: () => () => {}, onSyncStatus: () => () => {} }));
vi.mock("../sync/keys", () => ({
	signRoster: vi.fn(),
	syncAdmissionPublicKey: vi.fn(),
	syncAdmissionSign: vi.fn(),
	syncDevicePublicKey: vi.fn(),
	syncSigningPublicKey: vi.fn(),
}));
vi.mock("../sync/transport", () => ({
	approveEnrollment: vi.fn(),
	claimShortCode: vi.fn(),
	getPendingEnrollApproval: vi.fn(),
	resetSyncState: vi.fn(),
	startEnrollInvite: vi.fn(),
	startEnrollJoin: vi.fn(),
	stopEnrollInvite: vi.fn(),
	stopSync: vi.fn(),
}));
vi.mock("./stream", () => ({
	streamInto: async (id: unknown) => {
		h.streamed.push(id);
		return null;
	},
}));
vi.mock("./updates", () => ({
	canSelfUpdate: () => false,
	desktopUpdates: {},
	resolveUpdatability: async () => {},
}));
vi.mock("../sync/roster", () => ({
	rosterChangedHere: async () => {},
	restartRosterSync: async () => {},
	ACTIVE_VAULT_KEY: "active-vault",
	retargetActiveVault: async (next: string | null) => {
		h.order.push(`p2p:${next}`);
	},
}));
vi.mock("./storage", () => ({
	desktopStorage: {
		getMeta: async (key: string) => h.meta.get(key),
		setMeta: async (key: string, value: unknown) => {
			h.meta.set(key, value);
			h.order.push(`record:${key}=${value}`);
		},
		removeMeta: async (key: string) => {
			h.order.push(`remove:${key}`);
		},
	},
}));
vi.mock("./crypto", () => ({
	cryptoFor: (vaultId: string) => ({ isLocked: async () => !h.open.has(vaultId) }),
}));
vi.mock("../sync/mailbox", () => ({
	mailboxVaultSwitching: (next: string | null) => h.order.push(`mailbox:${next}`),
	mailboxDriver: {
		syncNow: async () => "synced",
		members: async () => [{ sigKey: "K", status: "active", lastCheckedDay: 1 }],
	},
}));

const { desktopShell } = await import("./shell");
const { onVaultStateChange } = await import("./vault-session");

beforeEach(() => {
	h.order.length = 0;
	h.calls = [];
	h.replies = {};
	h.streamed = [];
	h.meta.clear();
	h.open.clear();
});

// The shell asks where in its own save dialog and hands back a grant: the webview never names
// the path an export is written to.
describe("the desktop shell's exports", () => {
	const args = (cmd: string) => h.calls.find((c) => c.cmd === cmd)?.args;

	it("asks the shell where, and writes there by its grant", async () => {
		h.replies.shell_choose_save = "w1";
		await expect(
			desktopShell.exportBytes?.("vault.bramble", new Uint8Array([1, 2]), ""),
		).resolves.toBe(true);
		expect(args("shell_choose_save")).toEqual({ suggestedName: "vault.bramble" });
		expect(args("shell_export_bytes")).toEqual({ target: "w1", bytes: [1, 2] });
	});

	it("copies a KeePass export and streams a backup to the same kind of grant", async () => {
		h.replies.shell_choose_save = "w2";
		await expect(
			desktopShell.exportBytes?.("v.kdbx", { path: "/cache/open/kdbx-1/v.kdbx" } as never, ""),
		).resolves.toBe(true);
		expect(args("files_export_kdbx")).toEqual({ src: "/cache/open/kdbx-1/v.kdbx", target: "w2" });

		h.replies.shell_choose_save = "w3";
		h.replies.shell_export_open = 7;
		const source = { size: 3, read: async () => new Uint8Array(3) };
		await expect(desktopShell.exportBytes?.("big.bramble", source, "")).resolves.toBe(true);
		expect(args("shell_export_open")).toEqual({ target: "w3", size: 3 });
		expect(h.streamed).toEqual([7]);
	});

	// Nothing was saved, so nothing may say it was: the dialog would otherwise go on to "File saved".
	it("writes nothing when the user cancels the dialog, and says so", async () => {
		h.replies.shell_choose_save = null;
		await expect(
			desktopShell.exportBytes?.("vault.bramble", new Uint8Array([1]), ""),
		).resolves.toBe(false);
		expect(h.calls.map((c) => c.cmd)).toEqual(["shell_choose_save"]);
	});
});

// The panel searches every open vault, and entry ids can repeat between them.
it("passes on which vault the panel's entry is in", async () => {
	const asked: unknown[][] = [];
	desktopShell.onNavigateRequest?.((...args) => asked.push(args));
	h.navigate?.({ payload: { href: "/vault/e1", vaultId: "vault-b" } });
	expect(asked).toEqual([["/vault/e1", "vault-b"]]);
});

describe("the desktop shell and the mailbox", () => {
	it("stops the mailbox, then P2P, before recording the new active vault", async () => {
		await desktopShell.setActiveVault?.("vault-b");
		expect(h.order).toEqual(["mailbox:vault-b", "p2p:vault-b", "record:active-vault=vault-b"]);
	});

	it("does the same when no vault is active", async () => {
		await desktopShell.setActiveVault?.(null);
		expect(h.order).toEqual(["mailbox:null", "p2p:null", "remove:active-vault"]);
	});

	// Sync and the mailbox serve one vault at a time, and one open already has no unlock to start them.
	it("says an open vault switched to has opened, once the old one's sync has stopped", async () => {
		const off = onVaultStateChange((locked) => h.order.push(locked ? "locked" : "opened"));
		h.open.add("vault-b");
		await desktopShell.setActiveVault?.("vault-b");
		expect(h.order.at(-1)).toBe("opened");
		h.order.length = 0;
		await desktopShell.setActiveVault?.("vault-b");
		expect(h.order).not.toContain("opened");
		off();
	});

	it("asks the mailbox for a round and for its members", async () => {
		expect(await desktopShell.mailboxSyncNow?.()).toBe("synced");
		expect(await desktopShell.mailboxMembers?.()).toEqual([
			{ sigKey: "K", status: "active", lastCheckedDay: 1 },
		]);
	});
});

// #382: an auto-lock behind other apps put Windows Hello up over them, every 15 minutes. "Unlock
// on open" waits for the app to be active, and on desktop that is the window having focus.
describe("the desktop shell's app state", () => {
	it("reports the window's focus, now and as it changes", async () => {
		h.focused = false;
		const seen: boolean[] = [];
		const stop = desktopShell.onAppStateChange?.((active) => seen.push(active));
		await vi.waitFor(() => expect(h.onFocus).not.toBeNull());
		await vi.waitFor(() => expect(seen).toEqual([false]));

		h.onFocus?.({ payload: true });
		h.onFocus?.({ payload: false });
		expect(seen).toEqual([false, true, false]);

		stop?.();
		await vi.waitFor(() => expect(h.unlistened).toBe(1));
	});
});
