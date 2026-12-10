// A vault's color palette (Settings > Appearance > Theme): it replaces the theme tokens it names for
// light, dark or both. The format is plain JSON so palettes can be shared; see docs/themes.md.

import catppuccinFrappe from "@vault/theme/palettes/catppuccin-frappe.json";
import catppuccinMacchiato from "@vault/theme/palettes/catppuccin-macchiato.json";
import catppuccinMocha from "@vault/theme/palettes/catppuccin-mocha.json";
import legacy from "@vault/theme/palettes/legacy.json";
import type { VaultColor } from "../vault/vault-colors";
import { z } from "../zod";

/** The tokens a palette may set: the theme.css colors the UI actually draws with. */
export const PALETTE_TOKENS = [
	"background",
	"foreground",
	"card",
	"card-foreground",
	"primary",
	"primary-foreground",
	"muted",
	"muted-foreground",
	"accent",
	"accent-foreground",
	"destructive",
	"destructive-foreground",
	"border",
	"input-border",
	"ring",
	"warning",
	"success",
] as const;

export type PaletteToken = (typeof PALETTE_TOKENS)[number];

// Hex only: no url(), var() or anything else a stylesheet could do with the value.
const color = z.string().regex(/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i);
const colors = z.strictObject(
	Object.fromEntries(PALETTE_TOKENS.map((t) => [t, color.optional()])) as Record<
		PaletteToken,
		z.ZodOptional<typeof color>
	>,
);

export const paletteSchema = z.strictObject({
	/** Palettes that share a family are listed under it, by their own name. */
	family: z.string().trim().min(1).max(40).optional(),
	name: z.string().trim().min(1).max(40),
	light: colors.optional(),
	dark: colors.optional(),
});

export type Palette = z.infer<typeof paletteSchema>;
export type PaletteColors = NonNullable<Palette["light"]>;

/** The colours the app draws with, handed to what it draws outside its own window (the extension's
 *  autofill menu): the Theme setting, the palette's colours for each scheme, and the shown vault's
 *  tint. A scheme the palette leaves to Bramble has none, as a vault with no colour has no tint. */
export interface SharedColors {
	mode: "light" | "dark" | "system";
	light?: PaletteColors;
	dark?: PaletteColors;
	tint?: VaultColor;
}

export const PALETTES = {
	bramble: { name: "Bramble" },
	/** Bramble before its December 2026 look: styles/legacy.css adds the type, sizes and corners. */
	legacy,
	"catppuccin-frappe": catppuccinFrappe,
	"catppuccin-macchiato": catppuccinMacchiato,
	"catppuccin-mocha": catppuccinMocha,
} satisfies Record<string, Palette>;

export type PaletteId = keyof typeof PALETTES;

/** The palettes in menu order, a family's together under its name. */
export function paletteGroups(): { family?: string; ids: PaletteId[] }[] {
	const groups: { family?: string; ids: PaletteId[] }[] = [];
	for (const id of Object.keys(PALETTES) as PaletteId[]) {
		const { family }: Palette = PALETTES[id];
		const last = groups.at(-1);
		if (family && last?.family === family) last.ids.push(id);
		else groups.push({ family, ids: [id] });
	}
	return groups;
}

/** A stored or synced palette id. One this build doesn't have (a newer build's) reads as Bramble. */
export function parsePaletteId(raw: unknown): PaletteId {
	return typeof raw === "string" && Object.hasOwn(PALETTES, raw) ? (raw as PaletteId) : "bramble";
}

const LAST_KEY = "vault-palette-last";

/** The palette the app last drew with: a launch paints with it before the vault list has loaded. */
export function lastPalette(): PaletteId {
	return parsePaletteId(localStorage.getItem(LAST_KEY));
}

export function rememberPalette(id: PaletteId): void {
	if (id === "bramble") localStorage.removeItem(LAST_KEY);
	else localStorage.setItem(LAST_KEY, id);
}

/** The palette the page is drawn with, as applyPalette left it. */
export function drawnPalette(): PaletteId {
	return parsePaletteId(document.documentElement.dataset.palette);
}

/** Sets the palette's colors for the scheme on <html>, and clears any token it leaves to Bramble. */
export function applyPalette(id: PaletteId, dark: boolean): void {
	const palette: Palette = PALETTES[id];
	const set = dark ? palette.dark : palette.light;
	const { dataset, style } = document.documentElement;
	if (id === "bramble") delete dataset.palette;
	else dataset.palette = id;
	for (const token of PALETTE_TOKENS) {
		const value = set?.[token];
		if (value) style.setProperty(`--${token}`, value);
		else style.removeProperty(`--${token}`);
	}
	// A palette's accent is its tint: the links, switches and focus ring are drawn in it, rather than
	// in the vault colour's pastel beside the palette's own colours. Its menus sit on its card.
	const accent = set?.accent;
	const onAccent = set?.["accent-foreground"];
	for (const [token, value] of [
		["tint", accent],
		["tint-ink", accent],
		["on-tint", onAccent],
		["popover", set?.card],
		["popover-foreground", set?.["card-foreground"]],
	] as const) {
		if (value) style.setProperty(`--${token}`, value);
		else style.removeProperty(`--${token}`);
	}
}
