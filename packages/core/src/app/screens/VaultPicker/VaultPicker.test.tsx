/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import { VaultPicker } from "./VaultPicker";

vi.mock("../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		selectVault: () => {},
		vaults: [
			{ id: "v1", label: "Personal", createdAt: 1, number: 1 },
			{ id: "v2", label: "Work", createdAt: 2, number: 2 },
		],
	}),
}));
const deleteLockedVault = vi.hoisted(() => vi.fn(async (_id: string) => true));
vi.mock("../../../hooks/useVault", () => ({ useVaultActions: () => ({ deleteLockedVault }) }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

function mount() {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider
				platform={
					{
						shell: { openSetup: async () => {} },
						crypto: {},
						storage: { getMeta: async () => undefined },
					} as unknown as Platform
				}
			>
				<VaultPicker />
			</PlatformProvider>
		</I18nProvider>,
	);
}

// The desktop's shell rejects with a plain string.
it.each([new Error("the disk is full"), "the disk is full"])(
	"says why a vault couldn't be deleted",
	async (cause) => {
		deleteLockedVault.mockRejectedValueOnce(cause);
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Delete a vault" }));
		fireEvent.click(screen.getAllByTestId("vault-row")[0] as HTMLElement);
		fireEvent.change(screen.getByLabelText("Type Personal to confirm"), {
			target: { value: "Personal" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Delete vault" }));
		expect(await screen.findByText("the disk is full")).toBeTruthy();
	},
);

it("goes down the rows with the arrow keys, and stops at the ends", () => {
	mount();
	const rows = [
		...screen.getAllByTestId("vault-row"),
		screen.getByRole("button", { name: "Add a vault" }),
	];
	const press = (key: string) => fireEvent.keyDown(window, { key });

	press("ArrowDown");
	expect(document.activeElement).toBe(rows[0]);
	press("ArrowDown");
	press("ArrowDown");
	expect(document.activeElement).toBe(rows[2]);
	press("ArrowDown");
	expect(document.activeElement).toBe(rows[2]);
	press("ArrowUp");
	expect(document.activeElement).toBe(rows[1]);
});
