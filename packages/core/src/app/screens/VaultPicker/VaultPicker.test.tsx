/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import { clearOverrides, setOverride } from "../../../dev-flags";
import { ToastProvider } from "../../components/ui/toast";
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
vi.mock("../../../hooks/useVault", () => ({
	useVaultActions: () => ({ deleteLockedVault, showVault: async () => {} }),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	clearOverrides();
});

function mount(ids?: string[], biometry?: string, open?: () => Promise<string[]>) {
	const status = vi.fn(async () => ({
		ids,
		biometry,
		quick: !!biometry,
		options: { anchor: "v1", browsers: [], untilQuit: false },
		browsers: [],
	}));
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider
				platform={
					{
						shell: { openSetup: async () => {} },
						crypto: {},
						storage: { getMeta: async () => undefined },
						localUnlock: ids && { status, open },
					} as unknown as Platform
				}
			>
				<ToastProvider>
					<VaultPicker />
				</ToastProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
	return status;
}

it.each([
	{ ids: ["v2", "v1"], scope: "all", names: "Personal, Work" },
	{ ids: ["v2"], scope: "selected", names: "Work" },
	{ ids: ["v2", "removed"], scope: "selected", names: "Work" },
])("describes what the common password unlocks for $ids", async ({ ids, scope, names }) => {
	setOverride("severalVaults", true);
	mount(ids);
	const name = `Unlock ${scope} vaults with common password`;
	fireEvent.click(await screen.findByRole("button", { name }));
	expect(within(screen.getByRole("dialog")).getByText(names)).toBeTruthy();
});

it.each([
	["windowsHello", "Windows Hello"],
	["touchId", "Touch ID"],
	["touchIdOrWatch", "Touch ID or Apple Watch"],
	["appleWatch", "Apple Watch"],
])(
	"prompts once for %s and offers the common password on cancellation",
	async (biometry, label) => {
		setOverride("severalVaults", true);
		const open = vi.fn(async () => ["v1", "v2"]).mockRejectedValueOnce("promptCancelled");
		mount(["v1", "v2"], biometry, open);
		const action = await screen.findByRole("button", { name: `Unlock all vaults with ${label}` });
		expect(open).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(action);
		});
		expect(open).toHaveBeenCalledExactlyOnceWith("", null, undefined, true);
		const dialog = within(screen.getByRole("dialog"));
		expect(dialog.getByText("Personal, Work")).toBeTruthy();
		fireEvent.change(dialog.getByLabelText("Common password"), {
			target: { value: "test password" },
		});
		await act(async () => {
			fireEvent.click(dialog.getByRole("button", { name: "Unlock selected vaults" }));
		});
		expect(open).toHaveBeenLastCalledWith("test password", null, undefined, false);
		expect(open).toHaveBeenCalledTimes(2);
	},
);

it("hides the common password shortcut without an enrollment", async () => {
	setOverride("severalVaults", true);
	await act(async () => {
		mount([]);
	});
	expect(screen.queryByRole("button", { name: /common password/ })).toBeNull();
});

it("does not check for a common password with severalVaults off", () => {
	setOverride("severalVaults", false);
	const status = mount(["v1", "v2"]);
	expect(status).not.toHaveBeenCalled();
	expect(screen.queryByRole("button", { name: /common password/ })).toBeNull();
});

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
