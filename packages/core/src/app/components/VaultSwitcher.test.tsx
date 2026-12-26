/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { holdLock } from "../entry-save";
import { ToastProvider } from "./ui/toast";
import { VaultSwitcher } from "./VaultSwitcher";

const h = vi.hoisted(() => ({
	switchVault: vi.fn(async (_id: string) => {}),
	openSetup: vi.fn(async () => {}),
}));

vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: "v1",
		vaults: [
			{ id: "v1", label: "Personal", createdAt: 1, number: 1, color: "sky" },
			{ id: "v2", label: "", createdAt: 2, number: 2 },
		],
	}),
}));
vi.mock("../../hooks/useVault", () => ({
	useVaultActions: () => ({ switchVault: h.switchVault }),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	h.switchVault.mockClear();
	h.openSetup.mockClear();
});
afterEach(cleanup);

/** Let everything already settled run on. */
const settle = () => act(async () => {});

function mount() {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider
				platform={
					{
						shell: { openSetup: h.openSetup },
						// No sync kept for either vault.
						storage: { getMeta: async () => undefined },
					} as unknown as Platform
				}
			>
				<ToastProvider>
					<VaultSwitcher />
				</ToastProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
	fireEvent.click(screen.getByTestId("active-vault-label"));
}

it("shows the open vault's name, and lists every vault with that one marked", async () => {
	mount();
	expect(screen.getByTestId("active-vault-label").textContent).toBe("Personal");
	const items = screen.getAllByRole("menuitem").map((i) => i.textContent);
	expect(items).toEqual([
		expect.stringContaining("Personal"),
		expect.stringContaining("Vault 2"),
		"Add a vault",
	]);
	// Each with its sync under its name.
	expect(await screen.findAllByText("This device only")).toHaveLength(2);
	expect(screen.getByRole("menuitem", { name: /Personal/ }).getAttribute("aria-current")).toBe(
		"true",
	);
});

it("switches to the vault picked", async () => {
	mount();
	fireEvent.click(screen.getByRole("menuitem", { name: /Vault 2/ }));
	await waitFor(() => expect(h.switchVault).toHaveBeenCalledWith("v2"));
});

it("does nothing for the vault already open", async () => {
	mount();
	fireEvent.click(screen.getByRole("menuitem", { name: /Personal/ }));
	await settle();
	expect(h.switchVault).not.toHaveBeenCalled();
});

it("lets a running save finish first, since switching drops the key it needs", async () => {
	const release = holdLock();
	mount();
	fireEvent.click(screen.getByRole("menuitem", { name: /Vault 2/ }));
	await settle();
	expect(h.switchVault).not.toHaveBeenCalled();
	release(true);
	await waitFor(() => expect(h.switchVault).toHaveBeenCalledWith("v2"));
});

it("stays when that save fails, so the entry isn't lost", async () => {
	const release = holdLock();
	mount();
	fireEvent.click(screen.getByRole("menuitem", { name: /Vault 2/ }));
	release(false);
	await settle();
	expect(h.switchVault).not.toHaveBeenCalled();
	// The form says what went wrong.
	expect(screen.queryByText("Couldn't switch vaults.")).toBeNull();
});

it("opens the setup flow to add a vault", () => {
	mount();
	fireEvent.click(screen.getByRole("menuitem", { name: /Add a vault/ }));
	expect(h.openSetup).toHaveBeenCalled();
	expect(h.switchVault).not.toHaveBeenCalled();
});

it("says so when the switch doesn't happen", async () => {
	h.switchVault.mockRejectedValueOnce(new Error("lock failed"));
	mount();
	fireEvent.click(screen.getByRole("menuitem", { name: /Vault 2/ }));
	await waitFor(() => expect(screen.getByText("Couldn't switch vaults.")).toBeTruthy());
});
