import type { SharedColors } from "@core/app/palettes";
import { api } from "./content-api";

// The colours Bramble draws with (Settings > Appearance: Theme and the vault's palette) on the UI it
// draws over pages: the fallback menu and the save card (docs/autofill.md, "The menu's look"). The
// popup leaves them in storage; the iframe menu and the card's username box read the same key
// themselves (autofill-ui.ts, corner-field.ts).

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

let shared: SharedColors | null = null;
/** What is on screen: a menu and a save card can be up together. */
const painted = new Set<HTMLElement>();
let watching = false;

const repaint = () => {
	for (const box of painted) {
		if (box.isConnected) paintColors(box, shared);
		else painted.delete(box);
	}
};

/** Paint `box` now and keep it in step: the stored colours can arrive a moment after the first UI
 *  of a page, and the Theme setting or the OS scheme can change while it is open. */
export function applyColors(box: HTMLElement): void {
	painted.add(box);
	paintColors(box, shared);
	if (watching) return;
	watching = true;
	window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", repaint);
	// Never in the way of the menu: an extension reloaded under the page has no storage left.
	try {
		api.storage.local
			.get(COLORS_KEY)
			.then((stored) => {
				shared = sharedColors(stored[COLORS_KEY]);
				repaint();
			})
			.catch(() => {});
		api.storage.onChanged.addListener((changes, area) => {
			if (area !== "local" || !(COLORS_KEY in changes)) return;
			shared = sharedColors(changes[COLORS_KEY]?.newValue);
			repaint();
		});
	} catch {
		// Bramble's own colours, then.
	}
}
