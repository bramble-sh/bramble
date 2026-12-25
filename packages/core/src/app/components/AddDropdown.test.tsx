/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clearOverrides, setOverride } from "../../dev-flags";
import { AddDropdown } from "./AddDropdown";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	clearOverrides();
});

function open() {
	render(
		<I18nProvider i18n={i18n}>
			<AddDropdown onCreate={vi.fn()} />
		</I18nProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Add New" }));
}

// Identities ship dark until the guard release has reached every target (docs/identities.md).
describe("the add menu's identity item", () => {
	it("is hidden while the identity flag is off", () => {
		open();
		expect(screen.getByText("Payment card")).toBeTruthy();
		expect(screen.queryByText("Identity")).toBeNull();
	});

	it("is offered once the flag is on", () => {
		setOverride("identityEntries", true);
		open();
		expect(screen.getByText("Identity")).toBeTruthy();
	});
});
