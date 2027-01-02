import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type BackgroundHarness,
	extensionSender,
	loadBackground,
	pageSender,
	TEST_VEK_KEY,
	TWO_VAULTS,
} from "../test/test-harness";

afterEach(() => {
	vi.unstubAllGlobals();
});

const HANDOFF_KEY = "popout.handoff";
const UNLOCK_WINDOW_KEY = "popout.unlockWindowId";
const CORNER_HANDOFF_KEY = "cornerPrompt.handoff";
const ACTIVE_KEY = "vault.activeId";
const LAST_OPENED_KEY = "vault.lastOpenedId";

describe("POPOUT_OPEN", () => {
	it("stashes the handoff before creating the detached window", async () => {
		const bg = await loadBackground();
		const { resp } = await bg.send(
			{ type: "POPOUT_OPEN", payload: { handoff: { draft: "x" } } },
			extensionSender,
		);
		expect(resp).toEqual({ ok: true });
		expect(bg.state.session[HANDOFF_KEY]).toEqual({ draft: "x" });
		expect(bg.state.windowsCreated).toHaveLength(1);
		expect(bg.state.windowsCreated[0]?.url).toContain("popup.html?detached=1");
	});

	it("clears any stale handoff when none is supplied", async () => {
		const bg = await loadBackground({ sessionSeed: { [HANDOFF_KEY]: { stale: true } } });
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		expect(bg.state.session[HANDOFF_KEY]).toBeUndefined();
		expect(bg.state.windowsCreated).toHaveLength(1);
	});

	it("focuses the open pop-out instead of opening a second one", async () => {
		const bg = await loadBackground();
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		expect(bg.state.windowsCreated).toHaveLength(1);
		// windows.create returns id 999; the second request should find and focus it.
		const { resp } = await bg.send(
			{ type: "POPOUT_OPEN", payload: {} },
			pageSender("example.com", 4),
		);
		expect(resp).toEqual({ ok: true });
		expect(bg.state.windowsCreated).toHaveLength(1); // no duplicate
		expect(bg.chrome.windows.update).toHaveBeenCalledWith(
			999,
			expect.objectContaining({ focused: true }),
		);
	});

	it("opens a fresh window when the tracked one was closed while the worker slept", async () => {
		const bg = await loadBackground();
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		expect(bg.state.windowsCreated).toHaveLength(1);
		// The tracked window no longer exists: windows.get now rejects for every id.
		bg.chrome.windows.get = vi.fn(async () => {
			throw new Error("No window with id 999");
		});
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		expect(bg.state.windowsCreated).toHaveLength(2);
	});

	it("opens a fresh window for a draft handoff even when one is already open", async () => {
		const bg = await loadBackground();
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		expect(bg.state.windowsCreated).toHaveLength(1);
		// A draft would be lost if we focused the already-booted window, so a new one opens.
		const { resp } = await bg.send(
			{
				type: "POPOUT_OPEN",
				payload: { handoff: { path: "/vault/new", draft: { pw: "s3cret" } } },
			},
			extensionSender,
		);
		expect(resp).toEqual({ ok: true });
		expect(bg.state.windowsCreated).toHaveLength(2);
		expect(bg.state.session[HANDOFF_KEY]).toEqual({ path: "/vault/new", draft: { pw: "s3cret" } });
	});

	it("takes no route, draft or vault from a page", async () => {
		const bg = await loadBackground();
		const handoff = { path: "/settings/danger", draft: { pw: "x" }, vaultId: "v2" };
		const { resp } = await bg.send(
			{ type: "POPOUT_OPEN", payload: { handoff } },
			pageSender("example.com", 4),
		);
		expect(resp).toEqual({ ok: true });
		expect(bg.state.windowsCreated).toHaveLength(1);
		expect(bg.state.session[HANDOFF_KEY]).toBeUndefined();
	});

	// #213: the page dropdown's "new login" row names a reason, and the background picks the route.
	it("opens the new-login form for the new-login reason, ignoring any path a page supplies", async () => {
		const bg = await loadBackground();
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		const { resp } = await bg.send(
			{
				type: "POPOUT_OPEN",
				payload: { reason: "new-login", handoff: { path: "/settings/danger" } },
			},
			pageSender("example.com", 4),
		);
		expect(resp).toEqual({ ok: true });
		expect(bg.state.session[HANDOFF_KEY]).toEqual({ path: "/vault/new/login" });
		// A window already open would drop the route, so this one opens fresh.
		expect(bg.state.windowsCreated).toHaveLength(2);
	});

	it("falls back to an unpositioned window when Chrome rejects the bounds", async () => {
		// Anchored beside a window near the screen edge, the computed bounds can land off-screen and
		// Chrome rejects the whole create ("must be at least 50% within visible screen space"),
		// which silently took the pop-out down with it. Retry without them.
		const bg = await loadBackground();
		let first = true;
		bg.chrome.windows.create = vi.fn(async (opts: Record<string, unknown>) => {
			bg.state.windowsCreated.push(opts);
			if (first) {
				first = false;
				throw new Error("Invalid value for bounds.");
			}
			return { id: 999 };
		});
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		expect(bg.state.windowsCreated).toHaveLength(2);
		expect(bg.state.windowsCreated[1]).not.toHaveProperty("left");
		expect(bg.state.session["popout.windowId"]).toBe(999);
	});

	describe("an unlock pop-out boots on the last opened vault", () => {
		/** Locked with no vault selected (as after a lock), `v2` opened last. */
		const openUnlockPopout = async (lastOpened: string, opts: { reason?: string } = {}) => {
			const bg = await loadBackground({
				localSeed: { ...TWO_VAULTS, [LAST_OPENED_KEY]: lastOpened },
				sessionSeed: { [ACTIVE_KEY]: undefined },
			});
			await bg.send(
				{ type: "POPOUT_OPEN", payload: { reason: "unlock", ...opts } },
				pageSender("example.com", 4),
			);
			return bg;
		};

		it("selects that vault, so the window shows its unlock screen and not the picker", async () => {
			const bg = await openUnlockPopout("v2");
			expect(bg.state.session[ACTIVE_KEY]).toBe("v2");
		});

		it("falls back to the picker when that vault was deleted", async () => {
			const bg = await openUnlockPopout("gone");
			expect(bg.state.session[ACTIVE_KEY]).toBeUndefined();
		});

		it("only applies to unlock pop-outs", async () => {
			const bg = await openUnlockPopout("v2", { reason: undefined });
			expect(bg.state.session[ACTIVE_KEY]).toBeUndefined();
		});

		it("leaves a vault the user already selected alone", async () => {
			const bg = await loadBackground({
				localSeed: { ...TWO_VAULTS, [LAST_OPENED_KEY]: "v2" },
				sessionSeed: { [ACTIVE_KEY]: "v1" },
			});
			await bg.send(
				{ type: "POPOUT_OPEN", payload: { reason: "unlock" } },
				pageSender("example.com", 4),
			);
			expect(bg.state.session[ACTIVE_KEY]).toBe("v1");
		});
	});

	// #364: Search shows a pop-out as one of its tabs, where its passkey handling refuses the
	// extension's page, so Tap to unlock failed in the window the in-field mark opened.
	describe("a WebKit browser unlocks in the toolbar popup", () => {
		// Search's shim tells the worker it is Chrome; only the engine in its user agent says WebKit.
		const SEARCH_WORKER = {
			userAgentData: {},
			userAgent:
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
		};
		const CHROMIUM_WORKER = {
			userAgentData: {},
			userAgent:
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
		};
		const askToUnlock = (bg: BackgroundHarness) =>
			bg.send({ type: "POPOUT_OPEN", payload: { reason: "unlock" } }, pageSender("example.com", 4));

		it("opens the toolbar popup on the last opened vault instead of a window", async () => {
			vi.stubGlobal("navigator", SEARCH_WORKER);
			const bg = await loadBackground({
				hasOpenPopup: true,
				localSeed: { ...TWO_VAULTS, [LAST_OPENED_KEY]: "v2" },
				sessionSeed: { [ACTIVE_KEY]: undefined },
			});
			const { resp } = await askToUnlock(bg);
			expect(resp).toEqual({ ok: true });
			expect(bg.chrome.action.openPopup).toHaveBeenCalledOnce();
			expect(bg.state.windowsCreated).toHaveLength(0);
			expect(bg.state.session[ACTIVE_KEY]).toBe("v2");
			expect(bg.state.session[UNLOCK_WINDOW_KEY]).toBeUndefined();
		});

		it("uses the toolbar popup even with a pop-out already open", async () => {
			vi.stubGlobal("navigator", SEARCH_WORKER);
			const bg = await loadBackground({ hasOpenPopup: true });
			await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
			vi.mocked(bg.chrome.windows.update).mockClear();
			await askToUnlock(bg);
			expect(bg.chrome.action.openPopup).toHaveBeenCalledOnce();
			expect(bg.chrome.windows.update).not.toHaveBeenCalled();
		});

		it("falls back to the unlock pop-out where the toolbar popup can't be opened", async () => {
			vi.stubGlobal("navigator", SEARCH_WORKER);
			const bg = await loadBackground();
			await askToUnlock(bg);
			expect(bg.state.windowsCreated).toHaveLength(1);
			expect(bg.state.session[UNLOCK_WINDOW_KEY]).toBe(999);
		});

		it("leaves Chromium's unlock pop-out as it was", async () => {
			vi.stubGlobal("navigator", CHROMIUM_WORKER);
			const bg = await loadBackground({ hasOpenPopup: true });
			await askToUnlock(bg);
			expect(bg.chrome.action.openPopup).not.toHaveBeenCalled();
			expect(bg.state.windowsCreated).toHaveLength(1);
			expect(bg.state.session[UNLOCK_WINDOW_KEY]).toBe(999);
		});

		it("only reroutes an unlock", async () => {
			vi.stubGlobal("navigator", SEARCH_WORKER);
			const bg = await loadBackground({ hasOpenPopup: true });
			await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
			expect(bg.chrome.action.openPopup).not.toHaveBeenCalled();
			expect(bg.state.windowsCreated).toHaveLength(1);
		});
	});

	describe("a route-only handoff while a pop-out is open", () => {
		/** Open a pop-out (window 999), then pop out `/settings?tab=backups` with the open window
		 * answering `answer`. */
		async function popOutAgain(answer: unknown) {
			const bg = await loadBackground();
			await bg.send(
				{ type: "POPOUT_OPEN", payload: { handoff: { path: "/vault/e1" } } },
				extensionSender,
			);
			const send = bg.chrome.runtime.sendMessage;
			const asked = vi.fn();
			bg.chrome.runtime.sendMessage = vi.fn(async (msg: { type?: string; payload?: unknown }) => {
				if (msg?.type !== "POPOUT_REUSE") return send(msg);
				asked(msg.payload);
				return answer;
			});
			await bg.send(
				{ type: "POPOUT_OPEN", payload: { handoff: { path: "/settings?tab=backups" } } },
				extensionSender,
			);
			return { bg, asked };
		}

		it("moves the open window to the route instead of opening another", async () => {
			const { bg, asked } = await popOutAgain({ ok: true, data: true });
			expect(asked).toHaveBeenCalledWith({
				windowId: 999,
				handoff: { path: "/settings?tab=backups" },
			});
			expect(bg.state.windowsCreated).toHaveLength(1);
			expect(bg.chrome.windows.update).toHaveBeenCalledWith(
				999,
				expect.objectContaining({ focused: true }),
			);
		});

		it.each([
			["declines (it holds a form)", { ok: true, data: false }],
			["doesn't answer", undefined],
		])("opens a new window on the route when the open one %s", async (_why, answer) => {
			const { bg } = await popOutAgain(answer);
			expect(bg.state.windowsCreated).toHaveLength(2);
			expect(bg.state.session[HANDOFF_KEY]).toEqual({ path: "/settings?tab=backups" });
		});
	});
});

describe("the unlock pop-out closes itself once the vault opens", () => {
	/** Open the picker's unlock pop-out (window 999), then unlock the vault. */
	async function unlockViaPopout(bg: BackgroundHarness): Promise<void> {
		await bg.send(
			{ type: "POPOUT_OPEN", payload: { reason: "unlock" } },
			pageSender("example.com", 4),
		);
		expect(bg.state.session[UNLOCK_WINDOW_KEY]).toBe(999);
		await bg.send({ type: "CRYPTO_UNWRAP_PASSWORD_SLOT", payload: {} }, extensionSender);
		await bg.flush();
	}

	it("closes the window it opened for the unlock, refocuses the anchor window, and forgets it", async () => {
		const bg = await loadBackground();
		await unlockViaPopout(bg);
		expect(bg.state.windowsRemoved).toEqual([999]);
		expect(bg.chrome.windows.update).toHaveBeenCalledWith(
			1,
			expect.objectContaining({ focused: true }),
		);
		expect(bg.state.session[UNLOCK_WINDOW_KEY]).toBeUndefined();
		// The tracked pop-out is gone too, so the next request opens a fresh window.
		expect(bg.state.session["popout.windowId"]).toBeUndefined();
	});

	it("leaves a pop-out the user opened themselves alone", async () => {
		const bg = await loadBackground();
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		await bg.send({ type: "CRYPTO_UNWRAP_PASSWORD_SLOT", payload: {} }, extensionSender);
		await bg.flush();
		expect(bg.state.windowsRemoved).toEqual([]);
	});

	it("stays open under Immediate auto-lock, where closing it would re-lock the vault", async () => {
		const bg = await loadBackground({ localSeed: { "pref.autoLockMinutes": -1 } });
		await unlockViaPopout(bg);
		expect(bg.state.windowsRemoved).toEqual([]);
	});

	it("goes by the timeout of the vault it was opened to unlock", async () => {
		const own = "pref.autoLockMinutes:v1";
		const stays = await loadBackground({ localSeed: { [own]: -1 } });
		await unlockViaPopout(stays);
		expect(stays.state.windowsRemoved).toEqual([]);
		const closes = await loadBackground({ localSeed: { "pref.autoLockMinutes": -1, [own]: 5 } });
		await unlockViaPopout(closes);
		expect(closes.state.windowsRemoved).toHaveLength(1);
	});

	it("stays open while a corner capture is parked, so the view can still flush it", async () => {
		const bg = await loadBackground({
			sessionSeed: { [CORNER_HANDOFF_KEY]: { vaultId: "v1" } },
		});
		await unlockViaPopout(bg);
		expect(bg.state.windowsRemoved).toEqual([]);
	});

	it("closes when the capture parked is for another vault, still locked", async () => {
		const bg = await loadBackground({
			sessionSeed: { [CORNER_HANDOFF_KEY]: { vaultId: "v2" } },
		});
		await unlockViaPopout(bg);
		expect(bg.state.windowsRemoved).toHaveLength(1);
	});

	it("does not close anything on a lock", async () => {
		const bg = await loadBackground({ sessionSeed: { [TEST_VEK_KEY]: "SEED" } });
		await bg.send(
			{ type: "POPOUT_OPEN", payload: { reason: "unlock" } },
			pageSender("example.com", 4),
		);
		await bg.send({ type: "CRYPTO_LOCK" }, extensionSender);
		await bg.flush();
		expect(bg.state.windowsRemoved).toEqual([]);
	});
});

describe("POPOUT_BOUNDS_SETTLED (#225)", () => {
	const win = (id: number, extra: Record<string, unknown> = {}) => ({
		id,
		type: "normal",
		state: "normal",
		left: 4 * id,
		top: 33,
		width: 1280,
		height: 776,
		...extra,
	});
	const settle = (bg: BackgroundHarness) =>
		bg.send({ type: "POPOUT_BOUNDS_SETTLED" }, extensionSender);

	// Firefox's getLastFocused names the pop-out itself while it has focus.
	const popout = win(999, { type: "popup" });

	it("sets the window the pop-out came from to the bounds it already has", async () => {
		const bg = await loadBackground({
			lastFocusedWindow: popout,
			allWindows: [win(2), popout, win(1)],
		});
		await bg.send({ type: "POPOUT_OPEN", payload: {} }, pageSender("example.com", 4));
		vi.mocked(bg.chrome.windows.update).mockClear();
		const { resp } = await settle(bg);
		expect(resp).toEqual({ ok: true });
		// pageSender's tab sits in window 1.
		expect(bg.chrome.windows.update).toHaveBeenCalledExactlyOnceWith(1, {
			left: 4,
			top: 33,
			width: 1280,
			height: 776,
		});
	});

	it("falls back to another normal window, never the pop-out", async () => {
		const bg = await loadBackground({ lastFocusedWindow: popout, allWindows: [popout, win(5)] });
		await settle(bg);
		expect(bg.chrome.windows.update).toHaveBeenCalledExactlyOnceWith(5, expect.anything());
	});

	it("leaves a maximized, full-screen or minimized window alone", async () => {
		for (const state of ["maximized", "fullscreen", "minimized"]) {
			const bg = await loadBackground({ lastFocusedWindow: win(5, { state }) });
			await settle(bg);
			expect(bg.chrome.windows.update).not.toHaveBeenCalled();
		}
	});

	it("ignores a web page", async () => {
		const bg = await loadBackground({ allWindows: [win(5)] });
		const { resp } = await bg.send({ type: "POPOUT_BOUNDS_SETTLED" }, pageSender("example.com", 4));
		expect(resp).toEqual({ ok: false, error: "forbidden" });
		expect(bg.chrome.windows.update).not.toHaveBeenCalled();
	});
});

describe("a window Firefox opens at the pop-out's size (#225)", () => {
	const RESTORE_KEY = "popout.restoreBounds";
	const main = {
		id: 5,
		type: "normal",
		state: "normal",
		left: 40,
		top: 60,
		width: 1000,
		height: 760,
	};
	const popout = {
		id: 999,
		type: "popup",
		state: "normal",
		left: 700,
		top: 120,
		width: 550,
		height: 670,
	};
	// Where Firefox puts the next window: the pop-out's saved bounds, nudged off the open pop-out.
	const atPopoutSize = {
		id: 8,
		type: "normal",
		state: "normal",
		left: 722,
		top: 142,
		width: 550,
		height: 670,
	};
	const MAIN_BOUNDS = { left: 40, top: 60, width: 1000, height: 760 };
	const noted = (maximized = false) => ({
		popout: { width: 550, height: 670 },
		normal: { ...MAIN_BOUNDS, maximized },
	});
	const SIZE = { width: 550, height: 670 };
	const changed = (bg: BackgroundHarness, size: unknown = SIZE, sender = extensionSender) =>
		bg.send({ type: "POPOUT_BOUNDS_CHANGED", payload: size }, sender);
	const settled = (bg: BackgroundHarness) =>
		bg.send({ type: "POPOUT_BOUNDS_SETTLED", payload: SIZE }, extensionSender);
	// The window listeners are Firefox's alone: the background reads that off its own origin.
	const loadFirefox = (opts: Parameters<typeof loadBackground>[0]) => {
		vi.stubGlobal("location", { protocol: "moz-extension:" });
		return loadBackground(opts);
	};

	it("notes the pop-out's size and the normal window's bounds", async () => {
		const bg = await loadFirefox({ lastFocusedWindow: popout, allWindows: [popout, main] });
		const { resp } = await changed(bg);
		expect(resp).toEqual({ ok: true });
		expect(bg.state.local[RESTORE_KEY]).toEqual(noted());
	});

	it("gives a window that opens at that size the normal window's bounds", async () => {
		const bg = await loadFirefox({ lastFocusedWindow: popout, allWindows: [popout, main] });
		await changed(bg);
		bg.fireWindowCreated(atPopoutSize);
		await bg.flush();
		expect(bg.chrome.windows.update).toHaveBeenCalledExactlyOnceWith(8, MAIN_BOUNDS);
		expect(bg.state.local[RESTORE_KEY]).toBeUndefined();
	});

	it("maximizes it when the normal window was maximized, which settling can't re-save", async () => {
		const maximized = { ...main, state: "maximized" };
		const bg = await loadFirefox({ lastFocusedWindow: popout, allWindows: [popout, maximized] });
		await changed(bg);
		await settled(bg);
		expect(bg.chrome.windows.update).not.toHaveBeenCalled();
		bg.fireWindowCreated(atPopoutSize);
		await bg.flush();
		expect(bg.chrome.windows.update).toHaveBeenCalledExactlyOnceWith(8, { state: "maximized" });
	});

	it("still knows the bounds when the main window closed before the last resize was reported", async () => {
		const bg = await loadFirefox({ lastFocusedWindow: popout, allWindows: [popout, main] });
		await changed(bg);
		await settled(bg);
		vi.mocked(bg.chrome.windows.getAll).mockResolvedValue([popout]);
		await changed(bg, { width: 560, height: 680 });
		bg.fireWindowCreated({ ...atPopoutSize, width: 560, height: 680 });
		await bg.flush();
		expect(bg.chrome.windows.update).toHaveBeenLastCalledWith(8, MAIN_BOUNDS);
	});

	it("settling hands a window at the pop-out's size to the fix-up, not its own bounds", async () => {
		// The window opened while the pop-out settled: its bounds may have been read just before
		// the fix-up moved it, and writing them back would undo it.
		const bg = await loadFirefox({ lastFocusedWindow: popout, allWindows: [popout, main] });
		await changed(bg);
		vi.mocked(bg.chrome.windows.getLastFocused).mockResolvedValue(atPopoutSize);
		await settled(bg);
		expect(bg.chrome.windows.update).toHaveBeenCalledExactlyOnceWith(8, MAIN_BOUNDS);
		// Once it has been put right, a late settle has nothing to write back.
		vi.mocked(bg.chrome.windows.update).mockClear();
		await settled(bg);
		expect(bg.chrome.windows.update).not.toHaveBeenCalled();
	});

	it("leaves a window of another size, or another pop-up, alone", async () => {
		const bg = await loadFirefox({ lastFocusedWindow: popout, allWindows: [popout, main] });
		await changed(bg);
		bg.fireWindowCreated({ ...atPopoutSize, width: 900 });
		bg.fireWindowCreated({ ...atPopoutSize, type: "popup" });
		await bg.flush();
		expect(bg.chrome.windows.update).not.toHaveBeenCalled();
		expect(bg.state.local[RESTORE_KEY]).toEqual(noted());
	});

	it("takes the four bounds from the stored record and nothing else it holds", async () => {
		const stored = noted();
		const extra = { state: "minimized", focused: true, drawAttention: true };
		const bg = await loadFirefox({
			localSeed: { [RESTORE_KEY]: { ...stored, normal: { ...stored.normal, ...extra } } },
		});
		bg.fireWindowCreated(atPopoutSize);
		await bg.flush();
		expect(bg.chrome.windows.update).toHaveBeenCalledExactlyOnceWith(8, MAIN_BOUNDS);
	});

	it.each([
		["no bounds", { popout: SIZE }],
		["not a record", "1000x760"],
		["a size that isn't a number", { ...noted(), normal: { ...MAIN_BOUNDS, width: "1000" } }],
		["no position", { ...noted(), normal: { width: 1000, height: 760, maximized: false } }],
		["a window too small to use", { ...noted(), normal: { ...MAIN_BOUNDS, height: 1 } }],
		["a window far off any screen", { ...noted(), normal: { ...MAIN_BOUNDS, left: 1e6 } }],
	])("leaves the window alone when the stored record holds %s", async (_what, stored) => {
		const bg = await loadFirefox({ localSeed: { [RESTORE_KEY]: stored } });
		bg.fireWindowCreated(atPopoutSize);
		await bg.flush();
		expect(bg.chrome.windows.update).not.toHaveBeenCalled();
	});

	it("does nothing until a pop-out has reported", async () => {
		const bg = await loadFirefox({ allWindows: [atPopoutSize] });
		bg.fireWindowCreated(atPopoutSize);
		bg.fireStartup();
		await bg.flush();
		expect(bg.chrome.windows.update).not.toHaveBeenCalled();
	});

	it("puts back the first window of a launch after a quit", async () => {
		const bg = await loadFirefox({
			localSeed: { [RESTORE_KEY]: noted(true) },
			allWindows: [atPopoutSize],
		});
		bg.fireStartup();
		await bg.flush();
		expect(bg.chrome.windows.update).toHaveBeenCalledExactlyOnceWith(8, { state: "maximized" });
	});

	it("doesn't wake Chrome's background for new windows", async () => {
		const bg = await loadBackground({
			localSeed: { [RESTORE_KEY]: noted() },
			allWindows: [atPopoutSize],
		});
		expect(bg.state.windowCreatedListeners).toHaveLength(0);
		bg.fireStartup();
		await bg.flush();
		expect(bg.chrome.windows.update).not.toHaveBeenCalled();
	});

	it("takes a size only from the extension", async () => {
		const bg = await loadFirefox({ lastFocusedWindow: popout, allWindows: [popout, main] });
		const page = await changed(bg, undefined, pageSender("example.com", 4));
		expect(page.resp).toEqual({ ok: false, error: "forbidden" });
		const sizeless = await changed(bg, { width: "550" });
		expect(sizeless.resp).toEqual({ ok: false, error: "needs a width and height" });
		expect(bg.state.local[RESTORE_KEY]).toBeUndefined();
	});
});

describe("POPOUT_CONSUME_HANDOFF", () => {
	it("returns the stashed handoff and deletes it (one-shot)", async () => {
		const bg = await loadBackground({ sessionSeed: { [HANDOFF_KEY]: { draft: "y" } } });
		const first = await bg.send({ type: "POPOUT_CONSUME_HANDOFF" });
		expect(first.resp).toEqual({ ok: true, data: { draft: "y" } });
		expect(bg.state.session[HANDOFF_KEY]).toBeUndefined();
		// A reload re-reads nothing.
		const second = await bg.send({ type: "POPOUT_CONSUME_HANDOFF" });
		expect(second.resp).toEqual({ ok: true, data: null });
	});
});

describe("POPOUT_CLAIM_UNLOCK_POPUP", () => {
	const UNLOCK_POPUP_KEY = "popout.unlockPopup";

	const OPENING = { phase: "opening", token: "t1" };

	it("claims an opening unlock popup once, and rejects a later manual popup open", async () => {
		const bg = await loadBackground({ sessionSeed: { [UNLOCK_POPUP_KEY]: OPENING } });
		const first = await bg.send({ type: "POPOUT_CLAIM_UNLOCK_POPUP" }, extensionSender);
		expect(first.resp).toEqual({ ok: true, data: "t1" });
		expect(bg.state.session[UNLOCK_POPUP_KEY]).toEqual({ phase: "open", token: "t1" });

		// A later popup open means the earlier unlock popup was dismissed without unlocking.
		const second = await bg.send({ type: "POPOUT_CLAIM_UNLOCK_POPUP" }, extensionSender);
		expect(second.resp).toEqual({ ok: true, data: null });
		expect(bg.state.session[UNLOCK_POPUP_KEY]).toBeUndefined();
	});

	it("ends only on a close from the popup holding the token", async () => {
		const bg = await loadBackground({
			sessionSeed: { [UNLOCK_POPUP_KEY]: { phase: "open", token: "t1" } },
		});
		await bg.send(
			{ type: "POPOUT_UNLOCK_POPUP_CLOSED", payload: { token: "earlier" } },
			extensionSender,
		);
		expect(bg.state.session[UNLOCK_POPUP_KEY]).toEqual({ phase: "open", token: "t1" });
		await bg.send(
			{ type: "POPOUT_UNLOCK_POPUP_CLOSED", payload: { token: "t1" } },
			extensionSender,
		);
		expect(bg.state.session[UNLOCK_POPUP_KEY]).toBeUndefined();
	});

	it("rejects web pages", async () => {
		const bg = await loadBackground({ sessionSeed: { [UNLOCK_POPUP_KEY]: OPENING } });
		const claim = await bg.send(
			{ type: "POPOUT_CLAIM_UNLOCK_POPUP" },
			pageSender("example.com", 4),
		);
		expect(claim.resp).toEqual({ ok: false, error: "forbidden" });
		const closed = await bg.send(
			{ type: "POPOUT_UNLOCK_POPUP_CLOSED", payload: { token: "t1" } },
			pageSender("example.com", 4),
		);
		expect(closed.resp).toEqual({ ok: false, error: "forbidden" });
		expect(bg.state.session[UNLOCK_POPUP_KEY]).toEqual(OPENING);
	});
});
