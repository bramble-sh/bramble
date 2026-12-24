/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import { DataSection } from "./DataSection";

const h = vi.hoisted(() => ({
	exportVault: async (): Promise<boolean> => true,
	show: (_toast: { message: string; variant: string }) => {},
}));

vi.mock("../../../../hooks/useVault", () => ({
	useVault: () => ({ exportVault: h.exportVault, exportToApp: async () => [], files: [] }),
}));
vi.mock("../../../../hooks/useExchangeAvailability", () => ({
	useExchangeAvailability: () => null,
	exchangeBlockedReason: () => null,
}));
vi.mock("../../../components/ui/toast", () => ({ useToast: () => ({ show: h.show }) }));
vi.mock("../../../hooks/useReauth", () => ({ useReauth: () => ({ ready: false }) }));
vi.mock("./KdbxExportDialog", () => ({ KdbxExportDialog: () => null }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

const platform = {
	target: "mobile",
	shell: { appName: "Bramble", exportBytes: async () => true, openSetup: async () => {} },
	crypto: {},
} as unknown as Platform;

function mount() {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<DataSection />
			</PlatformProvider>
		</I18nProvider>,
	);
	return screen.getByRole("button", { name: "Export an encrypted backup" }) as HTMLButtonElement;
}

describe("Settings > Import & backup", () => {
	// On Android the save dialog closes before the copy is done, and a large backup's copy runs on
	// with nothing else on screen. So the button says it is still exporting until the save is
	// whole, and can't start a second export over the first.
	it("shows Export as busy, and takes no second tap, until the backup is saved", async () => {
		let answer: (saved: boolean) => void = () => {};
		const exportVault = vi.fn(
			() =>
				new Promise<boolean>((resolve) => {
					answer = resolve;
				}),
		);
		h.exportVault = exportVault;
		const button = mount();

		fireEvent.click(button);
		await waitFor(() => expect(button.disabled).toBe(true));
		expect(button.textContent).toBe("Exporting…");
		fireEvent.click(button);
		expect(exportVault).toHaveBeenCalledOnce();

		await act(async () => answer(true));
		expect(button.disabled).toBe(false);
		expect(button.textContent).toBe("Export");
	});

	it("takes a tap again once an export fails, and says why", async () => {
		const show = vi.fn();
		h.show = show;
		h.exportVault = async () => {
			throw new Error("No space left on device");
		};
		const button = mount();

		fireEvent.click(button);
		await waitFor(() =>
			expect(show).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Couldn't export the backup: No space left on device",
					variant: "error",
				}),
			),
		);
		expect(button.disabled).toBe(false);
	});
});
