import type { CSSProperties } from "react";

// A list icon's colour: one of 64 (16 hues, every 22.5° from 8°, in four tones), picked by a hash
// of the item's name, so an item keeps its colour on every screen and every visit. The colours are
// decoration: the icon is hidden from screen readers and nothing depends on telling them apart.
// styles/theme.css (`.entry-icon`) turns the three values into the tile and its letters for the
// mode; the letters clear 4.5:1 on every tile in both. The extension's autofill menu picks the same
// way (clients/extension/src/content/html/entry-icon.ts), so an item looks the same on a page.

const TONES: readonly (readonly [number, number])[] = [
	[85, 0.075],
	[79, 0.105],
	[89, 0.05],
	[74, 0.085],
];

/** FNV-1a over the name's code points, folded so nearby names spread across the 64. */
function hash(name: string): number {
	let x = 2166136261;
	for (const ch of name) {
		x ^= ch.codePointAt(0) ?? 0;
		x = Math.imul(x, 16777619);
	}
	return (x ^ (x >>> 13)) >>> 0;
}

/** Which of the 64 an item called `name` gets. */
export function entryIconIndex(name: string): number {
	return hash(name.trim().toLowerCase()) % 64;
}

/** The custom properties `.entry-icon` reads, for an item called `name`. */
export function entryIconStyle(name: string): CSSProperties {
	const i = entryIconIndex(name);
	const [l, c] = TONES[Math.floor(i / 16)] as readonly [number, number];
	const h = Math.round((i % 16) * 22.5 + 8);
	return { "--ic-l": `${l}%`, "--ic-c": c, "--ic-h": h } as CSSProperties;
}
