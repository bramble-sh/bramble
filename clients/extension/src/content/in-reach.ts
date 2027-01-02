// Whether a person can get to see a box a fill is about to write into, as it is or by scrolling.
// See docs/autofill.md, "Boxes nobody can see".

import { affordance } from "./affordance";
import { isOffscreen, isRendered, parentAcrossShadow } from "./detection";

const inWindow = (x: number, y: number): boolean =>
	x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;

function centreOf(el: Element): { x: number; y: number; height: number } {
	const r = el.getBoundingClientRect();
	return { x: r.left + r.width / 2, y: r.top + r.height / 2, height: r.height };
}

/** Whether the page draws `el` at a point in the window, under other things or not. Null where the
 *  browser can't say (jsdom, and any engine without CSSOM View). */
function isDrawnAt(el: Element, x: number, y: number): boolean | null {
	const root = el.getRootNode() as Node & Partial<DocumentOrShadowRoot>;
	return root.elementsFromPoint?.(x, y).includes(el) ?? null;
}

/** Whether the page itself scrolls down. A site can hold <html> still and scroll <body>. */
function pageScrolls(): boolean {
	const y = [document.documentElement, document.body].map((el) => getComputedStyle(el).overflowY);
	return !/hidden|clip/.test(y.join()) || /auto|scroll/.test(y.join());
}

/** The element that lays `el` out: its slot in a web component, else its parent. */
const layoutParent = (el: Element): Element | null => el.assignedSlot ?? parentAcrossShadow(el);

/**
 * True if `el` is on the page where a person gets to see it: in view, or scrolled down to. Not one
 * that is hidden, parked beside the page, or cut off by a collapsed panel or a clip. What is drawn
 * over it is `isCovered`'s to say.
 */
export function isInReach(el: Element): boolean {
	if (!isRendered(el) || isOffscreen(el)) return false;
	const { x, y, height } = centreOf(el);
	// People scroll down a form, not across to it.
	if (x >= window.innerWidth || (x < 0 && x + window.scrollX < 0)) return false;
	const drawn = inWindow(x, y) ? isDrawnAt(el, x, y) : false;
	if (drawn) return true;

	// Out of view: in a panel that scrolls, or one that is shut?
	let { position } = getComputedStyle(el);
	for (
		let box = layoutParent(el);
		box && box !== document.body && box !== document.documentElement;
		box = layoutParent(box)
	) {
		const style = getComputedStyle(box);
		// An absolute or fixed box hangs off an ancestor further up; those in between don't cut it.
		const passes = position === "fixed" || (position === "absolute" && style.position === "static");
		if (passes && !/\(/.test(style.transform)) continue;
		position = style.position;
		if (!/auto|scroll|hidden|clip/.test(style.overflow)) continue;
		const r = box.getBoundingClientRect();
		const beside = x < r.left || x >= r.right;
		if (!beside && y >= r.top && y < r.bottom) continue;
		const scrolls = /auto|scroll/.test(style.overflow) && y - r.top + box.scrollTop >= 0;
		return scrolls && !beside && r.height >= height && isInReach(box);
	}
	if (inWindow(x, y)) return drawn === null;
	return position !== "fixed" && pageScrolls();
}

/** Whether `over` is part of a bar that stays put while the page scrolls (a header, a cookie notice),
 *  with room beside it for a box `height` tall. */
function isBarBeside(over: Element, el: Element, height: number): boolean {
	for (let bar: Element | null = over; bar && !bar.contains(el); bar = parentAcrossShadow(bar)) {
		const { position } = getComputedStyle(bar);
		if (position !== "fixed" && position !== "sticky") continue;
		const r = bar.getBoundingClientRect();
		return r.top >= height || window.innerHeight - r.bottom >= height;
	}
	return false;
}

/**
 * True if the page draws something over the middle of `el`, where the picker looks too. The box's own
 * label doesn't count (one that floats in it until it has a value), nor does a bar it scrolls out
 * from under.
 */
export function isCovered(el: Element): boolean {
	const { x, y, height } = centreOf(el);
	if (!inWindow(x, y) || !isDrawnAt(el, x, y)) return false;
	const top = affordance.topmostAt(el as HTMLInputElement, x, y);
	if (!top || el.contains(top)) return false;
	if ((top.closest("label") as HTMLLabelElement | null)?.control === el) return false;
	return !isBarBeside(top, el, height);
}
