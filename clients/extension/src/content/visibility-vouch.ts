// Chromium can vouch that an element is on screen unobscured and unfiltered (IntersectionObserver
// v2), which catches a pointer-events: none decoy painted over it that no hit test sees. Clicks
// wait for it; keys don't. The picker frame (autofill-ui.ts) keeps its own copy: separate bundles.
const TRACKS_VISIBILITY =
	typeof IntersectionObserver !== "undefined" &&
	"trackVisibility" in IntersectionObserver.prototype;

export interface VisibilityVouch {
	/** Whether the browser last saw the element fully visible; true where it can't tell. */
	visible(): boolean;
	stop(): void;
}

export function vouchVisibility(el: Element): VisibilityVouch {
	if (!TRACKS_VISIBILITY) return { visible: () => true, stop: () => {} };
	let vouched = false;
	const io = new IntersectionObserver(
		(entries) => {
			const last = entries[entries.length - 1] as IntersectionObserverEntry & {
				isVisible?: boolean;
			};
			vouched = last?.isVisible === true;
		},
		{ threshold: [0], trackVisibility: true, delay: 100 } as IntersectionObserverInit,
	);
	io.observe(el);
	return { visible: () => vouched, stop: () => io.disconnect() };
}
