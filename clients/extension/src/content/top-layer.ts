// A page can show a form in the browser's top layer: a <dialog> opened with showModal(), a popover,
// an element gone fullscreen. The top layer paints over every z-index, and a modal dialog makes the
// rest of the page inert, so UI hung off <body> is drawn behind the form and takes no clicks. Our
// hosts go inside that element instead. The menus go into the top layer themselves on every page,
// so nothing a page draws can hide them. See docs/autofill.md.

import { deepActiveElement, parentAcrossShadow } from "./detection";

/** `el.matches`, false where the engine doesn't know the pseudo-class, which would throw. */
export function matches(el: Element, selector: string): boolean {
	try {
		return el.matches(selector);
	} catch {
		return false;
	}
}

/** Where UI for an element goes: the end of `parent`, in its slot `slot` where it has slots. */
interface Layer {
	parent: Element;
	slot: string;
	/** `parent` is in the top layer, so only the top layer can paint over it. */
	top: boolean;
}

/** The nearest top-layer element around `el` that matches `selector`, else <body>. */
function layerOf(el: Element | null, selector: string): Layer {
	// A field slotted into a component's own dialog: beside it, in its slot, is inside the dialog
	// too, and stays in the field's tree, where the hit tests look.
	let slotted: Layer | null = null;
	for (let node = el; node && node !== document.body; ) {
		if (node !== document.documentElement && matches(node, selector)) {
			return slotted ?? { parent: node, slot: "", top: true };
		}
		const slot: HTMLSlotElement | null = node.assignedSlot;
		if (slot && node.parentElement) {
			slotted ??= { parent: node.parentElement, slot: node.slot, top: true };
		}
		node = slot ?? parentAcrossShadow(node);
	}
	return { parent: document.body ?? document.documentElement, slot: "", top: false };
}

const raised = new WeakSet<HTMLElement>();

/** Whether `host` is in the top layer itself, where positions count from the viewport or the
 *  document, whatever the page positions. */
export function isRaised(host: HTMLElement): boolean {
	return raised.has(host) && matches(host, ":popover-open");
}

/** Whether `el` is a host of ours in the top layer. */
export function isOurs(el: Element): boolean {
	return raised.has(el as HTMLElement);
}

/** Whether this browser has a top layer to put `host` in. */
export function canRaise(host: HTMLElement): boolean {
	return typeof host.showPopover === "function";
}

// What the browser gives every popover (centred, bordered, on an opaque background), and what a
// page's own `[popover]` rules can add to that.
const PLAIN = {
	margin: "0",
	padding: "0",
	border: "0",
	outline: "none",
	"border-radius": "0",
	background: "transparent",
	"box-shadow": "none",
	"min-width": "0",
	"max-width": "none",
	height: "auto",
	"min-height": "0",
	"max-height": "none",
	overflow: "visible",
	opacity: "1",
	filter: "none",
	"backdrop-filter": "none",
	"clip-path": "none",
	translate: "none",
	rotate: "none",
	scale: "none",
	transition: "none",
	animation: "none",
} as const;

/** A popover's backdrop, which a page can colour for all of them. Only a stylesheet reaches it. */
export const NO_BACKDROP = ":host::backdrop { display: none !important; }";

function raise(host: HTMLElement, position: string): void {
	if (!canRaise(host)) return;
	host.setAttribute("popover", "manual");
	const { style } = host;
	for (const side of ["top", "right", "bottom", "left"]) {
		if (!style.getPropertyValue(side)) style.setProperty(side, "auto");
	}
	for (const [name, value] of Object.entries(PLAIN)) style.setProperty(name, value);
	style.position = position;
	try {
		if (isRaised(host)) host.hidePopover();
		host.showPopover();
	} catch {
		// The page took the host out as it went in. The next placement tries again.
	}
	// The page can also refuse it, by cancelling the event.
	if (matches(host, ":popover-open")) raised.add(host);
	else lower(host, position);
}

/** Put a raised `host` over whatever has entered the top layer since. */
export function raiseAgain(host: HTMLElement): void {
	raise(host, host.style.position);
}

/** Take `host` out of the top layer, back to `position` in its parent. */
export function lower(host: HTMLElement, position: string): void {
	host.removeAttribute("popover");
	host.style.position = position;
	raised.delete(host);
}

function putIn(host: HTMLElement, layer: Layer, over: string | null, always = false): boolean {
	const moved = host.parentNode !== layer.parent || !host.isConnected;
	if (moved) {
		if (raised.has(host) && over) lower(host, over);
		host.slot = layer.slot;
		layer.parent.appendChild(host);
	}
	// The top layer stacks in the order things entered it, so a host that was hidden while its dialog
	// closed and opened again enters it afresh.
	if (over && (layer.top || always) && (!isRaised(host) || host.style.display === "none")) {
		raise(host, layer.top ? "fixed" : over);
	}
	return moved;
}

/**
 * Put `host` where it can be seen and clicked beside `el`. Returns true when that moved it, which
 * reloads any frame inside. A menu gives its `position` as `over`: it goes into the top layer too,
 * where the page can't draw over it and a dialog that scrolls or is transformed can't clip it.
 */
export function placeHost(host: HTMLElement, el: Element | null, over: string | null): boolean {
	return putIn(host, layerOf(el, ":is(:modal, :popover-open)"), over, true);
}

/** Put a page-level `host` over the modal dialog the user is in, if one is open. */
export function placeOverPage(host: HTMLElement, over: string): boolean {
	const around = layerOf(deepActiveElement(), ":modal");
	if (around.top) return putIn(host, around, over);
	const open = [...document.querySelectorAll("dialog")].filter((d) => matches(d, ":modal"));
	return putIn(host, layerOf(open.at(-1) ?? null, ":modal"), over);
}
