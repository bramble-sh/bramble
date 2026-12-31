/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SecuritySection } from "./SecuritySection";

const here = vi.hoisted(() => ({ keys: true, biometric: true, common: true, browserKeys: true }));

vi.mock("../../../hooks/useWebauthnUnlock", () => ({ useWebauthnUnlock: () => here.keys }));
vi.mock("./MasterPasswordSection", () => ({ MasterPasswordSection: () => <p>password row</p> }));
vi.mock("./TapToUnlockSection", () => ({ TapToUnlockSection: () => <p>keys row</p> }));
vi.mock("./BiometricSection", () => ({
	BiometricSection: () => (here.biometric ? <p>biometric row</p> : null),
}));
vi.mock("../../../components/CommonPassword", () => ({
	CommonPassword: () => (here.common ? <p>common password row</p> : null),
}));
vi.mock("./BrowserUnlockKeysSection", () => ({
	BrowserUnlockKeysSection: () => (here.browserKeys ? <p>browser row</p> : null),
}));
vi.mock("./RecoveryCodeSection", () => ({ RecoveryCodeSection: () => <p>code row</p> }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

afterEach(() => {
	cleanup();
	Object.assign(here, { keys: true, biometric: true, common: true, browserKeys: true });
});

const mount = () =>
	render(
		<I18nProvider i18n={i18n}>
			<SecuritySection />
		</I18nProvider>,
	);

it("puts every way in beside the master password under one heading", () => {
	mount();
	expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual([
		"Master password",
		"Additional unlock methods",
		"Emergency code",
	]);
	const methods = screen.getByRole("heading", { name: "Additional unlock methods" }).parentElement!;
	expect(
		within(methods)
			.getAllByText(/row$/)
			.map((p) => p.textContent),
	).toEqual(["keys row", "biometric row", "common password row", "browser row"]);
});

it("drops the heading where there is no other way in", () => {
	Object.assign(here, { keys: false, biometric: false, common: false, browserKeys: false });
	mount();
	expect(screen.queryByRole("heading", { name: "Additional unlock methods" })).toBeNull();
});
