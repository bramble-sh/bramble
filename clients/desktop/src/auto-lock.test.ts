import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	invoked: [] as string[],
	listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string) => {
		h.invoked.push(cmd);
	},
}));
vi.mock("@tauri-apps/api/event", () => ({
	listen: async (name: string, cb: (event: { payload: unknown }) => void) => {
		h.listeners.set(name, cb);
		return () => h.listeners.delete(name);
	},
}));

const { reportActivity } = await import("./activity");
const { startAutoLock } = await import("./auto-lock");
/** An event as the user's input makes it; one a script dispatches isn't trusted. */
const input = (type: string) =>
	Object.defineProperty(new Event(type), "isTrusted", { value: true });
const { onExternalLock, onExternalUnlock, onVaultClosed, onVaultStateChange } = await import(
	"./adapters/vault-session"
);

beforeEach(() => {
	vi.useFakeTimers();
	h.invoked.length = 0;
	h.listeners.clear();
});
afterEach(() => vi.useRealTimers());

describe("reportActivity", () => {
	it("tells the shell about input, at most once per 10 seconds", () => {
		const page = new EventTarget();
		const stop = reportActivity(page);
		page.dispatchEvent(input("keydown"));
		page.dispatchEvent(input("pointerdown"));
		expect(h.invoked).toEqual(["autolock_touch"]);

		vi.advanceTimersByTime(10_000);
		page.dispatchEvent(input("wheel"));
		expect(h.invoked).toEqual(["autolock_touch", "autolock_touch"]);

		stop();
		vi.advanceTimersByTime(10_000);
		page.dispatchEvent(input("keydown"));
		expect(h.invoked).toHaveLength(2);
	});

	it("leaves out events a script dispatched", () => {
		const page = new EventTarget();
		const stop = reportActivity(page);
		for (const type of ["keydown", "pointerdown", "wheel"]) page.dispatchEvent(new Event(type));
		expect(h.invoked).toEqual([]);
		page.dispatchEvent(input("keydown"));
		expect(h.invoked).toEqual(["autolock_touch"]);
		stop();
	});
});

describe("startAutoLock", () => {
	it("turns the shell's auto-lock into an app lock", async () => {
		const states: boolean[] = [];
		const offState = onVaultStateChange((locked) => states.push(locked));
		const relocks = vi.fn();
		const offLock = onExternalLock(relocks);
		const stop = startAutoLock(new EventTarget());
		await vi.waitFor(() => expect(h.listeners.has("vault://auto-locked")).toBe(true));

		h.listeners.get("vault://auto-locked")?.({ payload: { vaultId: null, othersOpen: false } });
		expect(states).toEqual([true]);
		expect(relocks.mock.calls).toEqual([["idle"]]);

		stop();
		offState();
		offLock();
	});

	it("locks only the vault that sat unused while others are open", async () => {
		const states: boolean[] = [];
		const shut: string[] = [];
		const relocks: string[] = [];
		const offs = [
			onVaultStateChange((locked) => states.push(locked)),
			onVaultClosed((id) => shut.push(id)),
			onExternalLock(() => relocks.push("a"), "a"),
			onExternalLock(() => relocks.push("b"), "b"),
		];
		const stop = startAutoLock(new EventTarget());
		await vi.waitFor(() => expect(h.listeners.has("vault://auto-locked")).toBe(true));
		const autoLocked = (vaultId: string, othersOpen: boolean) =>
			h.listeners.get("vault://auto-locked")?.({ payload: { vaultId, othersOpen } });

		autoLocked("b", true);
		expect({ states, shut, relocks }).toEqual({ states: [], shut: ["b"], relocks: ["b"] });
		// The last one is the app locking.
		autoLocked("a", false);
		expect({ states, shut, relocks }).toEqual({
			states: [true],
			shut: ["b"],
			relocks: ["b", "a"],
		});

		stop();
		for (const off of offs) off();
	});

	it("turns an unlock in AutoFill into an app unlock of that vault", async () => {
		const states: boolean[] = [];
		const offState = onVaultStateChange((locked) => states.push(locked));
		const opened: string[] = [];
		const offUnlock = onExternalUnlock((id) => opened.push(id));
		const stop = startAutoLock(new EventTarget());
		await vi.waitFor(() => expect(h.listeners.has("vault://autofill-unlocked")).toBe(true));

		h.listeners.get("vault://autofill-unlocked")?.({ payload: "v1" });
		expect(states).toEqual([false]);
		expect(opened).toEqual(["v1"]);

		stop();
		await vi.waitFor(() => expect(h.listeners.has("vault://autofill-unlocked")).toBe(false));
		offState();
		offUnlock();
	});
});
