/** @vitest-environment happy-dom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ value: "ios" }));
vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => platform.value } }));

const { keepPageTop } = await import("./page-top");
const page = document.documentElement;
const root = document.createElement("div");
root.id = "root";
root.style.paddingTop = "62px";
const save = document.createElement("button");
const field = document.createElement("input");
root.append(save, field);
document.body.append(root);
let scrollTo: ReturnType<typeof vi.spyOn>;

function placed(el: Element, top: number, bottom: number, y: number) {
	vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
		top: top - y,
		bottom: bottom - y,
		height: bottom - top,
	} as DOMRect);
}

/**
 * WebKit scrolled the page by `y`; the keyboard leaves 572pt of an 874pt screen showing. Places
 * are on the page: a Save button in the top bar just below the 62pt status bar (above the page for
 * a control kept off screen), the field lower.
 */
function scrolledBy(
	y: number,
	{ pageHeight = 874, saveTop = 73, saveHeight = 33, fieldBottom = 363 } = {},
) {
	Object.defineProperty(window, "scrollY", { value: y, configurable: true });
	Object.defineProperty(window, "visualViewport", { value: { height: 572 }, configurable: true });
	Object.defineProperty(page, "scrollHeight", { value: pageHeight, configurable: true });
	Object.defineProperty(page, "clientHeight", { value: 874, configurable: true });
	placed(save, saveTop, saveTop + saveHeight, y);
	placed(field, fieldBottom - 50, fieldBottom, y);
	window.dispatchEvent(new Event("scroll"));
}

beforeEach(() => {
	scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("puts the page back when the scroll slid a control under the status bar", () => {
	platform.value = "ios";
	keepPageTop();
	field.focus();

	scrolledBy(44);
	expect(scrollTo).toHaveBeenCalledWith(0, 0);

	scrollTo.mockClear();
	scrolledBy(0);
	expect(scrollTo).not.toHaveBeenCalled();
});

it("keeps a scroll that left every control clear of the status bar", () => {
	field.focus();
	scrolledBy(44, { saveTop: 300 });
	scrolledBy(44, { saveTop: -60 });
	scrolledBy(44, { saveHeight: 0 });
	expect(scrollTo).not.toHaveBeenCalled();
});

it("puts the page back when the scroll took Save off the top, with no status bar", () => {
	field.focus();
	root.style.paddingTop = "0px";
	scrolledBy(44, { saveTop: 8 });
	root.style.paddingTop = "62px";
	expect(scrollTo).toHaveBeenCalledWith(0, 0);
});

it("keeps the scroll when the field typed in needs it, or the page is taller than the screen", () => {
	field.focus();
	scrolledBy(44, { fieldBottom: 600 });
	scrolledBy(300, { pageHeight: 1400 });
	expect(scrollTo).not.toHaveBeenCalled();
});

it("leaves Android alone", () => {
	platform.value = "android";
	const listen = vi.spyOn(window, "addEventListener");
	keepPageTop();
	expect(listen).not.toHaveBeenCalled();
});
