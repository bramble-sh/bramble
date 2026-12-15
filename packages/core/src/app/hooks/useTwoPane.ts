import { useSyncExternalStore } from "react";

/** The narrowest the list may be beside an open entry. */
export const LIST_MIN_WIDTH = 300;
/** The narrowest an open entry may be beside the list: the narrowest a phone shows one. */
export const ENTRY_MIN_WIDTH = 360;

/** From this width the vault shows its list and the open entry side by side: an iPad, a foldable
 * phone opened out, the desktop window, a pop-out pulled wide. Below it, one screen at a time. */
export const TWO_PANE_MIN_WIDTH = LIST_MIN_WIDTH + ENTRY_MIN_WIDTH;

// The page's own width, not the window's: the extension's popup pins its page to 500px whatever
// the window around it (a test's browser tab is 1280 wide), while its pop-out lets the page
// follow the window. On every other platform the two are the same.
function subscribe(onChange: () => void): () => void {
	if (typeof ResizeObserver === "undefined" || typeof document === "undefined") return () => {};
	const observer = new ResizeObserver(onChange);
	observer.observe(document.body);
	return () => observer.disconnect();
}

const wide = () =>
	typeof document !== "undefined" && document.body.clientWidth >= TWO_PANE_MIN_WIDTH;

/** Whether the page is wide enough for two panes, kept current as it is resized. */
export function useTwoPane(): boolean {
	return useSyncExternalStore(subscribe, wide, () => false);
}
