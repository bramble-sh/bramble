/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Firefox's half: nothing there says whether an element is visible, so the menu counts as covered
// when anything has gone into the top layer after it. jsdom has no top layer; `data-open` stands
// in for being in it.
const OPEN = /:popover-open|:modal/;
for (const proto of [Document.prototype, DocumentFragment.prototype]) {
	const all = proto.querySelectorAll;
	proto.querySelectorAll = function (this: ParentNode, selector: string) {
		return all.call(this, OPEN.test(selector) ? "[data-open]" : selector);
	} as typeof proto.querySelectorAll;
}
const matches = Element.prototype.matches;
let transition: boolean | "unknown" = false;
Element.prototype.matches = function (this: Element, selector: string) {
	if (selector === ":active-view-transition") {
		if (transition === "unknown") throw new DOMException("not a valid selector", "SyntaxError");
		return transition;
	}
	return matches.call(this, OPEN.test(selector) ? "[data-open]" : selector);
} as typeof matches;

const top = vi.hoisted(() => ({ raised: true, can: true }));
vi.mock("./top-layer", async (original) => ({
	matches: (await original<typeof import("./top-layer")>()).matches,
	canRaise: () => top.can,
	isRaised: () => top.raised,
	isOurs: (el: Element) => el.id === "ours",
}));

// jsdom will not mark an event trusted, so the listener is handed a stand-in that is.
let fromBrowser = true;
const stands = new WeakMap<object, EventListener>();
function standIn(type: string, fn: EventListenerOrEventListenerObject | null) {
	if (type !== "beforetoggle" || typeof fn !== "function") return fn;
	const stand: EventListener = (event) =>
		fn(
			new Proxy(event, {
				get(e, property) {
					if (property === "isTrusted") return fromBrowser;
					if (property === "newState") return "open";
					return Reflect.get(e, property, e);
				},
			}),
		);
	if (!stands.has(fn)) stands.set(fn, stand);
	return stands.get(fn)!;
}
for (const target of [window, ShadowRoot.prototype] as EventTarget[]) {
	for (const name of ["addEventListener", "removeEventListener"] as const) {
		const real = target[name];
		target[name] = function (this: EventTarget, type, fn, opts) {
			real.call(this, type, standIn(type, fn) as EventListener, opts);
		};
	}
}

let clock = 0;
vi.spyOn(performance, "now").mockImplementation(() => clock);
const { watchTopLayer } = await import("./top-layer-watch");

/** Put `el` in the top layer, as showPopover() and showModal() do: the event, then the state. */
function enter(el: Element, trusted = true): void {
	fromBrowser = trusted;
	el.dispatchEvent(new Event("beforetoggle"));
	el.setAttribute("data-open", "");
}
const leave = (el: Element) => el.removeAttribute("data-open");

function add(parent: ParentNode & Node = document.body, id = ""): HTMLElement {
	const el = document.createElement("div");
	el.id = id;
	parent.appendChild(el);
	return el;
}

let watch: ReturnType<typeof watchTopLayer>;
let host: HTMLElement;
beforeEach(() => {
	document.body.innerHTML = "";
	clock = 10_000;
	top.raised = top.can = true;
	transition = false;
	host = add();
	host.setAttribute("data-open", "");
});
afterEach(() => watch.stop());
const seen = () => watch.since(true);

describe("watchTopLayer", () => {
	it("sees the menu over what was already in the top layer", () => {
		enter(add());
		watch = watchTopLayer(host);
		expect(seen()).toBe(Number.NEGATIVE_INFINITY);
	});

	it("is covered by what enters after it, and counts from when that left", () => {
		watch = watchTopLayer(host);
		const sheet = add();
		enter(sheet);
		expect(seen()).toBeNull();
		clock += 1_000;
		expect(seen()).toBeNull();
		leave(sheet);
		clock += 50;
		expect(seen()).toBe(11_000);
	});

	it("notices one that came and went between two looks", () => {
		watch = watchTopLayer(host);
		const sheet = add();
		enter(sheet);
		leave(sheet);
		expect(seen()).toBe(10_000);
	});

	it("is covered by one that was under it and entered again", () => {
		const sheet = add();
		enter(sheet);
		watch = watchTopLayer(host);
		leave(sheet);
		enter(sheet);
		expect(seen()).toBeNull();
		// Raised again, the menu is over it.
		watch.again();
		expect(seen()).toBe(Number.NEGATIVE_INFINITY);
	});

	it.each(["open", "closed"] as const)("finds a cover in an %s shadow root", (mode) => {
		const outer = add();
		const root = outer.attachShadow({ mode });
		const inner = add(root).attachShadow({ mode });
		// What Firefox gives an extension's content script.
		const closed = new Map<Element, ShadowRoot>([
			[outer, root],
			[inner.host, inner],
		]);
		Object.defineProperty(Element.prototype, "openOrClosedShadowRoot", {
			configurable: true,
			get(this: Element) {
				return closed.get(this) ?? null;
			},
		});
		try {
			watch = watchTopLayer(host);
			expect(seen()).toBe(Number.NEGATIVE_INFINITY);
			const sheet = add(inner);
			enter(sheet);
			expect(seen()).toBeNull();
			// A root it knows about is listened to, so one that left before the next look counts too.
			leave(sheet);
			watch.again();
			enter(sheet);
			leave(sheet);
			expect(seen()).toBe(clock);
		} finally {
			Reflect.deleteProperty(Element.prototype, "openOrClosedShadowRoot");
		}
	});

	it("doesn't take the page's word for an opening, or count our own", () => {
		const below = add();
		enter(below);
		watch = watchTopLayer(host);
		enter(below, false);
		enter(add(document.body, "ours"));
		expect(seen()).toBe(Number.NEGATIVE_INFINITY);
	});

	it("is covered by a view transition, and out of the top layer", () => {
		watch = watchTopLayer(host);
		transition = true;
		expect(seen()).toBeNull();
		transition = false;
		clock += 10;
		expect(seen()).toBe(10_000);
		top.raised = false;
		expect(seen()).toBeNull();
	});

	it("still answers in a browser that has no view transitions (Firefox before 144)", () => {
		transition = "unknown";
		watch = watchTopLayer(host);
		expect(seen()).toBe(Number.NEGATIVE_INFINITY);
		enter(add());
		expect(seen()).toBeNull();
	});

	it("has nothing to say in a browser without popovers", () => {
		top.can = top.raised = false;
		watch = watchTopLayer(host);
		expect(seen()).toBe(Number.NEGATIVE_INFINITY);
	});

	it("looks at the page a few times a second between picks", () => {
		watch = watchTopLayer(host);
		watch.since(false);
		// Nothing told us of this one: a root made since the last look.
		add().setAttribute("data-open", "");
		clock += 249;
		expect(watch.since(false)).toBe(Number.NEGATIVE_INFINITY);
		clock += 1;
		expect(watch.since(false)).toBeNull();
	});
});
