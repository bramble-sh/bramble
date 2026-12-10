/** @vitest-environment happy-dom */
import { act, render, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearPendingTotp, takePendingTotp } from "../pending-totp";
import { type TotpHandoff, useHeldTotpHandoff, useTotpHandoffRoute } from "./useTotpHandoffRoute";

const URI = "otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";

function setup(handoff: TotpHandoff | undefined, open: boolean) {
	const go = vi.fn();
	const taken = vi.fn();
	const hook = renderHook(
		({ handoff, open }: { handoff: TotpHandoff | undefined; open: boolean }) =>
			useTotpHandoffRoute(handoff, open, go, taken),
		{ initialProps: { handoff, open } },
	);
	return { go, taken, rerender: hook.rerender };
}

/** A shell's `onTotpHandoff`, fired by hand. */
function shell() {
	let deliver: ((uri: string) => void) | null = null;
	const subscribe = vi.fn((cb: (uri: string) => void) => {
		deliver = cb;
		return () => {
			deliver = null;
		};
	});
	return {
		subscribe,
		arrive: (uri: string) => act(() => deliver?.(uri)),
		listening: () => deliver !== null,
	};
}

beforeEach(() => clearPendingTotp());

describe("useTotpHandoffRoute", () => {
	it("parks the key, opens the setup screen, and says the arrival was taken", () => {
		const handoff = { uri: URI };
		const { go, taken } = setup(handoff, true);
		expect(go).toHaveBeenCalledTimes(1);
		expect(takePendingTotp()).toBe(URI);
		expect(taken).toHaveBeenCalledExactlyOnceWith(handoff);
	});

	it("waits for the vault to unlock", () => {
		const handoff = { uri: URI };
		const { go, taken, rerender } = setup(handoff, false);
		expect(go).not.toHaveBeenCalled();
		expect(taken).not.toHaveBeenCalled();
		rerender({ handoff, open: true });
		expect(go).toHaveBeenCalledTimes(1);
		expect(taken).toHaveBeenCalledTimes(1);
	});

	// The shell keeps the last handoff, so every unlock would otherwise reopen the screen.
	it("does not reopen the screen for the same arrival after a lock", () => {
		const handoff = { uri: URI };
		const { go, rerender } = setup(handoff, true);
		rerender({ handoff, open: false });
		rerender({ handoff, open: true });
		expect(go).toHaveBeenCalledTimes(1);
	});

	// Opening the same setup link twice is two arrivals, not a replay.
	it("opens the screen again when the same link arrives again", () => {
		const { go, rerender } = setup({ uri: URI }, true);
		takePendingTotp();
		rerender({ handoff: { uri: URI }, open: true });
		expect(go).toHaveBeenCalledTimes(2);
		expect(takePendingTotp()).toBe(URI);
	});
});

describe("useHeldTotpHandoff", () => {
	it("holds each arrival until it is taken", () => {
		const { subscribe, arrive } = shell();
		const { result } = renderHook(() => useHeldTotpHandoff(subscribe));
		expect(result.current[0]).toBeUndefined();
		arrive(URI);
		const first = result.current[0];
		expect(first).toEqual({ uri: URI });
		act(() => result.current[1](first!));
		expect(result.current[0]).toBeUndefined();
	});

	// A link opened after the screen took the last one is a new arrival, and must wait its turn.
	it("keeps a newer arrival when an older one is taken", () => {
		const { subscribe, arrive } = shell();
		const { result } = renderHook(() => useHeldTotpHandoff(subscribe));
		arrive(URI);
		const first = result.current[0]!;
		arrive(URI);
		const second = result.current[0];
		expect(second).not.toBe(first);
		act(() => result.current[1](first));
		expect(result.current[0]).toBe(second);
	});

	it("stops listening when the shell unmounts", () => {
		const { subscribe, listening } = shell();
		const { unmount } = renderHook(() => useHeldTotpHandoff(subscribe));
		expect(listening()).toBe(true);
		unmount();
		expect(listening()).toBe(false);
	});

	// The shell keeps its state while App remounts (after Import or Create vault): a key already
	// shown must not reopen the setup screen.
	it("does not reopen the screen when App remounts", () => {
		const { subscribe, arrive } = shell();
		const go = vi.fn();
		function InnerApp(props: { handoff?: TotpHandoff; taken: (h: TotpHandoff) => void }) {
			useTotpHandoffRoute(props.handoff, true, go, props.taken);
			return null;
		}
		function Root({ app }: { app: boolean }) {
			const [handoff, taken] = useHeldTotpHandoff(subscribe);
			return app ? <InnerApp handoff={handoff} taken={taken} /> : null;
		}
		const view = render(<Root app />);
		arrive(URI);
		expect(go).toHaveBeenCalledTimes(1);
		clearPendingTotp();
		view.rerender(<Root app={false} />);
		view.rerender(<Root app />);
		expect(go).toHaveBeenCalledTimes(1);
		expect(takePendingTotp()).toBeNull();
	});
});
