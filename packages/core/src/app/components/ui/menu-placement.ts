import { type RefObject, useLayoutEffect, useState } from "react";

/** Space kept between the menu and its button, and between the menu and the edge it stops at. */
const GAP = 8;

interface Span {
	top: number;
	bottom: number;
}

/**
 * Whether the menu opens above its button: only when it doesn't fit below and does fit above. A
 * menu past the bottom of a scrolling list can be scrolled to and one past the top can't, so when
 * it fits neither way it stays below.
 */
export function placeMenu(anchor: Span, clip: Span, menuHeight: number): boolean {
	const below = clip.bottom - anchor.bottom - GAP;
	const above = anchor.top - clip.top - GAP;
	return menuHeight > below && menuHeight <= above;
}

/**
 * The vertical span `el` can show a menu in: its nearest clipping ancestor, less the bars pinned
 * over it (its scroll padding), within the window. `pinned`: `el` is in such a bar itself. Its menu
 * shows over the others, and scrolling can't move it.
 */
function clipOf(el: HTMLElement): Span & { pinned: boolean } {
	let top = 0;
	let bottom = window.innerHeight;
	let pinned = false;
	for (let at = el.parentElement; at; at = at.parentElement) {
		const style = getComputedStyle(at);
		if (style.position === "sticky") pinned = true;
		if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
			const box = at.getBoundingClientRect();
			// "auto" where nothing is pinned.
			const bar = (padding: string) => (pinned ? 0 : Number.parseFloat(padding) || 0);
			top = Math.max(top, box.top + bar(style.scrollPaddingTop));
			bottom = Math.min(bottom, box.bottom - bar(style.scrollPaddingBottom));
			break;
		}
	}
	return { top, bottom, pinned };
}

/**
 * The classes that open an absolutely positioned menu on the side its scrolling list can show
 * (#323), scrolling the list to it when it fits neither side. Under a pinned button, where that
 * can't help, the menu stops at the edge and scrolls itself (#439). Measured once the menu is in the
 * DOM and before it paints, so it never shows on the wrong side first.
 */
export function useMenuPlacement(
	open: boolean,
	anchor: RefObject<HTMLElement | null>,
	menu: RefObject<HTMLElement | null>,
): string {
	const [above, setAbove] = useState(false);
	useLayoutEffect(() => {
		const a = anchor.current;
		const m = menu.current;
		if (!open || !a || !m) {
			setAbove(false);
			return;
		}
		const clip = clipOf(a);
		const up = placeMenu(a.getBoundingClientRect(), clip, m.offsetHeight);
		setAbove(up);
		const box = m.getBoundingClientRect();
		if (up || box.bottom <= clip.bottom) return;
		if (clip.pinned) {
			m.style.maxHeight = `${clip.bottom - GAP - box.top}px`;
			m.style.overflowY = "auto";
		} else {
			m.scrollIntoView?.({ block: "nearest" });
		}
	}, [open, anchor, menu]);
	return above ? "bottom-full mb-2" : "mt-2";
}
