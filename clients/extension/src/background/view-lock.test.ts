import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBackground, setAutofillIndex, TEST_VEK_KEY } from "../test/test-harness";

// "Immediate" auto-lock (pref.autoLockMinutes < 0): the vault locks when the last extension
// view (popup / pop-out / options) closes. Views are modeled by fireConnect(); the debounce
// and pop-out grace timers are driven with fake timers.

const VEK_KEY = TEST_VEK_KEY;
const AUTOLOCK_PREF = "pref.autoLockMinutes";

/** Load the background in the given auto-lock mode and unlock it (caches a session VEK). */
async function unlocked(minutes: number) {
	const bg = await loadBackground({ localSeed: { [AUTOLOCK_PREF]: minutes } });
	await bg.send({ type: "CRYPTO_GENERATE_VEK" });
	return bg;
}

const lockCount = (bg: Awaited<ReturnType<typeof unlocked>>) =>
	bg.state.offscreenCalls.filter((m) => m.type === "CRYPTO_LOCK").length;

describe("view-lock: Immediate mode locks when the last view closes", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("locks the vault when the last view disconnects (mode -1)", async () => {
		const bg = await unlocked(-1);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
		expect(lockCount(bg)).toBe(1);
	});

	it("locks a vault still open behind a locked one", async () => {
		const bg = await unlocked(-1);
		await bg.send({ type: "CRYPTO_UNLOCK_WITH_VEK", vaultId: "v2", payload: { vekB64: "TWO" } });
		await bg.send({ type: "CRYPTO_CLOSE_VAULT", vaultId: "v1" });
		expect(bg.state.session["vault.vek:v2"]).toBe("TWO");
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session["vault.vek:v2"]).toBeUndefined();
	});

	it("locks the vaults set to Immediate and leaves the rest", async () => {
		const bg = await unlocked(15);
		await bg.send({ type: "CRYPTO_UNLOCK_WITH_VEK", vaultId: "v2", payload: { vekB64: "TWO" } });
		await bg.chrome.storage.local.set({ [`${AUTOLOCK_PREF}:v2`]: -1 });
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session["vault.vek:v2"]).toBeUndefined();
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("leaves a vault with a timeout of its own where the device's is Immediate", async () => {
		const bg = await unlocked(-1);
		await bg.send({ type: "CRYPTO_UNLOCK_WITH_VEK", vaultId: "v2", payload: { vekB64: "TWO" } });
		await bg.chrome.storage.local.set({ [`${AUTOLOCK_PREF}:v2`]: 60 });
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
		expect(bg.state.session["vault.vek:v2"]).toBe("TWO");
	});

	it("locks when the close itself wakes a worker that hasn't read what is open", async () => {
		const before = await unlocked(-1);
		let read!: () => void;
		const bg = await loadBackground({
			localSeed: { [AUTOLOCK_PREF]: -1 },
			sessionSeed: { ...before.state.session },
			holdSessionReads: new Promise<void>((resolve) => {
				read = resolve;
			}),
		});
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(300);
		read();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it("does not lock in a timed mode (15 minutes)", async () => {
		const bg = await unlocked(15);
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(1000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("does not lock in Never mode (0)", async () => {
		const bg = await unlocked(0);
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(1000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("locks only after the last of several open views closes", async () => {
		const bg = await unlocked(-1);
		const a = bg.fireConnect();
		const b = bg.fireConnect();
		a.disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED"); // b is still open
		b.disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	// A setup tab left on "Vault ready" is open, but nobody is using Bramble in it.
	it("locks when the popup closes over a finished setup tab", async () => {
		const bg = await unlocked(-1);
		bg.fireConnect().post("finished");
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it("a setup tab finishing keeps the vault open until it closes", async () => {
		const bg = await unlocked(-1);
		const setup = bg.fireConnect();
		setup.post("finished");
		await vi.advanceTimersByTimeAsync(1000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		setup.disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it("a finished setup tab closing leaves an open popup alone", async () => {
		const bg = await unlocked(-1);
		const setup = bg.fireConnect();
		setup.post("finished");
		bg.fireConnect();
		setup.disconnect();
		await vi.advanceTimersByTimeAsync(1000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	// "Vault ready" going on to Import: the new page can take longer to load than the debounce.
	it("waits for a tab that is loading its next page to connect it", async () => {
		const bg = await unlocked(-1);
		const setup = bg.fireConnect("tp-view", 5);
		setup.post("finished");
		bg.state.tabStatus[5] = "loading";
		setup.disconnect();
		await vi.advanceTimersByTimeAsync(3000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		bg.fireConnect("tp-view", 5);
		bg.state.tabStatus[5] = "complete";
		await vi.advanceTimersByTimeAsync(10_000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("locks once a tab's next page loads without a view", async () => {
		const bg = await unlocked(-1);
		bg.state.tabStatus[5] = "loading";
		bg.fireConnect("tp-view", 5).disconnect();
		await vi.advanceTimersByTimeAsync(1000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		bg.state.tabStatus[5] = "complete";
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it("waits for a loading tab no longer than its grace", async () => {
		const bg = await unlocked(-1);
		bg.state.tabStatus[5] = "loading";
		bg.fireConnect("tp-view", 5).disconnect();
		await vi.advanceTimersByTimeAsync(7_500);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it("locks at once for a tab that closed", async () => {
		const bg = await unlocked(-1);
		bg.fireConnect("tp-view", 5).disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it("a view reopening before the debounce cancels the pending lock", async () => {
		const bg = await unlocked(-1);
		bg.fireConnect().disconnect();
		bg.fireConnect(); // reopened immediately, stays open
		await vi.advanceTimersByTimeAsync(1000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("ignores ports that aren't view ports", async () => {
		const bg = await unlocked(-1);
		bg.fireConnect("some-other-port").disconnect();
		await vi.advanceTimersByTimeAsync(1000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("is a no-op when the vault is already locked (no offscreen spin-up)", async () => {
		const bg = await loadBackground({ localSeed: { [AUTOLOCK_PREF]: -1 } }); // never unlocked
		bg.fireConnect().disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(lockCount(bg)).toBe(0);
	});

	it("armViewGrace bridges the popup -> pop-out handoff without locking", async () => {
		const bg = await unlocked(-1);
		const { armViewGrace } = await import("../background/view-lock");
		const popup = bg.fireConnect();
		armViewGrace(); // a pop-out was requested
		popup.disconnect(); // popup closes a beat before the detached window connects
		await vi.advanceTimersByTimeAsync(2000); // past the close debounce, still inside the grace
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED"); // held open across the handoff
		const detached = bg.fireConnect(); // detached window connects
		await vi.advanceTimersByTimeAsync(9000); // past the grace
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED"); // a view is open, so no lock
		detached.disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined(); // now the vault locks
	});
});

describe("view-lock: a launch holds Immediate open while the page loads", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	const LOGIN = {
		type: "login",
		id: "login1",
		hostnames: ["example.com"],
		name: "Example",
		username: "alice",
		password: "pw1",
	};
	const launch = (bg: Awaited<ReturnType<typeof unlocked>>, url: string) =>
		bg.send({ type: "AUTOFILL_LAUNCH", payload: { entryId: "login1", url } });

	it("holds for 15 seconds after a qualifying launch, then locks", async () => {
		const bg = await unlocked(-1);
		await setAutofillIndex(bg, [LOGIN]);
		const view = bg.fireConnect();
		await launch(bg, "https://example.com/login");
		view.disconnect();
		await vi.advanceTimersByTimeAsync(14_000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		await vi.advanceTimersByTimeAsync(1_500);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it("doesn't hold for a launch that won't fill", async () => {
		const bg = await unlocked(-1);
		await setAutofillIndex(bg, [LOGIN]);
		const view = bg.fireConnect();
		await launch(bg, "https://other.test/");
		view.disconnect();
		await vi.advanceTimersByTimeAsync(300);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});
});

// The worker stops when idle, under an open view too, which connects again to the next one. A view
// that closes in between closes unheard.
describe("view-lock: a worker starts with a vault open", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	const VIEW_CHECK = "vault:viewcheck";
	const POPUP = "https://extension.example/popup.html";
	const SETUP = "https://extension.example/options.html?screen=import";

	/** The worker that follows one stopped with the vault open, and these documents on screen. */
	async function restarted(
		documents: NonNullable<Parameters<typeof loadBackground>[0]>["documents"],
		minutes = -1,
	) {
		const before = await unlocked(minutes);
		return loadBackground({
			localSeed: { ...before.state.local },
			sessionSeed: { ...before.state.session },
			documents,
		});
	}

	it("locks when no view is on screen", async () => {
		const bg = await restarted([]);
		await vi.advanceTimersByTimeAsync(0);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
		expect(lockCount(bg)).toBe(1);
	});

	it("locks before it answers what woke it", async () => {
		const bg = await restarted([]);
		const { resp } = await bg.send({ type: "AUTOFILL_GET_SESSION_OWNER" });
		expect(resp).toEqual({ ok: false, error: "unavailable" });
	});

	it.each([
		["popup", POPUP],
		["pop-out", `${POPUP}?detached=1`],
		["tab", SETUP],
	])("leaves the vault open under a %s that hasn't connected yet", async (_view, url) => {
		const bg = await restarted([url]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("locks when the view it found closes before it connects", async () => {
		const bg = await restarted([POPUP]);
		bg.state.documents = [];
		await vi.advanceTimersByTimeAsync(1_000);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it("leaves the vault open for a view that connects before it has looked", async () => {
		const before = await unlocked(-1);
		let read!: () => void;
		const bg = await loadBackground({
			localSeed: { ...before.state.local },
			sessionSeed: { ...before.state.session },
			holdSessionReads: new Promise<void>((resolve) => {
				read = resolve;
			}),
		});
		bg.fireConnect();
		read();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("doesn't count what it draws on web pages as a view", async () => {
		const bg = await restarted([
			"https://extension.example/autofill-ui.html",
			"https://extension.example/offscreen.html",
		]);
		await vi.advanceTimersByTimeAsync(0);
		expect(bg.state.session[VEK_KEY]).toBeUndefined();
	});

	it.each([0, 15])("leaves a vault with a timeout of %i minutes alone", async (minutes) => {
		const bg = await restarted([], minutes);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		expect(bg.state.alarms[VIEW_CHECK]).toBeUndefined();
	});

	it("locks only the vault set to Immediate", async () => {
		const before = await unlocked(15);
		await before.send({
			type: "CRYPTO_UNLOCK_WITH_VEK",
			vaultId: "v2",
			payload: { vekB64: "TWO" },
		});
		const bg = await loadBackground({
			localSeed: { ...before.state.local, [`${AUTOLOCK_PREF}:v2`]: -1 },
			sessionSeed: { ...before.state.session },
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(bg.state.session["vault.vek:v2"]).toBeUndefined();
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});

	it("asks the event page for its views where contexts can't be listed", async () => {
		const before = await unlocked(-1);
		const start = async (views: { location: { href: string } }[]) => {
			const bg = await loadBackground({
				localSeed: { ...before.state.local },
				sessionSeed: { ...before.state.session },
				beforeStart: (chrome) => {
					chrome.runtime.getContexts = undefined;
					chrome.extension = { getViews: () => views };
				},
			});
			await vi.advanceTimersByTimeAsync(0);
			return bg.state.session[VEK_KEY];
		};
		const background = { location: { href: "https://extension.example/_generated.html" } };
		expect(await start([background, { location: { href: POPUP } }])).toBe("VEK_GENERATED");
		expect(await start([background])).toBeUndefined();
	});

	// "Vault ready" stays on screen, but nobody is using Bramble in it.
	describe("with a setup tab left on its finished screen", () => {
		const TAB = { documentUrl: "https://extension.example/options.html", tabId: 5 };

		it("locks once the tab has told the new worker that it is finished", async () => {
			const bg = await restarted([TAB]);
			bg.fireConnect("tp-view", 5).post("finished");
			await vi.advanceTimersByTimeAsync(1_000);
			expect(bg.state.session[VEK_KEY]).toBeUndefined();
		});

		it("locks when the alarm finds no other view", async () => {
			const bg = await unlocked(-1);
			bg.state.documents = [TAB];
			bg.fireConnect("tp-view", 5).post("finished");
			bg.fireAlarm(VIEW_CHECK);
			await vi.advanceTimersByTimeAsync(0);
			expect(bg.state.session[VEK_KEY]).toBeUndefined();
		});

		it("counts the tab again once it goes on to another page", async () => {
			const bg = await unlocked(-1);
			bg.state.documents = [TAB];
			const setup = bg.fireConnect("tp-view", 5);
			setup.post("finished");
			bg.state.tabStatus[5] = "loading";
			setup.disconnect();
			bg.fireConnect("tp-view", 5);
			bg.fireAlarm(VIEW_CHECK);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		});
	});

	// Nothing else may wake it for hours, so an unlock sets an alarm that does.
	it("is woken a minute after the last sign of a view", async () => {
		const bg = await unlocked(-1);
		expect(bg.state.alarms[VIEW_CHECK]).toEqual({ delayInMinutes: 1 });
		const next = await restarted([POPUP]);
		await vi.advanceTimersByTimeAsync(0);
		expect(next.state.alarms[VIEW_CHECK]).toEqual({ delayInMinutes: 1 });
	});

	it("keeps the alarm going while a view is open, and lets it go once the vault locks", async () => {
		const bg = await unlocked(-1);
		const view = bg.fireConnect();
		delete bg.state.alarms[VIEW_CHECK];
		bg.fireAlarm(VIEW_CHECK);
		await vi.advanceTimersByTimeAsync(0);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
		expect(bg.state.alarms[VIEW_CHECK]).toBeDefined();
		view.disconnect();
		await vi.advanceTimersByTimeAsync(300);
		delete bg.state.alarms[VIEW_CHECK];
		bg.fireAlarm(VIEW_CHECK);
		await vi.advanceTimersByTimeAsync(0);
		expect(bg.state.alarms[VIEW_CHECK]).toBeUndefined();
	});

	it("leaves a close it did hear to the handoff it is waiting for", async () => {
		const bg = await unlocked(-1);
		const { armViewGrace } = await import("../background/view-lock");
		const popup = bg.fireConnect();
		armViewGrace();
		popup.disconnect();
		bg.fireAlarm(VIEW_CHECK);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(bg.state.session[VEK_KEY]).toBe("VEK_GENERATED");
	});
});
