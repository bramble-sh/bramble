// Chromium can vouch that an element is on screen unobscured and unfiltered (IntersectionObserver
// v2), which catches a pointer-events: none decoy painted over it that no hit test sees. Clicks
// wait for it, and for EARLY_CLICK_MS after it, so a decoy lifted just before a click doesn't
// count; keys don't. The picker frame (autofill-ui.ts) keeps its own copy: separate bundles.
import { EARLY_CLICK_MS } from "./legibility";

/** The browser reports visibility at most this often (IntersectionObserver v2's minimum). The
 * picker frame's observer uses the same. */
export const VOUCH_DELAY_MS = 100;

const TRACKS_VISIBILITY =
	typeof IntersectionObserver !== "undefined" &&
	"trackVisibility" in IntersectionObserver.prototype;

export interface VisibilityVouch {
	/** Whether the browser last saw the element fully visible; true where it can't tell. */
	visible(): boolean;
	/** Whether the browser started vouching for it less than EARLY_CLICK_MS ago. */
	justVisible(): boolean;
	stop(): void;
}

export function vouchVisibility(el: Element): VisibilityVouch {
	if (!TRACKS_VISIBILITY) return { visible: () => true, justVisible: () => false, stop: () => {} };
	let vouched = false;
	let since = Number.NEGATIVE_INFINITY;
	const io = new IntersectionObserver(
		(entries) => {
			const last = entries[entries.length - 1] as IntersectionObserverEntry & {
				isVisible?: boolean;
			};
			const visible = last?.isVisible === true;
			if (visible && !vouched) since = performance.now();
			vouched = visible;
		},
		{ threshold: [0], trackVisibility: true, delay: VOUCH_DELAY_MS } as IntersectionObserverInit,
	);
	io.observe(el);
	return {
		visible: () => vouched,
		justVisible: () => vouched && performance.now() - since < EARLY_CLICK_MS,
		stop: () => io.disconnect(),
	};
}
