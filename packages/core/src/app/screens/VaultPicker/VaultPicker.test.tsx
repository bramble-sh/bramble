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
vi.mock("../../../hooks/useVault", () => ({ useVaultActions: () => ({}) }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

it("goes down the rows with the arrow keys, and stops at the ends", () => {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider
				platform={
					{
						shell: { openSetup: async () => {} },
						storage: { getMeta: async () => undefined },
					} as unknown as Platform
				}
			>
				<VaultPicker />
			</PlatformProvider>
		</I18nProvider>,
	);
	const rows = [
		...screen.getAllByTestId("vault-row"),
		screen.getByRole("button", { name: "Create new vault" }),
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
