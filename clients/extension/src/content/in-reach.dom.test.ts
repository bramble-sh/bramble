/**
 * @vitest-environment jsdom
 */
// Which boxes a fill may write into, by where they are. jsdom has no layout and no hit test, so the
// covered and clipped ones are checked in a browser: e2e/extension/identity-fill.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isInReach } from "./in-reach";

const at = new Map<string, [left: number, top: number, width: number, height: number]>();

beforeEach(() => {
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		return new DOMRect(...(at.get(this.id) ?? [0, 0, window.innerWidth, window.innerHeight]));
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	at.clear();
	document.documentElement.removeAttribute("style");
	document.body.removeAttribute("style");
	document.body.innerHTML = "";
});

const el = (id: string) => document.getElementById(id)!;
/** Whether a 200 by 24 box at (`left`, `top`) is in reach. */
function reach(left: number, top: number, html = '<input id="box">'): boolean {
	document.body.innerHTML = html;
	at.set("box", [left, top, 200, 24]);
	return isInReach(el("box"));
}

describe("isInReach", () => {
	it("takes a box in the window or below it, and none beside the page or above it", () => {
		expect(reach(10, 10)).toBe(true);
		expect(reach(10, 5000)).toBe(true);
		expect(reach(-9999, 10)).toBe(false);
		expect(reach(-150, 10)).toBe(false);
		expect(reach(9999, 10)).toBe(false);
		expect(reach(10, -9999)).toBe(false);
	});

	it("takes a box below the window only where something scrolls to it", () => {
		const page = (html: string, body: string) => {
			document.documentElement.style.overflowY = html;
			document.body.style.overflowY = body;
			return reach(10, 5000);
		};
		expect(page("visible", "visible")).toBe(true);
		expect(page("scroll", "hidden")).toBe(true);
		expect(page("hidden", "auto")).toBe(true);
		expect(page("visible", "hidden")).toBe(false);
		expect(page("hidden", "visible")).toBe(false);
		page("visible", "visible");
		expect(reach(10, 5000, '<input id="box" style="position: fixed">')).toBe(false);
	});

	it("takes a box further down a panel that scrolls, and none out of a panel that doesn't", () => {
		const panel = (style: string, height: number, top = 700) => {
			at.set("panel", [0, 0, 300, height]);
			return reach(10, top, `<div id="panel" style="${style}"><input id="box"></div>`);
		};
		expect(panel("overflow: auto", 200)).toBe(true);
		expect(panel("overflow: hidden", 200)).toBe(false);
		expect(panel("overflow: hidden", 0, 5)).toBe(false);
		expect(panel("overflow: auto", 10)).toBe(false);
		// Far below the window too: only the panel's own scroll counts.
		expect(panel("overflow: auto", 200, 5000)).toBe(true);
		expect(panel("overflow: hidden", 200, 5000)).toBe(false);
	});

	it("doesn't take an absolute box for cut off by an ancestor that doesn't hold it", () => {
		at.set("panel", [0, 0, 300, 0]);
		const inside = (panel: string) =>
			reach(
				10,
				5000,
				`<div id="panel" style="overflow: hidden; ${panel}"><input id="box" style="position: absolute"></div>`,
			);
		expect(inside("")).toBe(true);
		expect(inside("position: relative")).toBe(false);
		expect(inside("transform: translateX(0px)")).toBe(false);
	});
});
