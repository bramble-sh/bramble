// Whether an input event is the person typing. `isTrusted` alone is not enough: page script's
// document.execCommand("insertText") produces a trusted input event with nobody at the keyboard.
// What it never fires is a trusted `beforeinput` (Chromium and Firefox both skip it for
// execCommand), while every real insertion does: keys, paste, drop, an IME, dictation, an emoji
// picker. So an input counts only when a trusted beforeinput on the same field came just before it,
// and only the first input after it: one insertion fires one of each, and a script-made insert
// that follows a keystroke would otherwise ride on its beforeinput. It must also be the insertion
// that beforeinput announced, the same kind with the same text, and one nobody cancelled: page
// script can cancel the person's beforeinput and execCommand its own text in its place, or insert
// its own from inside that beforeinput, before the person's lands. See docs/autofill.md.

import { composedTarget } from "./detection";

// The input follows its beforeinput in the same task; a second leaves room for a slow page.
const WINDOW_MS = 1000;

/** A field's last trusted beforeinput, and the input event it has vouched for, once one has. */
const lastBeforeInput = new WeakMap<
	EventTarget,
	{ before: InputEvent; at: number; input?: Event }
>();
const watched = new WeakSet<Window>();

/** The listener; exported so tests can hand it the trusted event jsdom cannot make. */
export function noteBeforeInput(e: Event): void {
	if (!e.isTrusted) return;
	const target = composedTarget(e);
	if (target) lastBeforeInput.set(target, { before: e as InputEvent, at: performance.now() });
}

// Fields the person moved into themselves, by clicking the field or its label or with Tab, until
// focus leaves them. Page script can move focus into a field while the person types elsewhere, and
// their keys land there; only in one of these is typing taken as meant for the field.
const placedByPerson = new WeakSet<EventTarget>();
let tabbedAt = Number.NEGATIVE_INFINITY;

/** The focus listener; exported so tests can hand it the trusted events jsdom cannot make. */
export function noteFocusGesture(e: Event): void {
	if (!e.isTrusted) return;
	const target = composedTarget(e);
	switch (e.type) {
		case "keydown":
			if ((e as KeyboardEvent).key === "Tab") tabbedAt = performance.now();
			return;
		case "pointerdown": {
			const field =
				target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
					? target
					: target instanceof Element
						? target.closest("label")?.control
						: null;
			if (field) placedByPerson.add(field);
			return;
		}
		case "focusin":
			if (target && performance.now() - tabbedAt < WINDOW_MS) placedByPerson.add(target);
			return;
		case "focusout":
			if (target) placedByPerson.delete(target);
	}
}

/** Whether the person put the caret in `field` themselves (see placedByPerson). */
export function placedByUser(field: EventTarget): boolean {
	return placedByPerson.has(field);
}

/** Start watching `view` for the beforeinput every real insertion fires, and for how focus moves.
 * Safe to call more than once. */
export function watchUserInput(view: Window = window): void {
	if (watched.has(view)) return;
	watched.add(view);
	view.addEventListener("beforeinput", noteBeforeInput, true);
	for (const type of ["pointerdown", "keydown", "focusin", "focusout"]) {
		view.addEventListener(type, noteFocusGesture, true);
	}
}

/**
 * What the person has typed into a field, from their own insertions only: `before` plus this one,
 * or this one alone in an emptied field, while the field holds exactly that. Its value alone can't
 * be the answer, since page script can change it at any time. When it holds anything else (an edit
 * mid-text, a paste, a value the page put there) the answer is nothing.
 */
export function typedQuery(
	before: string | undefined,
	e: InputEvent,
	value: string,
): string | undefined {
	if (e.inputType === "insertText" && e.data) {
		if (value === `${before ?? ""}${e.data}` || value === e.data) return value;
	} else if (e.inputType === "deleteContentBackward" && before) {
		if (value === before.slice(0, -1)) return value || undefined;
	}
	return undefined;
}

/** True when `e` is the person typing, pasting or dropping into its field. */
export function isUserInput(e: Event): boolean {
	if (!e.isTrusted) return false;
	const target = composedTarget(e);
	const stamp = target ? lastBeforeInput.get(target) : undefined;
	if (!stamp || performance.now() - stamp.at >= WINDOW_MS) return false;
	// Asked again for the same event by another listener: same answer.
	if (stamp.input && stamp.input !== e) return false;
	const input = e as InputEvent;
	if (
		stamp.before.defaultPrevented ||
		input.inputType !== stamp.before.inputType ||
		input.data !== stamp.before.data
	) {
		return false;
	}
	stamp.input = e;
	return true;
}

/** The browser's own autofill or a spellcheck replacement: trusted, the user's choice, never page script. */
export function isBrowserReplacement(e: Event): boolean {
	return e.isTrusted && (e as InputEvent).inputType === "insertReplacementText";
}
