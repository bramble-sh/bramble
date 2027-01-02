/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import type { Entry } from "../../hooks/useVault";
import { MoveEntriesDialog } from "./MoveEntriesDialog";

const h = vi.hoisted(() => ({
	conflicts: new Map<string, unknown>(),
	files: [] as { entryId?: string }[],
	canStage: true,
	start: vi.fn(async (_opts: { ids: readonly string[]; into: string; keep: boolean }) => {}),
}));

vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: "v1",
		vaults: [
			{ id: "v1", label: "Personal", createdAt: 1, number: 1 },
			{ id: "v2", label: "Family", createdAt: 2, number: 2 },
			{ id: "v3", label: "", createdAt: 3, number: 3 },
		],
	}),
}));
vi.mock("../../hooks/useVault", () => ({
	useVaultState: () => ({ conflicts: h.conflicts, files: h.files }),
}));
vi.mock("../hooks/useVaultTransfer", () => ({ useVaultTransfer: () => ({ start: h.start }) }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	h.conflicts = new Map();
	h.files = [];
	h.canStage = true;
	h.start.mockClear();
});
afterEach(cleanup);

const login = (id: string): Entry => ({
	id,
	type: "login",
	name: id,
	urls: [],
	username: "u",
	password: "p",
});

// Only the browser extension can carry an attachment into another vault (VaultFiles.stage).
const platform = () =>
	({
		files: { forVault: () => (h.canStage ? { stage: async () => ({}) } : {}) },
		storage: { getMeta: async () => undefined },
		crypto: {},
	}) as unknown as Platform;

function mount(entries: Entry[], onDone = vi.fn()) {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform()}>
				<MoveEntriesDialog open entries={entries} onClose={vi.fn()} onDone={onDone} />
			</PlatformProvider>
		</I18nProvider>,
	);
	return onDone;
}

it("offers every vault but the open one", () => {
	mount([login("a")]);
	expect(screen.queryByRole("button", { name: /Personal/ })).toBeNull();
	expect(screen.getByRole("button", { name: /Family/ })).toBeTruthy();
	expect(screen.getByRole("button", { name: /Vault 3/ })).toBeTruthy();
});

it("moves the entries to the vault picked", async () => {
	const onDone = mount([login("a"), login("b")]);
	fireEvent.click(screen.getByRole("button", { name: /Family/ }));
	await waitFor(() =>
		expect(h.start).toHaveBeenCalledWith({ ids: ["a", "b"], into: "v2", keep: false }),
	);
	expect(onDone).toHaveBeenCalled();
});

it("copies instead when a copy is kept here", async () => {
	mount([login("a")]);
	fireEvent.click(screen.getByRole("checkbox", { name: /Keep a copy in Personal/ }));
	fireEvent.click(screen.getByRole("button", { name: /Family/ }));
	await waitFor(() => expect(h.start).toHaveBeenCalledWith({ ids: ["a"], into: "v2", keep: true }));
});

it("won't move an entry with a sync conflict, but will copy it", async () => {
	h.conflicts = new Map([["b", { versions: 1 }]]);
	mount([login("a"), login("b")]);
	expect(screen.getByText(/Resolve sync conflicts first/)).toBeTruthy();
	expect((screen.getByRole("button", { name: /Family/ }) as HTMLButtonElement).disabled).toBe(true);

	fireEvent.click(screen.getByRole("checkbox", { name: /Keep a copy in Personal/ }));
	expect((screen.getByRole("button", { name: /Family/ }) as HTMLButtonElement).disabled).toBe(
		false,
	);
});

it("says why when the move can't start", async () => {
	h.start.mockRejectedValueOnce(new Error("disk full"));
	const onDone = mount([login("a")]);
	fireEvent.click(screen.getByRole("button", { name: /Family/ }));
	await waitFor(() => expect(screen.getByText("disk full")).toBeTruthy());
	expect(onDone).not.toHaveBeenCalled();
});

it("won't move entries with attachments from an app that can't carry them, and says so", () => {
	h.canStage = false;
	h.files = [{ entryId: "a" }];
	mount([login("a"), login("b")]);
	expect(screen.getByText(/Attachments can't move from this app/)).toBeTruthy();
	expect((screen.getByRole("button", { name: /Family/ }) as HTMLButtonElement).disabled).toBe(true);

	fireEvent.click(screen.getByRole("checkbox", { name: /Keep a copy in Personal/ }));
	expect(screen.getByText("Attachments stay in Personal.")).toBeTruthy();
	expect((screen.getByRole("button", { name: /Family/ }) as HTMLButtonElement).disabled).toBe(
		false,
	);
});

it("moves entries with attachments where the app can carry them", () => {
	h.files = [{ entryId: "a" }];
	mount([login("a")]);
	expect(screen.queryByText(/Attachments/)).toBeNull();
	expect((screen.getByRole("button", { name: /Family/ }) as HTMLButtonElement).disabled).toBe(
		false,
	);
});
