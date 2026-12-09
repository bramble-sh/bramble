import { useSyncExternalStore } from "react";

/** From this width the vault shows its list and the open entry side by side: an iPad, a foldable
 * phone opened out, the desktop window, a pop-out pulled wide. It is a 300px list beside a 360px
 * entry, the narrowest a phone shows one. Below it, one screen at a time. */
export const TWO_PANE_MIN_WIDTH = 660;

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
