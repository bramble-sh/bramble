/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it } from "vitest";
import { Modal } from "./modal";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

afterEach(() => {
	cleanup();
	document.body.style.overflow = "";
});

const dialogs = (under: boolean, over: boolean) => (
	<I18nProvider i18n={i18n}>
		<Modal open={under} onClose={() => {}}>
			Under
		</Modal>
		<Modal open={over} onClose={() => {}}>
			Over
		</Modal>
	</I18nProvider>
);
const pageScroll = () => document.body.style.overflow;

it("keeps the page still while a dialog is open", () => {
	const { rerender } = render(dialogs(true, false));
	expect(pageScroll()).toBe("hidden");
	rerender(dialogs(false, false));
	expect(pageScroll()).toBe("");
});

it("lets the page scroll again when a dialog and the one over it close together", () => {
	const { rerender } = render(dialogs(true, false));
	rerender(dialogs(true, true));
	rerender(dialogs(false, false));
	expect(pageScroll()).toBe("");
});

it("keeps the page still until the last of two dialogs closes, in either order", () => {
	const { rerender } = render(dialogs(true, false));
	for (const [under, over] of [
		[false, true],
		[true, false],
	] as const) {
		rerender(dialogs(true, true));
		rerender(dialogs(under, over));
		expect(pageScroll()).toBe("hidden");
	}
	rerender(dialogs(false, false));
	expect(pageScroll()).toBe("");
});

it("puts back the page's own overflow", () => {
	document.body.style.overflow = "clip";
	const { rerender } = render(dialogs(true, true));
	rerender(dialogs(false, false));
	expect(pageScroll()).toBe("clip");
});
