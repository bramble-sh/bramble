// The open menu has to be what the user sees when they pick from it, by mouse or by key. Its host is
// in the browser's top layer, over anything the page draws with z-index or a filter. This puts it
// back on top when something enters that layer after it, and says whether a pick may count.
// See docs/autofill.md.

import { EARLY_CLICK_MS } from "./legibility";
import { canRaise, raiseAgain } from "./top-layer";
import { type TopLayerWatch, watchTopLayer } from "./top-layer-watch";
import { TRACKS_VISIBILITY, vouchVisibility } from "./visibility-vouch";

/** How long the menu goes unseen before it is raised again, which gives a first report (about
 *  100 ms) time to arrive. */
const RAISE_AFTER_MS = 300;
/** Raises in a row that didn't help before the page is left to it. */
const MAX_RAISES = 3;
/** A frame shorter than this has no rows in it yet. */
const DRAWN_HEIGHT = 20;

export interface OnTop {
	/** The rows are on screen. Only the first call counts. */
	drawn(): void;
	/** Call every frame while the menu is up. True when it was raised again. */
	keep(): boolean;
	/** Whether the menu can be seen now, for a pick. */
	visible(): boolean;
	/** The same as of the last look, for every frame. */
	seen(): boolean;
	/** Whether it has been visible for less than EARLY_CLICK_MS. */
	justVisible(): boolean;
	/** Whether Enter may act on the menu, answered once the browser has reported on a new one. */
	forKey(answer: (ok: boolean) => void): void;
	stop(): void;
}

/** What Chromium reports about `host`, in the terms top-layer-watch.ts gives for the others. */
function browserReports(host: HTMLElement): TopLayerWatch {
	let vouch = vouchVisibility(host);
	return {
		since: () => vouch.since(),
		again() {
			vouch.stop();
			vouch = vouchVisibility(host);
		},
		stop: () => vouch.stop(),
	};
}

/** Look after `host`, a menu that has just been put in the top layer. */
export function keepOnTop(host: HTMLElement): OnTop {
	const sight = TRACKS_VISIBILITY ? browserReports(host) : watchTopLayer(host);
	let drawnAt = performance.now();
	let drawn = false;
	let raisedAt = drawnAt;
	let raises = 0;
	let stopped = false;

	/** Since when the menu has been visible: a new one's first report is late, not a cover lifted. */
	const since = (fresh: boolean): number | null => {
		const at = sight.since(fresh);
		if (at === null || !TRACKS_VISIBILITY) return at;
		return at - drawnAt < EARLY_CLICK_MS ? Number.NEGATIVE_INFINITY : at;
	};

	return {
		drawn() {
			if (drawn) return;
			drawn = true;
			drawnAt = raisedAt = performance.now();
		},
		keep() {
			const now = performance.now();
			const at = sight.since(false);
			if (at !== null) {
				if (now - at >= EARLY_CLICK_MS) raises = 0;
				return false;
			}
			if (!canRaise(host) || raises >= MAX_RAISES || now - raisedAt < RAISE_AFTER_MS) return false;
			if (host.getBoundingClientRect().height < DRAWN_HEIGHT) return false;
			raises++;
			raisedAt = now;
			raiseAgain(host);
			sight.again();
			return true;
		},
		visible: () => sight.since(true) !== null,
		seen: () => sight.since(false) !== null,
		justVisible() {
			const at = sight.since(true);
			return at !== null && performance.now() - at < EARLY_CLICK_MS;
		},
		forKey(answer) {
			const ask = (): void => {
				if (stopped) return;
				// A page's own filter takes the menu's visibility away where there is no top layer to put
				// it in, and the keyboard is the way to fill there.
				if (!canRaise(host)) {
					answer(true);
					return;
				}
				const at = since(true);
				const now = performance.now();
				if (at === null && TRACKS_VISIBILITY && now - drawnAt < EARLY_CLICK_MS) {
					requestAnimationFrame(ask);
					return;
				}
				answer(at !== null && now - at >= EARLY_CLICK_MS);
			};
			ask();
		},
		stop() {
			stopped = true;
			sight.stop();
		},
	};
}
