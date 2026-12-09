/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import { EmptyVault } from "./EmptyVault";

const h = vi.hoisted(() => ({
	navigate: vi.fn(),
	openSetup: vi.fn(async () => {}),
	onCreate: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => h.navigate }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	h.navigate.mockClear();
	h.openSetup.mockClear();
	h.onCreate.mockClear();
});
afterEach(cleanup);

function mount(glyph = false) {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ shell: { openSetup: h.openSetup } } as unknown as Platform}>
				<EmptyVault onCreate={h.onCreate} glyph={glyph} />
			</PlatformProvider>
		</I18nProvider>,
	);
}

it("adds the first item from the same choice of kinds as New", () => {
	mount();
	fireEvent.click(screen.getByRole("button", { name: "Add your first item" }));
	fireEvent.click(screen.getByText("Payment card"));
	expect(h.onCreate).toHaveBeenCalledWith("card");
});

it("opens the import screen", () => {
	mount();
	fireEvent.click(screen.getByRole("button", { name: "Import from another app" }));
	expect(h.openSetup).toHaveBeenCalledWith("import");
});

it("opens the Devices page to add a device", () => {
	mount();
	fireEvent.click(screen.getByRole("button", { name: "Add a device" }));
	expect(h.navigate).toHaveBeenCalledWith({
		to: "/settings",
		search: { tab: "sync", page: "devices" },
	});
});

it("puts the glyph over the title only where asked (the right pane)", () => {
	const glyphs = () => document.querySelectorAll('[style*="mask-image"]').length;
	mount();
	expect(glyphs()).toBe(0);
	cleanup();
	mount(true);
	expect(glyphs()).toBe(1);
});
