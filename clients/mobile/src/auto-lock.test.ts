// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Drive the auto-lock lifecycle wiring by hand: capture the Capacitor App listeners
// and the adapter calls so we can replay the exact background→foreground sequence a
// native file picker causes, and assert whether the vault locks.
const { handlers, isLocked, getMeta, lockForLifecycle, dropJoiningKey, vaults } = vi.hoisted(
	() => ({
		handlers: {} as Record<string, (arg?: unknown) => void>,
		isLocked: vi.fn(),
		getMeta: vi.fn(),
		lockForLifecycle: vi.fn(),
		dropJoiningKey: vi.fn(),
		vaults: {
			open: ["v1"],
			onScreen: null as string | null,
			opened: (_id?: string) => {},
		},
	}),
);

vi.mock("@capacitor/app", () => ({
	App: {
		addListener: (event: string, cb: (arg?: unknown) => void) => {
			handlers[event] = cb;
			return Promise.resolve({
				remove: () => {
					delete handlers[event];
				},
			});
		},
	},
}));
vi.mock("./adapters/crypto", () => ({ mobileCrypto: { isLocked } }));
vi.mock("./adapters/storage", () => ({ mobileStorage: { getMeta } }));
vi.mock("./adapters/vault-session", () => ({
	lockForLifecycle,
	dropJoiningKey,
	openVaults: async () => [...vaults.open],
	onVaultOpened: (cb: (id?: string) => void) => {
		vaults.opened = cb;
		return () => {};
	},
	vaultOnScreen: () => vaults.onScreen,
	setVaultOnScreen: (id: string | null) => {
		vaults.onScreen = id;
	},
}));

import { armFilePickGrace, keepUnlockedOnce, showVaultOnScreen, startAutoLock } from "./auto-lock";

// Let the fire-and-forget maybeLock() chain (two awaited promises) settle.
const flush = () => new Promise((r) => setTimeout(r, 0));

const cleanups: Array<() => void> = [];

beforeEach(() => {
	isLocked.mockResolvedValue(false);
	getMeta.mockResolvedValue(-1); // "Immediately"
	lockForLifecycle.mockResolvedValue(undefined);
	vaults.open = ["v1"];
	vaults.onScreen = "v1";
});

afterEach(() => {
	for (const c of cleanups.splice(0)) c();
	vi.clearAllMocks();
});

describe("auto-lock lifecycle under 'Immediately'", () => {
	it("locks the moment the app leaves the foreground (the pre-fix behavior)", async () => {
		cleanups.push(startAutoLock());
		handlers.appStateChange?.({ isActive: false });
		await vi.waitFor(() => expect(lockForLifecycle).toHaveBeenCalledTimes(1));
		// Leaving the app is not done with it: the unlock returns to the screen it left.
		expect(lockForLifecycle).toHaveBeenCalledWith("away");
	});

	it("reports the return backstop as leaving the app too", async () => {
		cleanups.push(startAutoLock());
		handlers.resume?.();
		await vi.waitFor(() => expect(lockForLifecycle).toHaveBeenCalledWith("away"));
	});

	// The reported bug: opening a file picker backgrounds the app, which locked the vault
	// mid-import. Arming the grace must carry the session across that leave→return cycle.
	it("does not lock across a file-pick leave/return, then locks normally afterward", async () => {
		cleanups.push(startAutoLock());

		armFilePickGrace();
		handlers.appStateChange?.({ isActive: false }); // OS picker opens → app backgrounds
		await flush();
		expect(lockForLifecycle).not.toHaveBeenCalled();

		handlers.resume?.(); // user returns with the chosen file
		await flush();
		expect(lockForLifecycle).not.toHaveBeenCalled();

		// Grace is consumed: the next real background locks as usual.
		handlers.appStateChange?.({ isActive: false });
		await vi.waitFor(() => expect(lockForLifecycle).toHaveBeenCalledTimes(1));
	});

	// Issue #80: the camera permission prompt for a QR scan trips the same trap, but each
	// platform arrives by a different event, so both sequences are pinned here.
	describe("camera permission prompt", () => {
		// Android's permission dialog pauses the activity without stopping it, so Capacitor
		// never fires appStateChange(false) (that hangs off onStop). The lock came from the
		// resume backstop alone.
		it("does not lock on the Android resume-only sequence", async () => {
			cleanups.push(startAutoLock());

			armFilePickGrace();
			handlers.resume?.(); // permission answered, activity resumes
			await flush();
			expect(lockForLifecycle).not.toHaveBeenCalled();

			handlers.appStateChange?.({ isActive: false });
			await vi.waitFor(() => expect(lockForLifecycle).toHaveBeenCalledTimes(1));
		});

		// iOS fires appStateChange(false) on willResignActive for the system alert, and no
		// resume (the app never entered the background), so the grace is left to expire.
		it("does not lock on the iOS resign-active-only sequence", async () => {
			cleanups.push(startAutoLock());

			armFilePickGrace();
			handlers.appStateChange?.({ isActive: false }); // alert appears
			await flush();
			expect(lockForLifecycle).not.toHaveBeenCalled();
		});
	});
});

// Idle with the app on screen is the same as anywhere else: the unlock opens the list.
// Issue #283: adding a device means carrying its code to another app, which locked the vault and
// ended the invite.
describe("a pairing code carried to another app", () => {
	it("keeps the vault unlocked through one trip out and back, then locks as usual", async () => {
		cleanups.push(startAutoLock());
		keepUnlockedOnce(Date.now() + 180_000);

		handlers.appStateChange?.({ isActive: false });
		await flush();
		handlers.resume?.();
		await flush();
		expect(lockForLifecycle).not.toHaveBeenCalled();

		handlers.appStateChange?.({ isActive: false });
		await vi.waitFor(() => expect(lockForLifecycle).toHaveBeenCalledTimes(1));
	});

	it("locks on leaving once the invite has closed", async () => {
		cleanups.push(startAutoLock());
		keepUnlockedOnce(Date.now() + 180_000);
		keepUnlockedOnce(0);

		handlers.appStateChange?.({ isActive: false });
		await vi.waitFor(() => expect(lockForLifecycle).toHaveBeenCalledTimes(1));
	});

	it("isn't cut short by a share sheet's shorter hold", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			cleanups.push(startAutoLock());
			keepUnlockedOnce(Date.now() + 180_000);
			armFilePickGrace(); // two minutes

			vi.setSystemTime(Date.now() + 150_000);
			handlers.appStateChange?.({ isActive: false });
			await flush();
			expect(lockForLifecycle).not.toHaveBeenCalled();
		} finally {
			keepUnlockedOnce(0);
			vi.useRealTimers();
		}
	});
});

describe("a joining device's key, with no vault open yet", () => {
	beforeEach(() => {
		vaults.open = [];
	});

	it("stays for as long as the app is used", async () => {
		vi.useFakeTimers();
		cleanups.push(startAutoLock());
		await vi.advanceTimersByTimeAsync(60_000);
		vi.useRealTimers();
		expect(lockForLifecycle).not.toHaveBeenCalled();
	});

	it("goes with the app under 'Immediately'", async () => {
		cleanups.push(startAutoLock());
		handlers.appStateChange?.({ isActive: false });
		await vi.waitFor(() => expect(lockForLifecycle).toHaveBeenCalledExactlyOnceWith("away"));
	});
});

describe("auto-lock after idling in the app", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("reports the lock as idle", async () => {
		vi.useFakeTimers();
		getMeta.mockResolvedValue(1);
		cleanups.push(startAutoLock());
		document.dispatchEvent(new Event("pointerdown"));
		await vi.advanceTimersByTimeAsync(45_000);
		expect(lockForLifecycle).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(lockForLifecycle).toHaveBeenCalledExactlyOnceWith("idle", "v1");
	});

	// Each vault stays open until its own timer runs out, and using one is not using the others.
	describe("with several vaults open", () => {
		const TIMEOUT = 60_000;
		const locks = () => lockForLifecycle.mock.calls;
		const touch = () => document.dispatchEvent(new Event("pointerdown"));

		beforeEach(() => {
			vi.useFakeTimers();
			getMeta.mockResolvedValue(1);
			vaults.open = ["v1", "v2"];
			lockForLifecycle.mockImplementation(async (_why: string, id?: string) => {
				vaults.open = vaults.open.filter((open) => id !== undefined && open !== id);
			});
			cleanups.push(startAutoLock());
			vaults.opened("v1");
			vaults.opened("v2");
			showVaultOnScreen("v2");
		});

		it("closes the one left behind while the one in use stays open", async () => {
			for (let i = 0; i < 6; i++) {
				touch();
				await vi.advanceTimersByTimeAsync(TIMEOUT / 4);
			}
			expect(locks()).toEqual([["idle", "v1"]]);
			expect(vaults.open).toEqual(["v2"]);
		});

		it("counts showing a vault again as using it", async () => {
			await vi.advanceTimersByTimeAsync(TIMEOUT / 2);
			showVaultOnScreen("v1");
			await vi.advanceTimersByTimeAsync(TIMEOUT / 2);
			expect(locks()).toEqual([["idle", "v2"]]);
		});

		it("starts over for a vault opened again, whenever it was last used", async () => {
			vaults.open = ["v2"];
			await vi.advanceTimersByTimeAsync(TIMEOUT - 1);
			vaults.open = ["v1", "v2"];
			vaults.opened("v1");
			showVaultOnScreen("v1");
			await vi.advanceTimersByTimeAsync(TIMEOUT / 2);
			expect(locks()).toEqual([["idle", "v2"]]);
		});

		it("doesn't count a locked screen's touches for the vaults behind it", async () => {
			showVaultOnScreen(null);
			for (let i = 0; i < 4; i++) {
				touch();
				await vi.advanceTimersByTimeAsync(TIMEOUT / 4);
			}
			expect(locks()).toEqual([
				["idle", "v1"],
				["idle", "v2"],
			]);
		});

		it("closes every one on coming back after longer than the timeout", async () => {
			vi.setSystemTime(Date.now() + TIMEOUT);
			handlers.resume?.();
			await vi.advanceTimersByTimeAsync(0);
			expect(locks()).toEqual([
				["away", "v1"],
				["away", "v2"],
			]);
		});

		describe("each with a timeout of its own", () => {
			/** The device's, then each vault's that has one. */
			const timeouts = (device: number, own: Record<string, number>) =>
				getMeta.mockImplementation(async (key: string) => {
					const [, id] = key.split(":");
					return id === undefined ? device : own[id];
				});

			it("closes each when its own has passed", async () => {
				timeouts(1, { v2: 2 });
				await vi.advanceTimersByTimeAsync(TIMEOUT);
				expect(locks()).toEqual([["idle", "v1"]]);
				await vi.advanceTimersByTimeAsync(TIMEOUT);
				expect(locks()).toEqual([
					["idle", "v1"],
					["idle", "v2"],
				]);
			});

			it("locks only the ones set to 'Immediately' on leaving the app", async () => {
				timeouts(5, { v2: -1 });
				handlers.appStateChange?.({ isActive: false });
				await vi.advanceTimersByTimeAsync(0);
				expect(locks()).toEqual([["away", "v2"]]);
				expect(dropJoiningKey).not.toHaveBeenCalled();
			});

			it("lets go of a joining device's key too, where 'Immediately' is the device's", async () => {
				timeouts(-1, { v2: 5 });
				handlers.appStateChange?.({ isActive: false });
				await vi.advanceTimersByTimeAsync(0);
				expect(locks()).toEqual([["away", "v1"]]);
				expect(dropJoiningKey).toHaveBeenCalledTimes(1);
			});

			it("keeps one set to 'Immediately' open across a file picker, once", async () => {
				timeouts(5, { v2: -1 });
				armFilePickGrace();
				handlers.appStateChange?.({ isActive: false });
				handlers.resume?.();
				await vi.advanceTimersByTimeAsync(0);
				expect(locks()).toEqual([]);
				handlers.appStateChange?.({ isActive: false });
				await vi.advanceTimersByTimeAsync(0);
				expect(locks()).toEqual([["away", "v2"]]);
			});
		});

		it("locks them all at once under 'Immediately'", async () => {
			getMeta.mockResolvedValue(-1);
			handlers.appStateChange?.({ isActive: false });
			await vi.advanceTimersByTimeAsync(0);
			expect(locks()).toEqual([["away"]]);
		});
	});
});
