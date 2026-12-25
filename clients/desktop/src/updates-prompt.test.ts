import { UPDATE_CHECK_INTERVAL_MS, UPDATE_RETRY_MS } from "@core/app/app-update";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The unasked update nudge. The download and the signature check belong to Tauri; what is
// under test is the decision around them, because that is where a prompt turns into a nuisance:
// asking when there is nothing to install, asking again about a version already declined, or
// downloading something the user did not agree to.

const h = vi.hoisted(() => ({
	available: null as { version: string } | null,
	checkFails: false,
	/** What ask() returns, i.e. what the user clicked. */
	accept: true,
	asked: [] as { body: string; title?: string }[],
	installs: 0,
	navigations: [] as string[],
	meta: new Map<string, unknown>(),
	/** Non-decision dialogs: "up to date", errors. */
	messages: [] as { body: string; title?: string }[],
	listeners: new Map<string, () => void>(),
	/** False for a .deb install, where apt owns updates and the updater cannot apply one. */
	selfUpdatable: true,
	/** The Settings toggle. */
	checkOnLaunch: true,
	/** Requests for the update manifest, which is what the toggle promises to stop. */
	checks: 0,
	focused: true,
	onFocus: undefined as ((event: { payload: boolean }) => void) | undefined,
	onProgress: undefined as ((fraction: number | null | undefined) => void) | undefined,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
	ask: async (body: string, opts?: { title?: string }) => {
		h.asked.push({ body, title: opts?.title });
		return h.accept;
	},
	message: async (body: string, opts?: { title?: string }) => {
		h.messages.push({ body, title: opts?.title });
	},
}));

vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.1.0" }));

vi.mock("@tauri-apps/api/event", () => ({
	emit: async (_name: string, payload: { href: string }) => {
		h.navigations.push(payload.href);
	},
	listen: async (name: string, cb: () => void) => {
		h.listeners.set(name, cb);
		return () => h.listeners.delete(name);
	},
}));

vi.mock("@tauri-apps/api/window", () => ({
	getCurrentWindow: () => ({
		isFocused: async () => h.focused,
		onFocusChanged: async (cb: (event: { payload: boolean }) => void) => {
			h.onFocus = cb;
			return () => {};
		},
	}),
}));

vi.mock("./backup", () => ({ TICK_EVENT: "backup://tick" }));

vi.mock("./adapters/updates", () => ({
	canSelfUpdate: () => h.selfUpdatable,
	desktopUpdates: {
		check: async () => {
			h.checks++;
			if (h.checkFails) throw new Error("offline");
			return h.available;
		},
		checkOnLaunch: async () => h.checkOnLaunch,
		onProgress: (cb: (fraction: number | null | undefined) => void) => {
			h.onProgress = cb;
			return () => {};
		},
		install: async () => {
			h.installs++;
		},
	},
}));

vi.mock("./adapters/storage", () => ({
	desktopStorage: {
		getMeta: async (k: string) => h.meta.get(k),
		setMeta: async (k: string, v: unknown) => {
			h.meta.set(k, v);
		},
	},
}));

import { listenForMenuUpdateCheck, startUpdateChecks } from "./updates-prompt";

/** Runs the scheduled offer and lets its promise chain settle. */
async function launch(): Promise<void> {
	startUpdateChecks();
	await vi.runAllTimersAsync();
}

const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** The shell's five-minute tick. */
async function tick(): Promise<void> {
	h.listeners.get("backup://tick")?.();
	await vi.runAllTimersAsync();
}

async function focus(): Promise<void> {
	h.focused = true;
	h.onFocus?.({ payload: true });
	await vi.runAllTimersAsync();
}

beforeEach(() => {
	vi.useFakeTimers();
	h.available = { version: "1.2.0" };
	h.selfUpdatable = true;
	h.checkOnLaunch = true;
	h.checks = 0;
	h.checkFails = false;
	h.accept = true;
	h.asked = [];
	h.installs = 0;
	h.navigations = [];
	h.meta = new Map();
	h.messages = [];
	h.listeners = new Map();
	h.focused = true;
});

/** Fire the menu item and let its promise chain settle. */
async function menuCheck(): Promise<void> {
	listenForMenuUpdateCheck();
	await vi.runAllTimersAsync();
	h.listeners.get("check-for-updates")?.();
	await vi.runAllTimersAsync();
}

describe("startUpdateChecks", () => {
	it("says nothing when there is no update", async () => {
		h.available = null;
		await launch();

		expect(h.asked).toHaveLength(0);
		expect(h.installs).toBe(0);
	});

	it("asks before installing, and names the version", async () => {
		// Accepting restarts the app, so it is a question rather than something done quietly. The
		// version is in the sentence because "an update is available" is not enough to decide on.
		await launch();

		expect(h.asked).toHaveLength(1);
		expect(h.asked[0]?.body).toContain("1.2.0");
		expect(h.installs).toBe(1);
	});

	it("opens Settings before it starts, so the download is visible", async () => {
		// A system dialog cannot show progress. Without this the app looks idle while it downloads
		// itself and then restarts without warning.
		await launch();

		expect(h.navigations).toEqual(["/settings?tab=about"]);
	});

	it("does not install when the user says Later", async () => {
		h.accept = false;
		await launch();

		expect(h.installs).toBe(0);
	});

	it("drops a declined version rather than asking every launch", async () => {
		// Re-asking about something already refused is how a prompt teaches people to dismiss it
		// without reading, which costs the one that actually matters later.
		h.accept = false;
		await launch();
		expect(h.asked).toHaveLength(1);

		pass(UPDATE_CHECK_INTERVAL_MS);
		await launch();
		expect(h.checks).toBe(2);
		expect(h.asked).toHaveLength(1);
	});

	it("asks again once a newer version appears", async () => {
		h.accept = false;
		await launch();

		h.available = { version: "1.3.0" };
		h.accept = true;
		pass(UPDATE_CHECK_INTERVAL_MS);
		await launch();

		expect(h.asked).toHaveLength(2);
		expect(h.installs).toBe(1);
	});

	it("stays quiet when the check fails", async () => {
		// Offline on launch is ordinary. Settings still has a Check button that reports the reason.
		h.checkFails = true;
		await expect(launch()).resolves.toBeUndefined();

		expect(h.asked).toHaveLength(0);
	});

	it("says so when a check from the menu finds nothing", async () => {
		// A check someone asked for that answers with silence is a check that looks broken.
		h.available = null;
		await menuCheck();

		expect(h.messages).toHaveLength(1);
		expect(h.messages[0]?.body).toContain("1.1.0");
	});

	it("re-offers a version already dismissed, when asked from the menu", async () => {
		// The launch prompt stays quiet about a declined version. Asking again is the entire point
		// of the menu item, so the dismissal must not silence it too.
		h.accept = false;
		await launch();
		expect(h.asked).toHaveLength(1);

		h.accept = true;
		await menuCheck();

		expect(h.asked).toHaveLength(2);
		expect(h.installs).toBe(1);
	});

	it("reports a failed check from the menu instead of swallowing it", async () => {
		h.checkFails = true;
		await menuCheck();

		expect(h.messages).toHaveLength(1);
		expect(h.messages[0]?.title).toMatch(/failed/i);
	});

	it("does not ask if the window closed first", async () => {
		const cancel = startUpdateChecks();
		cancel();
		await vi.runAllTimersAsync();

		expect(h.asked).toHaveLength(0);
	});

	// A .deb or .rpm is updated by apt, and the updater cannot replace a dpkg-managed binary.
	// Prompting anyway would tell someone they are out of date and hand them no way to act on it,
	// which is worse than staying quiet.
	it("stays quiet where a package manager owns the install", async () => {
		h.selfUpdatable = false;
		await launch();

		expect(h.asked).toHaveLength(0);
		expect(h.installs).toBe(0);
	});

	// The privacy policy promises this one can be refused. Not asking the user is not enough: the
	// request itself must not happen, since the request is what the promise is about.
	it("makes no request at all when the user turned the check off", async () => {
		h.checkOnLaunch = false;
		await launch();

		expect(h.checks).toBe(0);
		expect(h.asked).toHaveLength(0);
	});

	it("checks once a day while it keeps running", async () => {
		h.available = null;
		await launch();
		await tick();
		expect(h.checks).toBe(1);

		pass(UPDATE_CHECK_INTERVAL_MS);
		await tick();
		await tick();
		expect(h.checks).toBe(2);
	});

	it("does not check again when reopened the same day", async () => {
		h.available = null;
		await launch();
		await launch();
		expect(h.checks).toBe(1);
	});

	it("waits an hour after a failed check", async () => {
		h.checkFails = true;
		await launch();
		await tick();
		expect(h.checks).toBe(1);

		h.checkFails = false;
		pass(UPDATE_RETRY_MS);
		await tick();
		expect(h.checks).toBe(2);
		expect(h.asked).toHaveLength(1);
	});

	it("holds what it finds until the window is in front", async () => {
		h.focused = false;
		await launch();
		await tick();
		expect(h.checks).toBe(1);
		expect(h.asked).toHaveLength(0);

		await focus();
		expect(h.asked).toHaveLength(1);
		expect(h.checks).toBe(1);
	});

	it("checks again on the next launch if it quit before offering", async () => {
		h.focused = false;
		await launch();
		h.focused = true;
		await launch();
		expect(h.checks).toBe(2);
		expect(h.asked).toHaveLength(1);
	});

	it("makes no request when the window comes to the front", async () => {
		h.available = null;
		await launch();
		pass(UPDATE_CHECK_INTERVAL_MS);
		await focus();
		expect(h.checks).toBe(1);
	});

	it("does not ask over a download already running", async () => {
		startUpdateChecks();
		h.onProgress?.(0.5);
		await vi.runAllTimersAsync();
		expect(h.asked).toHaveLength(0);

		h.onProgress?.(undefined);
		await tick();
		expect(h.asked).toHaveLength(1);
	});

	it("still checks from the menu with the launch check off", async () => {
		// Off means "not unless I ask", and the menu item is asking.
		h.checkOnLaunch = false;
		await menuCheck();

		expect(h.checks).toBe(1);
		expect(h.asked).toHaveLength(1);
	});
});
