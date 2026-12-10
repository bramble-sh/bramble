// Whether an input event is the person typing. `isTrusted` alone is not enough: page script's
// document.execCommand("insertText") produces a trusted input event with nobody at the keyboard.
// What it never fires is a trusted `beforeinput` (Chromium and Firefox both skip it for
// execCommand), while every real insertion does: keys, paste, drop, an IME, dictation, an emoji
// picker. So an input counts only when a trusted beforeinput on the same field came just before it,
// and only the first input after it: one insertion fires one of each, and a script-made insert
// that follows a keystroke would otherwise ride on its beforeinput. See docs/autofill.md.

import { composedTarget } from "./detection";

// The input follows its beforeinput in the same task; a second leaves room for a slow page.
const WINDOW_MS = 1000;

/** A field's last trusted beforeinput, and the input event it has vouched for, once one has. */
const lastBeforeInput = new WeakMap<EventTarget, { at: number; input?: Event }>();
const watched = new WeakSet<Window>();

/** The listener; exported so tests can hand it the trusted event jsdom cannot make. */
export function noteBeforeInput(e: Event): void {
	if (!e.isTrusted) return;
	const target = composedTarget(e);
	if (target) lastBeforeInput.set(target, { at: performance.now() });
}

/** Start watching `view` for the beforeinput every real insertion fires. Safe to call more than once. */
export function watchUserInput(view: Window = window): void {
	if (watched.has(view)) return;
	watched.add(view);
	view.addEventListener("beforeinput", noteBeforeInput, true);
}

/** True when `e` is the person typing, pasting or dropping into its field. */
export function isUserInput(e: Event): boolean {
	if (!e.isTrusted) return false;
	const target = composedTarget(e);
	const stamp = target ? lastBeforeInput.get(target) : undefined;
	if (!stamp || performance.now() - stamp.at >= WINDOW_MS) return false;
	// Asked again for the same event by another listener: same answer.
	if (stamp.input && stamp.input !== e) return false;
	stamp.input = e;
	return true;
}

/** The browser's own autofill or a spellcheck replacement: trusted, the user's choice, never page script. */
export function isBrowserReplacement(e: Event): boolean {
	return e.isTrusted && (e as InputEvent).inputType === "insertReplacementText";
}
