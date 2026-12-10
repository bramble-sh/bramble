/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it } from "vitest";
import {
	applyPalette,
	drawnPalette,
	PALETTE_TOKENS,
	PALETTES,
	type Palette,
	type PaletteToken,
	paletteGroups,
	paletteSchema,
	parsePaletteId,
} from "./palettes";

afterEach(() => {
	document.documentElement.removeAttribute("style");
	document.documentElement.removeAttribute("data-palette");
});

// WCAG 2.x relative luminance and contrast ratio, for #rgb / #rrggbb.
function luminance(hex: string): number {
	const h = hex.length === 4 ? hex.replace(/[0-9a-f]/gi, (c) => c + c) : hex;
	const [r, g, b] = [1, 3, 5].map((i) => {
		const c = Number.parseInt(h.slice(i, i + 2), 16) / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	}) as [number, number, number];
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
	return (hi + 0.05) / (lo + 0.05);
}

// [foreground, background, minimum]: 4.5 for text (WCAG 1.4.3), 3 for field edges and focus (1.4.11).
const PAIRS: [PaletteToken, PaletteToken, number][] = [
	["foreground", "background", 4.5],
	["foreground", "card", 4.5],
	["foreground", "muted", 4.5],
	["card-foreground", "card", 4.5],
	["muted-foreground", "background", 4.5],
	["muted-foreground", "card", 4.5],
	["muted-foreground", "muted", 4.5],
	["primary", "background", 4.5],
	["primary", "card", 4.5],
	["primary-foreground", "primary", 4.5],
	["accent-foreground", "accent", 4.5],
	["destructive", "background", 4.5],
	["destructive", "card", 4.5],
	["destructive-foreground", "destructive", 4.5],
	["warning", "background", 4.5],
	["warning", "card", 4.5],
	["success", "background", 4.5],
	["success", "card", 4.5],
	["input-border", "background", 3],
	["input-border", "card", 3],
	["ring", "background", 3],
	["ring", "card", 3],
];

const builtIn: [string, Palette][] = Object.entries(PALETTES).filter(([id]) => id !== "bramble");

describe.each(builtIn)("the %s palette", (_id, palette) => {
	it("is a valid palette file", () => {
		expect(paletteSchema.safeParse(palette).success).toBe(true);
	});

	for (const scheme of ["light", "dark"] as const) {
		it(`sets every token in ${scheme}, readable at WCAG AA`, () => {
			const set = palette[scheme] as Record<PaletteToken, string>;
			expect(Object.keys(set).sort()).toEqual([...PALETTE_TOKENS].sort());
			const failing = PAIRS.filter(([fg, bg, min]) => contrast(set[fg], set[bg]) < min).map(
				([fg, bg, min]) => `${fg} on ${bg}: ${contrast(set[fg], set[bg]).toFixed(2)} < ${min}`,
			);
			expect(failing).toEqual([]);
		});
	}
});

describe("the palette format", () => {
	it("takes hex colors only, for tokens it knows", () => {
		const parse = (light: Record<string, string>) =>
			paletteSchema.safeParse({ name: "Test", light }).success;
		expect(parse({ background: "#fff", foreground: "#1e1e2e" })).toBe(true);
		expect(parse({ background: "url(https://example.com/x.png)" })).toBe(false);
		expect(parse({ background: "var(--card)" })).toBe(false);
		expect(parse({ background: "#fff; color: red" })).toBe(false);
		expect(parse({ "text-scale": "#fff" })).toBe(false);
	});
});

describe("a vault's palette", () => {
	it("reads anything but a palette this build has as Bramble's", () => {
		expect(parsePaletteId("catppuccin-mocha")).toBe("catppuccin-mocha");
		for (const raw of [undefined, null, 3, "", "toString", "rose-pine"]) {
			expect(parsePaletteId(raw)).toBe("bramble");
		}
	});

	it("lists Legacy after Bramble, then Catppuccin's flavors under one heading", () => {
		expect(paletteGroups()).toEqual([
			{ ids: ["bramble"] },
			{ ids: ["legacy"] },
			{
				family: "Catppuccin",
				ids: ["catppuccin-frappe", "catppuccin-macchiato", "catppuccin-mocha"],
			},
		]);
	});

	it("sets the scheme's colors on <html> and clears them for Bramble", () => {
		const style = document.documentElement.style;
		const mocha = PALETTES["catppuccin-mocha"];
		applyPalette("catppuccin-mocha", true);
		expect(style.getPropertyValue("--background")).toBe(mocha.dark.background);
		applyPalette("catppuccin-mocha", false);
		expect(style.getPropertyValue("--background")).toBe(mocha.light.background);
		applyPalette("bramble", false);
		expect(style.getPropertyValue("--background")).toBe("");
	});

	it("draws the menus on the palette's own card", () => {
		const style = document.documentElement.style;
		applyPalette("catppuccin-mocha", true);
		expect(style.getPropertyValue("--popover")).toBe(PALETTES["catppuccin-mocha"].dark.card);
		applyPalette("bramble", true);
		expect(style.getPropertyValue("--popover")).toBe("");
	});

	// styles/legacy.css keys the rest of Legacy (type, sizes, corners) on this attribute.
	it("marks <html> with the palette, and leaves no mark for Bramble", () => {
		expect(drawnPalette()).toBe("bramble");
		applyPalette("legacy", false);
		expect(document.documentElement.dataset.palette).toBe("legacy");
		expect(drawnPalette()).toBe("legacy");
		applyPalette("bramble", false);
		expect(document.documentElement.dataset.palette).toBeUndefined();
	});

	it("draws Legacy without a tint: its links and switches are the text colour", () => {
		const style = document.documentElement.style;
		for (const [scheme, dark] of [
			["light", false],
			["dark", true],
		] as const) {
			applyPalette("legacy", dark);
			expect(style.getPropertyValue("--tint-ink")).toBe(PALETTES.legacy[scheme].foreground);
		}
	});
});
