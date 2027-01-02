/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { clearOverrides, setOverride } from "../../dev-flags";
import { holdLock } from "../entry-save";
import { ToastProvider } from "./ui/toast";
import { VaultSwitcher } from "./VaultSwitcher";

const h = vi.hoisted(() => ({
	switchVault: vi.fn(async (_id: string) => {}),
	lockVault: vi.fn(async (_id: string) => {}),
	/** The vaults open. */
	open: [] as string[],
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
	useVaultActions: () => ({ switchVault: h.switchVault, lockVault: h.lockVault }),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	h.switchVault.mockClear();
	h.lockVault.mockClear();
	h.openSetup.mockClear();
	h.open = ["v1"];
});
afterEach(() => {
	cleanup();
	clearOverrides();
});

/** Let everything already settled run on. */
const settle = () => act(async () => {});

function mount() {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider
				platform={
					{
						shell: { openSetup: h.openSetup },
						crypto: {
							withVault: (id: string) => ({
								closeVault: async () => {},
								isLocked: async () => !h.open.includes(id),
								onExternalLock: () => () => {},
							}),
						},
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
	// The one on screen has a check where the others have their letters.
	const [onScreen, other] = screen.getAllByRole("menuitem");
	expect(onScreen!.getAttribute("aria-current")).toBe("true");
	expect(onScreen!.textContent).not.toContain("PE");
	expect(onScreen!.querySelector("svg")).not.toBeNull();
	expect(other!.getAttribute("aria-current")).toBeNull();
	expect(other!.textContent).toContain("V2");
	expect(other!.querySelector("svg")).toBeNull();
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

describe("with several vaults open", () => {
	const locks = () => screen.queryAllByRole("menuitem", { name: /^Lock/ });

	beforeEach(() => {
		setOverride("severalVaults", true);
		h.open = ["v1", "v2"];
	});

	it("locks the one whose row is asked, and leaves the menu up", async () => {
		mount();
		fireEvent.click(await screen.findByRole("menuitem", { name: "Lock Vault 2" }));
		expect(h.lockVault).toHaveBeenCalledExactlyOnceWith("v2");
		expect(h.switchVault).not.toHaveBeenCalled();
		expect(locks()).toHaveLength(2);
	});

	it("lets the save on screen finish before locking the vault it is in, but no other", async () => {
		const release = holdLock();
		mount();
		fireEvent.click(await screen.findByRole("menuitem", { name: "Lock Personal" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Lock Vault 2" }));
		await settle();
		expect(h.lockVault.mock.calls).toEqual([["v2"]]);
		release(true);
		await waitFor(() => expect(h.lockVault.mock.calls).toEqual([["v2"], ["v1"]]));
	});

	it("leaves the one open vault to the header's Lock", async () => {
		h.open = ["v1"];
		mount();
		await settle();
		expect(locks()).toEqual([]);
	});

	it("offers none while the setting is off", async () => {
		clearOverrides();
		mount();
		await settle();
		expect(locks()).toEqual([]);
	});
});
