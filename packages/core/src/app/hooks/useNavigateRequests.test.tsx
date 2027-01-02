/** @vitest-environment happy-dom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { holdLock } from "../entry-save";
import { useNavigateRequests } from "./useNavigateRequests";

const h = vi.hoisted(() => ({
	activeId: "P",
	opening: false,
	log: [] as string[],
}));
vi.mock("../../hooks/useVault", () => ({
	useVault: () => ({ opening: h.opening }),
	useVaultActions: () => ({
		switchVault: async (id: string) => {
			h.log.push(`switch ${id}`);
			h.activeId = id;
			h.opening = true;
		},
	}),
}));
vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ activeId: h.activeId, vaults: [{ id: "P" }, { id: "W" }] }),
}));

let ask: (href: string, vaultId?: string) => void = () => {};
const platform = {
	shell: {
		onNavigateRequest: (cb: typeof ask) => {
			ask = cb;
			return () => {};
		},
	},
} as unknown as Platform;

function Screen() {
	useNavigateRequests((href) => h.log.push(`go ${href}`));
	return null;
}
const tree = () => (
	<PlatformProvider platform={platform}>
		<Screen />
	</PlatformProvider>
);

beforeEach(() => {
	h.activeId = "P";
	h.opening = false;
	h.log = [];
});
afterEach(cleanup);

it("goes straight there in the vault on the screen, or with none named", async () => {
	render(tree());
	await act(async () => ask("/vault/1", "P"));
	await act(async () => ask("/vault/2"));
	expect(h.log).toEqual(["go /vault/1", "go /vault/2"]);
});

it("shows the entry's vault first, and goes there once it's the one open", async () => {
	const { rerender } = render(tree());
	await act(async () => ask("/vault/1", "W"));
	expect(h.log).toEqual(["switch W"]);
	h.opening = false;
	rerender(tree());
	expect(h.log).toEqual(["switch W", "go /vault/1"]);
	rerender(tree());
	expect(h.log).toHaveLength(2);
});

it("stays put while a save fails, and for a vault that's gone", async () => {
	render(tree());
	const saving = holdLock();
	await act(async () => ask("/vault/1", "W"));
	await act(async () => saving(false));
	await act(async () => ask("/vault/1", "deleted"));
	expect(h.log).toEqual([]);
});
