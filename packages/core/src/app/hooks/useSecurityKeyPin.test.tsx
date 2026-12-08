/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	SecurityKeyError,
	type SecurityKeyPinAdapter,
	type SecurityKeyStatus,
} from "../../adapters/security-key";
import { securityKeyErrorText, useKeyPinMode, useKeyStatus } from "./useSecurityKeyPin";

// The desktop asks for a security key's PIN in its own field: the unlock screen opens on it when a
// key is plugged in, switches to it when one is plugged in later, and says what the key needs and
// what went wrong in place. See docs/security-keys-desktop-firefox.md, section 6.

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

function fakeKey(present: boolean) {
	const state = { present };
	let listener: ((s: SecurityKeyStatus) => void) | null = null;
	const adapter = {
		onStatus: vi.fn((cb: (s: SecurityKeyStatus) => void) => {
			listener = cb;
			return () => {
				listener = null;
			};
		}),
		keyPresent: vi.fn(async () => state.present),
		cancel: vi.fn(async () => {}),
	} satisfies SecurityKeyPinAdapter;
	const send = (s: SecurityKeyStatus) => act(() => listener?.(s));
	return { state, adapter, send };
}

const settle = () => act(async () => {});
const tick = () => act(async () => vi.advanceTimersByTime(1000));

describe("useKeyPinMode", () => {
	it("opens in PIN mode when a key is plugged in", async () => {
		const key = fakeKey(true);
		const { result } = renderHook(() =>
			useKeyPinMode(key.adapter, { enabled: true, passwordEmpty: () => true }),
		);
		await settle();
		expect(result.current.keyMode).toBe(true);
	});

	it("stays on the master password when no key is plugged in", async () => {
		const key = fakeKey(false);
		const { result } = renderHook(() =>
			useKeyPinMode(key.adapter, { enabled: true, passwordEmpty: () => true }),
		);
		await settle();
		expect(result.current.keyMode).toBe(false);
	});

	it("switches to the PIN when a key is plugged in while the password field is empty", async () => {
		const key = fakeKey(false);
		const { result } = renderHook(() =>
			useKeyPinMode(key.adapter, { enabled: true, passwordEmpty: () => true }),
		);
		await settle();
		key.state.present = true;
		await tick();
		expect(result.current.keyMode).toBe(true);
	});

	it("does not pull the field away from someone typing their password", async () => {
		const key = fakeKey(false);
		const { result } = renderHook(() =>
			useKeyPinMode(key.adapter, { enabled: true, passwordEmpty: () => false }),
		);
		await settle();
		key.state.present = true;
		await tick();
		expect(result.current.keyMode).toBe(false);
	});

	it("leaves a chosen master password alone while the same key stays plugged in", async () => {
		const key = fakeKey(true);
		const { result } = renderHook(() =>
			useKeyPinMode(key.adapter, { enabled: true, passwordEmpty: () => true }),
		);
		await settle();
		act(() => result.current.setKeyMode(false));
		await tick();
		await tick();
		expect(result.current.keyMode).toBe(false);
	});

	it("does nothing where the PIN is not Bramble's to ask for", async () => {
		const { result } = renderHook(() =>
			useKeyPinMode(undefined, { enabled: true, passwordEmpty: () => true }),
		);
		await settle();
		expect(result.current.keyMode).toBe(false);
	});
});

describe("useKeyStatus", () => {
	it("says what the key needs, until it is done", async () => {
		const key = fakeKey(true);
		const { result } = renderHook(() => useKeyStatus(key.adapter));
		await key.send({ state: "insert" });
		expect(result.current).toBe("insert");
		await key.send({ state: "touch" });
		expect(result.current).toBe("touch");
		await key.send({ state: "done" });
		expect(result.current).toBeNull();
	});
});

describe("securityKeyErrorText", () => {
	const text = (e: unknown) => securityKeyErrorText(e, "unlock");

	it("says how many tries a wrong PIN leaves", () => {
		expect(text(new SecurityKeyError("wrong", "Wrong PIN.", 7))).toBe("Wrong PIN. 7 tries left.");
		expect(text(new SecurityKeyError("wrong", "Wrong PIN.", 1))).toBe("Wrong PIN. 1 try left.");
		expect(text(new SecurityKeyError("wrong", "Wrong PIN."))).toBe("Wrong PIN.");
	});

	it("says what to do about a blocked PIN", () => {
		expect(text(new SecurityKeyError("blocked", "x"))).toBe(
			"This key's PIN is blocked. Reset the key to use it again.",
		);
		// The same words for a key plugged in and one held to a phone: either way the key has to
		// lose power before it takes a PIN again.
		expect(text(new SecurityKeyError("auth-blocked", "x"))).toBe(
			"Take your key away or unplug it, then try again.",
		);
	});

	it("keeps any other error's own message", () => {
		expect(text(new Error("No key was used to unlock."))).toBe("No key was used to unlock.");
	});
});

describe("securityKeyErrorText in the desktop's own words", () => {
	const cancelled = () =>
		new Error("Registration was cancelled or timed out.", {
			cause: new DOMException("x", "NotAllowedError"),
		});

	it("says a key never answered an add, rather than a browser's two taps", () => {
		expect(securityKeyErrorText(cancelled(), "add")).toBe(
			"Your key didn't answer in time. Try again.",
		);
	});

	it("says no added key answered an unlock, rather than naming browsers", () => {
		expect(securityKeyErrorText(cancelled(), "unlock")).toBe(
			"None of your keys answered. Try again, or use your master password.",
		);
	});

	it("says what to do when Linux won't let Bramble open the key", () => {
		expect(securityKeyErrorText(new SecurityKeyError("no-access", "x"), "add")).toBe(
			"Bramble can't open your security key. See Security keys on Linux in the help.",
		);
	});

	it("says the key is still busy with an earlier request", () => {
		expect(securityKeyErrorText(new SecurityKeyError("busy", "x"), "unlock")).toBe(
			"Your key is still busy. Try again in a moment.",
		);
	});

	it("says a key is already in the vault rather than adding it twice", () => {
		expect(securityKeyErrorText(new SecurityKeyError("already-added", "x"), "add")).toBe(
			"This key is already added.",
		);
	});

	it("asks for a security key when Windows saved the key to a phone or this PC", () => {
		expect(securityKeyErrorText(new SecurityKeyError("not-security-key", "x"), "add")).toBe(
			"Bramble Desktop only adds security keys. Try again and choose Security key.",
		);
	});
});
