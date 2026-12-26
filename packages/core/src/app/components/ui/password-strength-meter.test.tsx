/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const STRONG = "s3cr3t-pw-01-longer";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
// Each test starts before the word lists are in, as the app does.
beforeEach(() => vi.resetModules());
afterEach(cleanup);

/** The meter, with a `show` that renders it for a password. */
async function meter() {
	const { PasswordStrengthMeter } = await import("./password-strength-meter");
	const ui = (value: string) => (
		<I18nProvider i18n={i18n}>
			<PasswordStrengthMeter value={value} />
		</I18nProvider>
	);
	const { container, rerender } = render(ui(""));
	return { container, show: (value: string) => rerender(ui(value)) };
}

it("takes its room before the word lists are in, so nothing below it moves later", async () => {
	const { container, show } = await meter();
	expect(container.firstChild).toBeNull();

	show(STRONG);
	const row = container.firstChild;
	expect(row).not.toBeNull();
	expect(screen.queryByText("Very strong")).toBeNull();

	await screen.findByText("Very strong");
	expect(container.firstChild).toBe(row);
});

it("shows the score with the password once they are", async () => {
	const { loadPasswordScorer } = await import("../../../util/password-strength");
	await loadPasswordScorer();
	const { container, show } = await meter();
	show(STRONG);
	expect(screen.getByText("Very strong")).toBeTruthy();
	show("password");
	expect(screen.getByText("Very weak")).toBeTruthy();
	show("");
	expect(container.firstChild).toBeNull();
});
