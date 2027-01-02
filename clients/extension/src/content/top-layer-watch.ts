// What has gone over the menu, for browsers that can't say whether an element is visible (Firefox,
// Safari). The menu is in the top layer, where only what entered after it can paint over it, so it
// counts as covered while anything has. Chromium says so itself (visibility-vouch.ts).

import { canRaise, isOurs, isRaised, matches } from "./top-layer";

/** How often the page is searched while the menu is up. A pick always searches. */
const SEARCH_MS = 250;

/** What is in the top layer. An element gone fullscreen is `:modal` too. */
const IN_TOP_LAYER = ":popover-open, :modal";

/** Everything that can have a shadow root: the common elements that can't are left out, as asking
 *  each of a large page's elements is what costs. */
const MAY_HAVE_ROOT =
	":not(a, abbr, b, br, button, code, em, form, g, i, img, input, label, li, link, meta, ol, option, path, script, select, strong, style, svg, table, tbody, td, th, tr, ul)";

type Root = Document | ShadowRoot;

/** An element's shadow root. Firefox gives extensions the closed ones as well. */
function shadowRootOf(el: Element): ShadowRoot | null {
	const any = el as Element & { openOrClosedShadowRoot?: ShadowRoot | null };
	return any.openOrClosedShadowRoot ?? el.shadowRoot;
}

function inTopLayer(el: Element): boolean {
	return el.isConnected && el.matches(IN_TOP_LAYER);
}

export interface TopLayerWatch {
	/** When the menu was last covered (-Infinity: not since it went on top), or null while it is.
	 *  `fresh` searches the page now rather than a few times a second. */
	since(fresh: boolean): number | null;
	/** The menu has just gone on top again. */
	again(): void;
	stop(): void;
}

/** Watch what enters the top layer over `host`, which has just entered it. */
export function watchTopLayer(host: HTMLElement): TopLayerWatch {
	if (!canRaise(host)) return { since: () => -Infinity, again: () => {}, stop: () => {} };

	const roots = new Set<Root>();
	let under = new Set<Element>();
	const over = new Set<Element>();
	let coveredAt = Number.NEGATIVE_INFINITY;
	let searchedAt = Number.NEGATIVE_INFINITY;

	// Fired as something enters, so one that left before the next search counts, as does one that
	// was under the menu and entered again. It doesn't leave a shadow root, so each has a listener.
	const onToggle = (e: Event): void => {
		const el = e.target as Element;
		if (!e.isTrusted || (e as ToggleEvent).newState !== "open" || el === host || isOurs(el)) return;
		under.delete(el);
		over.add(el);
		coveredAt = performance.now();
	};

	const search = (): Element[] => {
		const found: Element[] = [];
		const queue: Root[] = [document];
		for (let root = queue.pop(); root; root = queue.pop()) {
			if (!roots.has(root)) {
				roots.add(root);
				(root === document ? window : root).addEventListener("beforetoggle", onToggle, true);
			}
			found.push(...root.querySelectorAll(IN_TOP_LAYER));
			for (const el of root.querySelectorAll(MAY_HAVE_ROOT)) {
				const inner = shadowRootOf(el);
				if (inner) queue.push(inner);
			}
		}
		return found.filter((el) => el !== host && !isOurs(el));
	};

	const covered = (fresh: boolean): boolean => {
		const now = performance.now();
		if (fresh || now - searchedAt >= SEARCH_MS) {
			searchedAt = now;
			for (const el of search()) if (!under.has(el)) over.add(el);
		}
		for (const el of over) if (!inTopLayer(el)) over.delete(el);
		// The browser draws a view transition's pictures of the page over the top layer. Firefox has
		// had them since 144.
		const transition = matches(document.documentElement, ":active-view-transition");
		return over.size > 0 || transition || !isRaised(host);
	};

	const again = (): void => {
		over.clear();
		under = new Set(search());
		searchedAt = performance.now();
		coveredAt = Number.NEGATIVE_INFINITY;
	};
	again();

	return {
		since(fresh) {
			if (!covered(fresh)) return coveredAt;
			coveredAt = performance.now();
			return null;
		},
		again,
		stop() {
			for (const root of roots) {
				(root === document ? window : root).removeEventListener("beforetoggle", onToggle, true);
			}
			roots.clear();
		},
	};
}
