/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { DeleteVaultSection } from "./DeleteVaultSection";

const h = vi.hoisted(() => ({
	hasPasswordSlot: true,
	deleteVault: vi.fn(async (_auth: unknown) => true),
}));
vi.mock("../../../../hooks/useVault", () => ({ useVault: () => h }));
vi.mock("../../../hooks/useWebauthnHandoff", () => ({
	useWebauthnHandoff: () => ({ mustHandOff: false, openWindow: () => {} }),
}));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	h.hasPasswordSlot = true;
});

// The desktop's shell rejects with a plain string.
it.each([
	{ with: "the password", hasPasswordSlot: true, button: "Delete this vault" },
	{ with: "a security key", hasPasswordSlot: false, button: "Confirm with your key" },
])("says why deleting with $with failed", async ({ hasPasswordSlot, button }) => {
	h.hasPasswordSlot = hasPasswordSlot;
	h.deleteVault.mockRejectedValueOnce("the disk is full");
	render(
		<I18nProvider i18n={i18n}>
			<DeleteVaultSection />
		</I18nProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Delete this vault" }));
	if (hasPasswordSlot) {
		fireEvent.change(screen.getByLabelText("Master password"), { target: { value: "pw" } });
	}
	fireEvent.click(screen.getByRole("button", { name: button }));
	expect(await screen.findByText("the disk is full")).toBeTruthy();
});
