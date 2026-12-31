/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { clearOverrides, setOverride } from "../../dev-flags";
import { CommonPassword } from "./CommonPassword";
import { ToastProvider } from "./ui/toast";

vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: "personal",
		vaults: ["Personal", "Family", "Shop"].map((label) => ({
			id: label.toLowerCase(),
			label,
			createdAt: 1,
		})),
	}),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

afterEach(() => {
	cleanup();
	clearOverrides();
});

function mount({ enabled = true, paired = true, permitted = true } = {}) {
	setOverride("severalVaults", enabled);
	const status = vi.fn(async () => ({ paired, permitted }));
	const canPick = vi.fn(async () => false);
	const platform = { desktopLink: { status, canPick } } as unknown as Platform;
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<CommonPassword />
			</PlatformProvider>
		</I18nProvider>,
	);
	return { status, canPick };
}

it("explains desktop setup, then checks approval again when the user comes back", async () => {
	const { canPick } = mount();
	await screen.findByText(/In the desktop app, go to Settings/);
	expect(screen.getByText("Common password")).toBeTruthy();
	expect(document.querySelector('input[type="password"]')).toBeNull();
	canPick.mockResolvedValue(true);
	fireEvent.focus(window);
	await screen.findByText(/This browser is approved/);
	canPick.mockRejectedValueOnce(new Error("offline"));
	fireEvent.focus(window);
	await screen.findByText("Could not reach the desktop app.");
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	await screen.findByText(/This browser is approved/);
});

it("does not ask an unlinked browser for access", async () => {
	const { status, canPick } = mount({ paired: false });
	await act(async () => {});
	expect(status).toHaveBeenCalledOnce();
	expect(canPick).not.toHaveBeenCalled();
	expect(screen.queryByText("Common password")).toBeNull();
});

it("uses the existing permission message after a revocation", async () => {
	const { canPick } = mount({ permitted: false });
	await screen.findByText(/this browser's permission to talk to it was turned off/);
	expect(canPick).not.toHaveBeenCalled();
});

it("does not probe the desktop with severalVaults off", () => {
	const { status, canPick } = mount({ enabled: false });
	expect(status).not.toHaveBeenCalled();
	expect(canPick).not.toHaveBeenCalled();
	expect(screen.queryByText("Common password")).toBeNull();
});

function desktop(mode: "setup" | "unlock" | "approve", biometry: string | null) {
	setOverride("severalVaults", true);
	const status = vi.fn(async () => ({
		ids: mode === "setup" ? [] : ["personal", "family", "shop"],
		options: { anchor: "personal", browsers: [], untilQuit: false },
		browsers: [],
		biometry,
		quick: mode !== "setup",
	}));
	const open = vi.fn(async () => ["personal", "family"]);
	const enroll = vi.fn(async () => {});
	const platform = {
		localUnlock: { status, open, enroll },
		crypto: {},
		shell: {},
		storage: { getMeta: async () => undefined },
	} as unknown as Platform;
	const request = {
		token: "test-request",
		ids: ["personal", "family"],
		edit: true,
		confirm: mode === "approve",
		browser: "Test browser",
		host: null,
	};
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<ToastProvider>
					{mode === "setup" ? (
						<CommonPassword />
					) : (
						<CommonPassword request={request} onOpen={vi.fn()} />
					)}
				</ToastProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
	return { open, enroll };
}

it("keeps group enrollment separate from per-vault Windows Hello", async () => {
	const { enroll, open } = desktop("setup", "windowsHello");
	fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
	const optIn = screen.getByRole("checkbox", {
		name: "Also unlock selected vaults with Windows Hello",
	});
	expect((optIn as HTMLInputElement).checked).toBe(false);
	fireEvent.click(optIn);
	expect((optIn as HTMLInputElement).checked).toBe(true);
	expect(enroll).not.toHaveBeenCalled();
	for (const name of ["Personal", "Family"]) {
		fireEvent.click(screen.getByRole("checkbox", { name }));
		fireEvent.change(screen.getByLabelText(`Master password for ${name}`), {
			target: { value: `test-${name}` },
		});
	}
	const common = "Cedar-rain-52-brook!";
	for (const label of ["Common password", "Confirm common password"]) {
		fireEvent.change(screen.getByLabelText(label, { selector: "input" }), {
			target: { value: common },
		});
	}
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Save common password" }));
	});
	expect(enroll).toHaveBeenCalledExactlyOnceWith(
		[
			{ id: "personal", password: "test-Personal" },
			{ id: "family", password: "test-Family" },
		],
		common,
		"",
		{ anchor: "personal", browsers: [], editors: [], untilQuit: false },
		true,
	);
	expect(open).not.toHaveBeenCalled();
});

it("requires a desktop click before prompting for a browser and passes its scoped token", async () => {
	const { open } = desktop("unlock", "touchId");
	const button = await screen.findByRole("button", {
		name: "Unlock selected vaults with Touch ID",
	});
	expect(screen.getByText("Personal, Family")).toBeTruthy();
	expect(screen.queryByText(/Shop/)).toBeNull();
	expect(open).not.toHaveBeenCalled();
	await act(async () => {
		fireEvent.click(button);
	});
	expect(open).toHaveBeenCalledExactlyOnceWith("", "personal", "test-request", true);
});

it("uses confirmation alone when the approved desktop vaults are already open", async () => {
	const { open } = desktop("approve", "windowsHello");
	const approve = await screen.findByRole("button", { name: "Approve" });
	expect(screen.queryByText(/Windows Hello/)).toBeNull();
	expect(screen.queryByLabelText("Common password")).toBeNull();
	expect(open).not.toHaveBeenCalled();
	await act(async () => {
		fireEvent.click(approve);
	});
	expect(open).toHaveBeenCalledExactlyOnceWith("", "personal", "test-request", false);
});

it("keeps the common password usable when the platform prompt disappears", async () => {
	const { open } = desktop("unlock", null);
	expect(await screen.findByLabelText("Common password")).toBeTruthy();
	expect(screen.queryByText(/Touch ID|Windows Hello/)).toBeNull();
	expect(open).not.toHaveBeenCalled();
});
