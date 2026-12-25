/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AddDropdown } from "./AddDropdown";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

describe("the add menu", () => {
	it("offers every kind of entry, and says which was picked", () => {
		const onCreate = vi.fn();
		render(
			<I18nProvider i18n={i18n}>
				<AddDropdown onCreate={onCreate} />
			</I18nProvider>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Add New" }));
		for (const label of ["Login", "Payment card", "Identity", "Secure note", "SSH key"]) {
			expect(screen.getByText(label), label).toBeTruthy();
		}
		fireEvent.click(screen.getByText("Identity"));
		expect(onCreate).toHaveBeenCalledWith("identity");
	});
});
