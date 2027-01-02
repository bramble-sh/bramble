/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import type { Entry } from "../../hooks/useVault";
import { loginMode } from "./login";

afterEach(cleanup);
beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

function showWebsite(url: string) {
	const entry = { id: "e1", type: "login", name: "Site", urls: [url], username: "", password: "" };
	const copy = vi.fn();
	const Detail = loginMode.Detail;
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{} as unknown as Platform}>
				<Detail entry={entry as unknown as Entry} copied={null} copy={copy} />
			</PlatformProvider>
		</I18nProvider>,
	);
	return { copy, shown: screen.getByTitle(url) };
}

describe("login detail: a website", () => {
	it("shows the site it opens, not a user name written in front of it", () => {
		const url = "https://www.bank.example@evil.test/login";
		const { copy, shown } = showWebsite(url);
		expect(shown.textContent).toBe("https://evil.test/login");
		// What was saved is still what copy gives.
		fireEvent.click(screen.getByRole("button", { name: "Copy website" }));
		expect(copy).toHaveBeenCalledWith("website", url);
	});

	it("cuts a long address after the site, never inside it", () => {
		const { shown } = showWebsite("https://www.bank.example.a-long-name.evil.test/login?next=/a");
		const cut = shown.querySelector(".truncate");
		expect(cut?.textContent).toBe("/login?next=/a");
		expect(shown.className).not.toContain("truncate");
	});
});
