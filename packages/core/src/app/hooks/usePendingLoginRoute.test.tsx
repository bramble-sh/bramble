/** @vitest-environment happy-dom */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { isEntryForm, type PendingLogin, usePendingLoginRoute } from "./usePendingLoginRoute";

const capture = (password: string): PendingLogin => ({
	name: "example.com",
	url: "https://example.com",
	username: "alice",
	password,
});

interface Props {
	login: PendingLogin | undefined;
	open: boolean;
	formOpen: boolean;
}

function setup(initialProps: Props) {
	const host = { go: vi.fn(), prefill: vi.fn(), taken: vi.fn(), done: vi.fn() };
	const hook = renderHook(
		({ login, open, formOpen }: Props) => usePendingLoginRoute(login, open, formOpen, host),
		{ initialProps },
	);
	return { ...host, rerender: hook.rerender };
}

describe("usePendingLoginRoute", () => {
	it("opens the form once the vault is open, and says the capture is taken", () => {
		const a = capture("a");
		const { go, taken, rerender } = setup({ login: a, open: false, formOpen: false });
		expect(go).not.toHaveBeenCalled();
		rerender({ login: a, open: true, formOpen: false });
		expect(go).toHaveBeenCalledWith(a);
		expect(taken).toHaveBeenCalledWith(a);
	});

	it("never opens the same capture twice once the person has closed its form", () => {
		const a = capture("a");
		const { go, done, rerender } = setup({ login: a, open: true, formOpen: false });
		rerender({ login: a, open: true, formOpen: true });
		rerender({ login: a, open: true, formOpen: false });
		expect(done).toHaveBeenCalledWith(a);
		rerender({ login: a, open: false, formOpen: false });
		rerender({ login: a, open: true, formOpen: false });
		expect(go).toHaveBeenCalledTimes(1);
		expect(done).toHaveBeenCalledTimes(1);
	});

	// The router leaves a form for the unlock screen on a lock; until the person closes it
	// themselves, the capture is theirs to finish.
	it("fills a form a lock took away again, for an unlock that returns to it", () => {
		const a = capture("a");
		const { go, prefill, done, rerender } = setup({ login: a, open: true, formOpen: false });
		rerender({ login: undefined, open: true, formOpen: true });
		rerender({ login: undefined, open: false, formOpen: false });
		expect(prefill).toHaveBeenCalledWith(a);
		rerender({ login: undefined, open: true, formOpen: true });
		expect(go).toHaveBeenCalledTimes(1);
		expect(done).not.toHaveBeenCalled();
		rerender({ login: undefined, open: true, formOpen: false });
		expect(done).toHaveBeenCalledWith(a);
	});

	it("opens it again for an unlock that goes elsewhere, before any other capture", () => {
		const [a, b] = [capture("a"), capture("b")];
		const { go, done, rerender } = setup({ login: a, open: true, formOpen: false });
		rerender({ login: b, open: true, formOpen: true });
		rerender({ login: b, open: false, formOpen: false });
		rerender({ login: b, open: true, formOpen: false });
		expect(go.mock.calls).toEqual([[a], [a]]);
		expect(done).not.toHaveBeenCalled();
		rerender({ login: b, open: true, formOpen: true });
		rerender({ login: b, open: true, formOpen: false });
		expect(done).toHaveBeenCalledWith(a);
		expect(go).toHaveBeenLastCalledWith(b);
	});

	// The host offers the next capture as soon as the first is taken.
	it("opens each capture in turn, the next once the first one's form has closed", () => {
		const [a, b] = [capture("a"), capture("b")];
		const { go, rerender } = setup({ login: a, open: true, formOpen: false });
		// Taken, so the host offers b before the router has shown a's form.
		rerender({ login: b, open: true, formOpen: false });
		expect(go).toHaveBeenCalledTimes(1);
		rerender({ login: b, open: true, formOpen: true });
		expect(go).toHaveBeenCalledTimes(1);
		// a's form saved or closed.
		rerender({ login: b, open: true, formOpen: false });
		expect(go).toHaveBeenCalledTimes(2);
		expect(go).toHaveBeenLastCalledWith(b);
	});

	it("waits while an entry form is open", () => {
		const a = capture("a");
		const { go, rerender } = setup({ login: a, open: true, formOpen: true });
		expect(go).not.toHaveBeenCalled();
		rerender({ login: a, open: true, formOpen: false });
		expect(go).toHaveBeenCalledWith(a);
	});

	// A lock before the form showed: that capture's form opens after the unlock, then the next.
	it("opens a capture a lock interrupted before the next one", () => {
		const [a, b] = [capture("a"), capture("b")];
		const { go, rerender } = setup({ login: a, open: true, formOpen: false });
		rerender({ login: b, open: false, formOpen: false });
		rerender({ login: b, open: true, formOpen: false });
		expect(go.mock.calls).toEqual([[a], [a]]);
		rerender({ login: b, open: true, formOpen: true });
		rerender({ login: b, open: true, formOpen: false });
		expect(go).toHaveBeenLastCalledWith(b);
	});
});

describe("isEntryForm", () => {
	it.each([
		["/vault/new/login", true],
		["/vault/new/card", true],
		["/vault/totp-setup", true],
		["/vault/abc123/edit", true],
		["/vault/abc123/edit/", true],
		["/vault", false],
		["/vault/abc123/edit/history", false],
		["/vault/abc123", false],
		["/settings", false],
	])("%s is a form: %s", (path, form) => {
		expect(isEntryForm(path)).toBe(form);
	});
});
