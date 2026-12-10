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
	const go = vi.fn();
	const taken = vi.fn();
	const hook = renderHook(
		({ login, open, formOpen }: Props) => usePendingLoginRoute(login, open, formOpen, go, taken),
		{ initialProps },
	);
	return { go, taken, rerender: hook.rerender };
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

	it("never opens the same capture twice, across a lock", () => {
		const a = capture("a");
		const { go, rerender } = setup({ login: a, open: true, formOpen: false });
		rerender({ login: a, open: false, formOpen: false });
		rerender({ login: a, open: true, formOpen: false });
		expect(go).toHaveBeenCalledTimes(1);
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

	// A lock before the form showed: the next capture isn't held for a form that never came.
	it("offers the next capture after a lock interrupted the last one", () => {
		const [a, b] = [capture("a"), capture("b")];
		const { go, rerender } = setup({ login: a, open: true, formOpen: false });
		rerender({ login: b, open: false, formOpen: false });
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
