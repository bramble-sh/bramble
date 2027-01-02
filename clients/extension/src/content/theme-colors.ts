import type { SharedColors } from "@core/app/palettes";
import type { MenuScheme } from "./menu-scheme";
import { askPageSettings, followPageSetting } from "./page-settings";

// The colours Bramble draws with (the vault's palette and tint) on the UI it draws over pages: the
// fallback menu and the save card (docs/autofill.md, "The menu's look"). The menu picks the
// palette's light or dark set from its field; the save card follows Settings > Appearance's Theme.
// The popup leaves them in storage, and the background hands them over (page-settings.ts); the
// iframe menu and the card's username box are extension pages and read the same key themselves
// (autofill-ui.ts, corner-field.ts).

export const COLORS_KEY = "display.colors";

/** The menu's colour properties and the palette token each one is drawn from. */
const COLOR_TOKENS = [
	["--tp-surface", "card"],
	["--tp-foreground", "card-foreground"],
	["--tp-muted", "muted-foreground"],
	["--tp-border", "border"],
	["--tp-primary", "primary"],
	["--tp-on-primary", "primary-foreground"],
	["--tp-danger", "destructive"],
] as const;

/** Paint `box` in the shared colours: dark or light by the Theme setting (System follows the OS),
 *  with the palette's colours for that scheme over Bramble's, in the vault's tint. Twin of
 *  autofill-ui.ts's and corner-field.ts's. */
export function paintColors(box: HTMLElement, colors: SharedColors | null): void {
	const dark =
		colors?.mode === "dark" ||
		(colors?.mode !== "light" &&
			window.matchMedia?.("(prefers-color-scheme: dark)").matches === true);
	box.classList.toggle("tp-dark", dark);
	// The shown vault's tint, a class per colour (theme-tokens.ts). None is Bramble's own.
	for (const name of [...box.classList]) {
		if (name.startsWith("tp-tint-")) box.classList.remove(name);
	}
	const tint = colors?.tint;
	if (typeof tint === "string" && /^[a-z]+$/.test(tint)) box.classList.add(`tp-tint-${tint}`);
	const set: Record<string, unknown> = (dark ? colors?.dark : colors?.light) ?? {};
	for (const [prop, token] of COLOR_TOKENS) {
		const value = set[token];
		// Hex only, as palettes are: nothing else reaches a declaration.
		if (typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) {
			box.style.setProperty(prop, value);
		} else box.style.removeProperty(prop);
	}
}

/** A stored value, or null for Bramble's own colours under the OS scheme. */
function sharedColors(raw: unknown): SharedColors | null {
	const mode = (raw as { mode?: unknown } | null)?.mode;
	return mode === "light" || mode === "dark" || mode === "system" ? (raw as SharedColors) : null;
}

/** The shared colours in the field's scheme, in place of the app's Theme. */
function withScheme(colors: SharedColors | null, scheme?: MenuScheme): SharedColors | null {
	return scheme ? { ...(colors ?? {}), mode: scheme } : colors;
}

let shared: SharedColors | null = null;
/** What is on screen and the scheme it chose: a menu and a save card can be up together, and a
 *  menu keeps its field's scheme when the app's Theme changes underneath it. */
const painted = new Map<HTMLElement, MenuScheme | undefined>();
let watching = false;

const repaint = () => {
	for (const [box, scheme] of painted) {
		if (box.isConnected) paintColors(box, withScheme(shared, scheme));
		else painted.delete(box);
	}
};

/** Paint `box` now and keep it in step: the colours can arrive a moment after the first UI of a
 *  page, and the Theme setting or the OS scheme can change while it is open. */
export function applyColors(box: HTMLElement, scheme?: MenuScheme): void {
	if (!watching) {
		watching = true;
		window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", repaint);
		askPageSettings();
		followPageSetting(COLORS_KEY, (value) => {
			shared = sharedColors(value);
			repaint();
		});
	}
	painted.set(box, scheme);
	paintColors(box, withScheme(shared, scheme));
}
