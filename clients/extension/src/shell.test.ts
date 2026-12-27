import type { ShellAdapter } from "@core/adapters/shell";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.resetModules();
});

// An https stand-in: Node's URL gives chrome-extension:// the origin "null".
const EXT_ORIGIN = "https://extension.example";
const getURL = (path: string) => `${EXT_ORIGIN}/${path}`;

/** The popup's shell with the active tab on `url`. */
async function shellOnTab(url: string) {
	vi.stubGlobal("chrome", {
		runtime: { getManifest: () => ({ name: "Bramble", version: "0.0.0" }), getURL },
		tabs: { query: vi.fn(async () => [{ url }]) },
	});
	return (await import("./shell")).extensionShell;
}

describe("matchCurrentTab (the vault list's matches for this site)", () => {
	const LOGINS = [
		{
			id: "dsm",
			urls: ["http://nas.local:5000"],
			urlMatches: undefined,
			subdomainMatch: "exact" as const,
		},
		{
			id: "portainer",
			urls: ["http://nas.local:9000"],
			urlMatches: undefined,
			subdomainMatch: "exact" as const,
		},
		{
			id: "any-port",
			urls: ["https://nas.local"],
			urlMatches: undefined,
			subdomainMatch: "exact" as const,
		},
		{ id: "default", urls: ["http://nas.local:9000"], urlMatches: undefined },
	];

	it("floats only the exact logins saved for the tab's port", async () => {
		const shell = await shellOnTab("http://nas.local:5000/webman/index.cgi");
		expect(await shell.matchCurrentTab(LOGINS)).toEqual(["dsm", "any-port", "default"]);
	});

	it("reads a tab with no port as its scheme's default", async () => {
		const shell = await shellOnTab("http://nas.local/");
		expect(await shell.matchCurrentTab(LOGINS)).toEqual(["any-port", "default"]);
	});

	it("matches per-URI rules against the full tab URL while keeping getCurrentTabOrigin as origin", async () => {
		const shell = await shellOnTab("https://example.com/app/login?next=home");
		expect(await shell.getCurrentTabOrigin()).toBe("https://example.com");
		const entries: Parameters<ShellAdapter["matchCurrentTab"]>[0] = [
			{
				id: "exact-hit",
				urls: ["https://example.com/app/login?next=home"],
				urlMatches: { "https://example.com/app/login?next=home": "exact" },
			},
			{
				id: "exact-miss",
				urls: ["https://example.com/app/login"],
				urlMatches: { "https://example.com/app/login": "exact" },
			},
			{
				id: "prefix-hit",
				urls: ["https://example.com/app/"],
				urlMatches: { "https://example.com/app/": "startsWith" },
			},
			{
				id: "never",
				urls: ["https://example.com/app/login?next=home"],
				urlMatches: { "https://example.com/app/login?next=home": "never" },
			},
		];
		expect(await shell.matchCurrentTab(entries)).toEqual(["exact-hit", "prefix-hit"]);
	});
});

describe("launchLogin", () => {
	async function shellWith(sendMessage: (msg: unknown) => Promise<unknown>) {
		const open = vi.fn();
		vi.stubGlobal("window", { open });
		vi.stubGlobal("chrome", {
			runtime: { getManifest: () => ({ name: "Bramble", version: "0.0.0" }), getURL, sendMessage },
		});
		return { shell: (await import("./shell")).extensionShell, open };
	}
	const URL_ = "https://example.com/login";

	it("asks the background to open and fill", async () => {
		const sendMessage = vi.fn(async () => ({ ok: true }));
		const { shell, open } = await shellWith(sendMessage);
		await shell.launchLogin?.("e1", URL_);
		expect(sendMessage).toHaveBeenCalledWith({
			type: "AUTOFILL_LAUNCH",
			payload: { entryId: "e1", url: URL_ },
		});
		expect(open).not.toHaveBeenCalled();
	});

	it("opens the page itself when the background can't be reached", async () => {
		const { shell, open } = await shellWith(async () => {
			throw new Error("no receiver");
		});
		await shell.launchLogin?.("e1", URL_);
		expect(open).toHaveBeenCalledWith(URL_, "_blank", "noopener,noreferrer");
	});

	it("opens the page itself when the background refuses", async () => {
		const { shell, open } = await shellWith(async () => ({ ok: false, error: "invalid_request" }));
		await shell.launchLogin?.("e1", URL_);
		expect(open).toHaveBeenCalledWith(URL_, "_blank", "noopener,noreferrer");
	});
});

// Issue #230.
describe("sync now and the sync log", () => {
	function stubRuntime(sendMessage: (msg: unknown) => Promise<unknown>) {
		const listeners: ((msg: unknown) => void)[] = [];
		vi.stubGlobal("chrome", {
			runtime: {
				getManifest: () => ({ name: "Bramble", version: "0.0.0" }),
				getURL,
				sendMessage,
				onMessage: {
					addListener: (cb: (msg: unknown) => void) => listeners.push(cb),
					removeListener: () => {},
				},
			},
		});
		return listeners;
	}

	it("asks the background to restart sync", async () => {
		const sendMessage = vi.fn(async () => ({ ok: true }));
		stubRuntime(sendMessage);
		const shell = (await import("./shell")).extensionShell;
		await shell.syncNow?.();
		expect(sendMessage).toHaveBeenCalledWith({ type: "SYNC_RESTART" });
	});

	it("says why when the background refuses", async () => {
		stubRuntime(async () => ({ ok: false, error: "the vault is locked" }));
		const shell = (await import("./shell")).extensionShell;
		await expect(shell.syncNow?.()).rejects.toThrow("the vault is locked");
	});

	it("passes each status line on with the time the host logged it", async () => {
		const listeners = stubRuntime(async () => ({ ok: true }));
		const shell = (await import("./shell")).extensionShell;
		const seen: [string, number][] = [];
		shell.onSyncStatus((status, at) => seen.push([status, at]));
		for (const cb of listeners)
			cb({ type: "SYNC_STATUS", payload: { status: "relay connected", at: 1_000 } });
		expect(seen).toEqual([["relay connected", 1_000]]);
	});
});

describe("claiming a short code", () => {
	const code = { room: "4821", secret: "73914562830", relayUrl: null };
	async function shellWith(sendMessage: (msg: unknown) => Promise<unknown>) {
		vi.stubGlobal("chrome", {
			runtime: { getManifest: () => ({ name: "Bramble", version: "0.0.0" }), getURL, sendMessage },
		});
		return (await import("./shell")).extensionShell;
	}

	it("returns the full code the sync host fetched", async () => {
		const sendMessage = vi.fn(async () => ({ ok: true, data: "bramble-pair-1.e30=" }));
		const shell = await shellWith(sendMessage);
		await expect(shell.claimShortCode?.(code)).resolves.toBe("bramble-pair-1.e30=");
		expect(sendMessage).toHaveBeenCalledWith({ type: "SYNC_SHORT_CODE_CLAIM", payload: code });
	});

	it("throws the host's message for the user", async () => {
		const shell = await shellWith(async () => ({
			ok: false,
			error: "That code didn't work. Check it and try again.",
		}));
		await expect(shell.claimShortCode?.(code)).rejects.toThrow(
			"That code didn't work. Check it and try again.",
		);
	});
});

describe("onPopOutReuse (another view pops out while this window is open)", () => {
	type Listener = (msg: unknown, sender: unknown, respond: (r: unknown) => void) => unknown;
	const FROM_BACKGROUND = { origin: EXT_ORIGIN };
	const handoff = { path: "/settings?tab=backups" };

	async function detachedWindow(id: number) {
		const listeners: Listener[] = [];
		vi.stubGlobal("window", { location: { search: "?detached=1" } });
		vi.stubGlobal("chrome", {
			runtime: {
				getManifest: () => ({ name: "Bramble", version: "0.0.0" }),
				getURL,
				onMessage: {
					addListener: (cb: Listener) => listeners.push(cb),
					removeListener: () => {},
				},
			},
			windows: { getCurrent: vi.fn(async () => ({ id })) },
		});
		const shell = (await import("./shell")).extensionShell;
		const callback = vi.fn(() => true);
		shell.onPopOutReuse?.(callback);
		// The window's own id arrives asynchronously.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const deliver = (msg: unknown, sender: unknown = FROM_BACKGROUND) => {
			const respond = vi.fn();
			listeners[0]?.(msg, sender, respond);
			return respond;
		};
		return { callback, deliver };
	}

	it("answers for its own window", async () => {
		const { callback, deliver } = await detachedWindow(999);
		const respond = deliver({ type: "POPOUT_REUSE", payload: { windowId: 999, handoff } });
		expect(callback).toHaveBeenCalledWith(handoff);
		expect(respond).toHaveBeenCalledWith({ ok: true, data: true });
	});

	it("stays out of a request for another window", async () => {
		const { callback, deliver } = await detachedWindow(999);
		const respond = deliver({ type: "POPOUT_REUSE", payload: { windowId: 5, handoff } });
		expect(callback).not.toHaveBeenCalled();
		expect(respond).not.toHaveBeenCalled();
	});

	it("ignores a content script", async () => {
		const { callback, deliver } = await detachedWindow(999);
		const page = { origin: "https://example.com", tab: { id: 4 } };
		deliver({ type: "POPOUT_REUSE", payload: { windowId: 999, handoff } }, page);
		expect(callback).not.toHaveBeenCalled();
	});
});

describe("sync events reach the popup only from the extension itself", () => {
	it("ignores one a web page's content script sent", async () => {
		type Listener = (msg: unknown, sender: unknown) => unknown;
		const listeners: Listener[] = [];
		vi.stubGlobal("chrome", {
			runtime: {
				getManifest: () => ({ name: "Bramble", version: "0.0.0" }),
				getURL,
				onMessage: {
					addListener: (cb: Listener) => listeners.push(cb),
					removeListener: () => {},
				},
			},
		});
		const shell = (await import("./shell")).extensionShell;
		const seen: unknown[] = [];
		shell.onSyncEvent((ev) => seen.push(ev));
		const event = { type: "SYNC_EVENT", payload: { kind: "enrolled", entryJson: "{}" } };
		for (const cb of listeners) cb(event, { origin: "https://page.example", tab: { id: 1 } });
		expect(seen).toEqual([]);
		for (const cb of listeners) cb(event, { origin: EXT_ORIGIN });
		expect(seen).toHaveLength(1);
	});
});
