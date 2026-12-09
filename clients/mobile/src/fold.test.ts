/** @vitest-environment happy-dom */
import { beforeEach, expect, it, vi } from "vitest";

// registerPlugin() runs at import time, so the native plugin has to be in place first.
const { native, listeners } = vi.hoisted(() => {
	const listeners: ((fold: { x?: number }) => void)[] = [];
	return {
		listeners,
		native: {
			get: vi.fn(),
			addListener: vi.fn(async (_event: string, cb: (fold: { x?: number }) => void) => {
				listeners.push(cb);
				return { remove: async () => {} };
			}),
		},
	};
});
vi.mock("@capacitor/core", () => ({ registerPlugin: () => native }));

const { followFold } = await import("./fold");
const root = document.documentElement;

beforeEach(() => {
	listeners.length = 0;
	root.removeAttribute("data-fold");
	root.style.removeProperty("--fold-x");
});

it("marks where the fold runs down the page, and clears it when the phone folds or turns", async () => {
	native.get.mockResolvedValue({ x: 475.5 });
	followFold();
	await vi.waitFor(() => expect(root.dataset.fold).toBe(""));
	expect(root.style.getPropertyValue("--fold-x")).toBe("475.5px");

	listeners[0]?.({});
	expect(root.hasAttribute("data-fold")).toBe(false);
	expect(root.style.getPropertyValue("--fold-x")).toBe("");

	listeners[0]?.({ x: 391.5 });
	expect(root.style.getPropertyValue("--fold-x")).toBe("391.5px");
});

it("sets nothing where there is no plugin", async () => {
	native.get.mockRejectedValue(new Error("not implemented"));
	native.addListener.mockRejectedValueOnce(new Error("not implemented"));
	followFold();
	await new Promise((r) => setTimeout(r, 0));
	expect(root.hasAttribute("data-fold")).toBe(false);
});
