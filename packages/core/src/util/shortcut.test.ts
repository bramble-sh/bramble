import { describe, expect, it } from "vitest";
import {
	commandLetter,
	DEFAULT_QUICK_ACCESS_SHORTCUT,
	formatShortcut,
	shortcutFromKey,
} from "./shortcut";

const press = (
	code: string,
	mods: Partial<Record<"meta" | "ctrl" | "alt" | "shift", boolean>> = {},
) => ({
	code,
	metaKey: !!mods.meta,
	ctrlKey: !!mods.ctrl,
	altKey: !!mods.alt,
	shiftKey: !!mods.shift,
});

describe("shortcutFromKey", () => {
	it("names the physical key with its modifiers", () => {
		expect(shortcutFromKey(press("KeyK", { meta: true, shift: true }), true)).toBe("Cmd+Shift+K");
		expect(shortcutFromKey(press("Digit1", { ctrl: true, alt: true }), false)).toBe("Ctrl+Alt+1");
		expect(shortcutFromKey(press("Space", { alt: true }), true)).toBe("Alt+Space");
		expect(shortcutFromKey(press("KeyP", { meta: true }), false)).toBe("Super+P");
	});

	it("waits while only modifiers are down", () => {
		expect(shortcutFromKey(press("ShiftLeft", { shift: true }), true)).toBeNull();
		expect(shortcutFromKey(press("MetaLeft", { meta: true }), true)).toBeNull();
	});

	it("refuses keys that would fire while typing", () => {
		expect(shortcutFromKey(press("KeyA"), true)).toBeNull();
		expect(shortcutFromKey(press("KeyA", { shift: true }), true)).toBeNull();
	});
});

describe("formatShortcut", () => {
	it("writes the default the way each platform does", () => {
		expect(formatShortcut(DEFAULT_QUICK_ACCESS_SHORTCUT, true)).toBe("⇧⌘Space");
		expect(formatShortcut(DEFAULT_QUICK_ACCESS_SHORTCUT, false)).toBe("Ctrl+Shift+Space");
	});

	it("orders Mac symbols as macOS does", () => {
		expect(formatShortcut("Cmd+Ctrl+Alt+Shift+K", true)).toBe("⌃⌥⇧⌘K");
	});
});

describe("commandLetter", () => {
	const typed = (key: string, code: string, mods: Parameters<typeof press>[1]) => ({
		...press(code, mods),
		key,
	});

	it("is the letter pressed with Cmd on a Mac and Ctrl elsewhere", () => {
		expect(commandLetter(typed("l", "KeyL", { meta: true }), true)).toBe("l");
		expect(commandLetter(typed("l", "KeyL", { ctrl: true }), false)).toBe("l");
		// Ctrl+L on a Mac and Win+L elsewhere are other shortcuts.
		expect(commandLetter(typed("l", "KeyL", { ctrl: true }), true)).toBeNull();
		expect(commandLetter(typed("l", "KeyL", { meta: true }), false)).toBeNull();
	});

	it("refuses a letter typed on its own", () => {
		expect(commandLetter(typed("s", "KeyS", {}), true)).toBeNull();
		expect(commandLetter(typed("s", "KeyS", {}), false)).toBeNull();
	});

	it("refuses any other modifier held with it", () => {
		// Ctrl+Shift+L fills from the browser.
		expect(commandLetter(typed("L", "KeyL", { ctrl: true, shift: true }), false)).toBeNull();
		// AltGr reads as Ctrl+Alt on Windows: AltGr+S and AltGr+L type these on a Polish keyboard.
		expect(commandLetter(typed("ś", "KeyS", { ctrl: true, alt: true }), false)).toBeNull();
		expect(commandLetter(typed("ł", "KeyL", { ctrl: true, alt: true }), false)).toBeNull();
		expect(commandLetter(typed("l", "KeyL", { ctrl: true, meta: true }), true)).toBeNull();
		expect(commandLetter(typed("l", "KeyL", { ctrl: true, meta: true }), false)).toBeNull();
	});

	it("reads through Caps Lock", () => {
		expect(commandLetter(typed("S", "KeyS", { ctrl: true }), false)).toBe("s");
		// On Dvorak, where the key's place would say otherwise.
		expect(commandLetter(typed("L", "KeyP", { ctrl: true }), false)).toBe("l");
	});

	it("goes by what the key types, where the layout moves the letters", () => {
		// Dvorak: L is on the P key, and the L key types N.
		expect(commandLetter(typed("l", "KeyP", { ctrl: true }), false)).toBe("l");
		expect(commandLetter(typed("n", "KeyL", { ctrl: true }), false)).toBe("n");
		expect(commandLetter(typed("s", "Semicolon", { ctrl: true }), false)).toBe("s");
	});

	it("goes by the key's place, where the layout has no Latin letters", () => {
		// Russian, Hebrew and Greek.
		expect(commandLetter(typed("д", "KeyL", { ctrl: true }), false)).toBe("l");
		expect(commandLetter(typed("ד", "KeyS", { ctrl: true }), false)).toBe("s");
		expect(commandLetter(typed("Σ", "KeyS", { meta: true }), true)).toBe("s");
	});

	it("is null for a key that isn't a letter", () => {
		expect(commandLetter(typed("Control", "ControlLeft", { ctrl: true }), false)).toBeNull();
		expect(commandLetter(typed("1", "Digit1", { ctrl: true }), false)).toBeNull();
	});
});
