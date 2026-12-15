/** @vitest-environment happy-dom */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => {} }));

const { ignoreStrayDrops } = await import("./window-chrome");

beforeAll(() => ignoreStrayDrops());
afterEach(() => {
	document.body.innerHTML = "";
});

const LINK = ["text/uri-list", "text/plain"];
const FILE = ["Files"];

/** Drags `types` over the element at `selector` and drops them; whether the window refused each. */
function drag(html: string, selector: string, types: string[], handled = false) {
	document.body.innerHTML = html;
	const target = document.querySelector(selector);
	if (handled) target?.addEventListener("drop", (e) => e.preventDefault());
	return (["dragover", "drop"] as const).map((type) => {
		const event = new Event(type, { bubbles: true, cancelable: true });
		const dataTransfer = { types, dropEffect: "copy" };
		Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
		target?.dispatchEvent(event);
		return dataTransfer.dropEffect === "none" && event.defaultPrevented;
	});
}

describe("drops on the vault window", () => {
	it("refuse a link anywhere but a text field, so the window keeps the app", () => {
		expect(drag("<main><p>x</p></main>", "p", LINK)).toEqual([true, true]);
		expect(drag('<input type="checkbox">', "input", LINK)).toEqual([true, true]);
		expect(drag("<button>x</button>", "button", LINK)).toEqual([true, true]);
	});

	it("let text land in a field", () => {
		expect(drag("<textarea></textarea>", "textarea", LINK)).toEqual([false, false]);
		expect(drag('<input type="text">', "input", LINK)).toEqual([false, false]);
		expect(drag('<input type="url">', "input", LINK)).toEqual([false, false]);
		expect(drag("<input>", "input", ["text/plain"])).toEqual([false, false]);
		expect(drag('<div contenteditable="true"><b>x</b></div>', "b", LINK)).toEqual([false, false]);
	});

	it("refuse a file even on a field", () => {
		expect(drag("<p>x</p>", "p", FILE)).toEqual([true, true]);
		expect(drag('<input type="text">', "input", FILE)).toEqual([true, true]);
	});

	it("leave a drop a box has taken alone", () => {
		expect(drag("<div>box</div>", "div", FILE, true)).toEqual([true, false]);
	});
});
