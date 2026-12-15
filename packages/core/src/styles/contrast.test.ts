import { describe, expect, it } from "vitest";
import { PALETTES, type PaletteColors } from "../app/palettes";
import { VAULT_COLORS } from "../vault/vault-colors";

// Bramble's own colours (@vault/theme's theme.css, which the website shares) against the WCAG AA floors: 4.5:1 for text, 3:1 for field
// edges, switches and the focus ring (1.4.3, 1.4.11). The tokens are OKLCH, some with alpha, so
// this converts them the way a browser does: OKLCH to sRGB, bringing an out-of-gamut colour in by
// lowering its chroma, then compositing a translucent one over what it sits on.

const theme =
	Object.values(
		import.meta.glob<string>("../../../theme/theme.css", {
			query: "?raw",
			import: "default",
			eager: true,
		}),
	)[0] ?? "";

type RGB = [number, number, number];

/** Linear sRGB of an OKLCH colour, chroma lowered until it fits the gamut (CSS Color 4). */
function oklch(l: number, c: number, h: number): RGB {
	const toRgb = (chroma: number): RGB => {
		const a = chroma * Math.cos((h * Math.PI) / 180);
		const b = chroma * Math.sin((h * Math.PI) / 180);
		const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
		const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
		const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
		return [
			4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
			-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
			-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
		];
	};
	const fits = (rgb: RGB) => rgb.every((v) => v >= -1e-4 && v <= 1 + 1e-4);
	let lo = 0;
	let hi = c;
	if (fits(toRgb(c))) return clamp(toRgb(c));
	for (let i = 0; i < 30; i++) {
		const mid = (lo + hi) / 2;
		if (fits(toRgb(mid))) lo = mid;
		else hi = mid;
	}
	return clamp(toRgb(lo));
}
const clamp = (rgb: RGB): RGB => rgb.map((v) => Math.min(1, Math.max(0, v))) as RGB;

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
function hex(value: string): RGB {
	const h = value.length === 4 ? value.replace(/[0-9a-f]/gi, (c) => c + c) : value;
	return [1, 3, 5].map((i) => toLinear(Number.parseInt(h.slice(i, i + 2), 16) / 255)) as RGB;
}
/** A translucent colour over an opaque one, mixed in gamma space as browsers do. */
function over(fg: RGB, alpha: number, bg: RGB): RGB {
	return fg.map((v, i) =>
		toLinear(toGamma(v) * alpha + toGamma(bg[i] as number) * (1 - alpha)),
	) as RGB;
}
const luminance = ([r, g, b]: RGB) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
function contrast(a: RGB, b: RGB): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
	return (hi + 0.05) / (lo + 0.05);
}

/** A declaration's value in the first rule whose selector matches, e.g. `.dark` or `:root`. */
function block(selector: RegExp): Record<string, string> {
	const match = theme.match(new RegExp(`${selector.source}\\s*\\{([^}]*)\\}`, selector.flags));
	if (!match?.[1]) throw new Error(`no rule for ${selector}`);
	return Object.fromEntries(
		[...match[1].matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], (m[2] ?? "").trim()]),
	);
}
/** A token: hex, or a literal `oklch(L% C H)` with optional `/ alpha`, over `bg` if translucent. */
function color(value: string | undefined, bg?: RGB): RGB {
	if (!value) throw new Error("missing token");
	if (value.startsWith("#")) return hex(value);
	const m = value.match(/oklch\(([\d.]+)%\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/);
	if (!m) throw new Error(`can't read ${value}`);
	const rgb = oklch(Number(m[1]) / 100, Number(m[2]), Number(m[3]));
	const alpha = m[4] === undefined ? 1 : Number(m[4]);
	if (alpha === 1) return rgb;
	if (!bg) throw new Error(`${value} is translucent: give what it sits on`);
	return over(rgb, alpha, bg);
}

// The grey tokens: the light set is the `:root` rule that also sets the app's text size, the dark
// one the `.dark` rule after it that sets the page colour.
const light = block(/^:root(?=\s*\{[^}]*--font-size)/m);
const dark = block(/^\.dark(?=\s*\{[^}]*--background)/m);

// The pastels; black and white is the text colour, checked on its own below.
const TINTS = VAULT_COLORS.filter((c) => c !== "mono");
const tintOf = (key: string) => {
	const set =
		key === "none"
			? block(/:root,\s*\.tint-none/)
			: block(new RegExp(`:is\\(:root\\[data-tint="${key}"\\], \\.tint-${key}\\)`));
	return {
		h: Number(set["tint-h"]),
		c: Number(set["tint-c"]),
		l: Number.parseFloat(set["tint-l"] ?? "") / 100,
	};
};

describe("Bramble's greys", () => {
	for (const [scheme, set] of [
		["light", light],
		["dark", dark],
	] as const) {
		it(`read at WCAG AA in ${scheme} mode`, () => {
			const bg = color(set.background);
			const card = color(set.card);
			const fill = color(set.muted, bg);
			const pairs: [string, RGB, RGB, number][] = [
				["foreground on background", color(set.foreground), bg, 4.5],
				["foreground on card", color(set.foreground), card, 4.5],
				["muted-foreground on background", color(set["muted-foreground"]), bg, 4.5],
				["muted-foreground on card", color(set["muted-foreground"]), card, 4.5],
				["muted-foreground on a field", color(set["muted-foreground"]), fill, 4.5],
				// A field's label rests in it, and a dialog's fields sit on a card, which is lighter.
				[
					"muted-foreground on a field on a card",
					color(set["muted-foreground"]),
					color(set["input-background"], card),
					4.5,
				],
				[
					"primary-foreground on primary",
					color(set["primary-foreground"]),
					color(set.primary),
					4.5,
				],
				["destructive on background", color(set.destructive), bg, 4.5],
				[
					"destructive-foreground on destructive",
					color(set["destructive-foreground"]),
					color(set.destructive),
					4.5,
				],
				["warning on background", color(set.warning), bg, 4.5],
				["input-border on background", color(set["input-border"]), bg, 3],
				["input-border on card", color(set["input-border"]), card, 3],
			];
			const failing = pairs
				.map(([name, fg, under, min]) => [name, contrast(fg, under), min] as const)
				.filter(([, ratio, min]) => ratio < min)
				.map(([name, ratio, min]) => `${name}: ${ratio.toFixed(2)} < ${min}`);
			expect(failing).toEqual([]);
		});
	}
});

// A palette can't set the field's fill, so its muted text sits on Bramble's translucent one over the
// palette's card (Legacy fills a field with its muted colour). palettes.test.ts has the other pairs.
describe.each(
	Object.entries(PALETTES).filter(([id]) => id !== "bramble") as [
		string,
		Record<string, unknown>,
	][],
)("the %s palette's field labels", (id, palette) => {
	for (const [scheme, theme] of [
		["light", light],
		["dark", dark],
	] as const) {
		it(`read at WCAG AA in ${scheme} mode`, () => {
			const set = palette[scheme] as PaletteColors;
			const card = color(set.card);
			const field = id === "legacy" ? color(set.muted) : color(theme["input-background"], card);
			expect(contrast(color(set["muted-foreground"]), field)).toBeGreaterThanOrEqual(4.5);
		});
	}
});

describe("the tints", () => {
	const white = hex("#ffffff");
	const darkBg = color(dark.background);
	const darkCard = color(dark.card);
	const lightField = color(light["input-background"], color(light.background));
	const darkField = color(dark["input-background"], darkCard);
	it.each(["none", ...TINTS])("%s clears every floor it is drawn at", (key) => {
		const { h, c, l } = tintOf(key);
		const pastel = oklch(l, c, h);
		const deep = oklch(0.43, c * 1.45, h);
		const onTint = oklch(0.25, c * 0.9, h);
		const pairs: [string, RGB, RGB, number][] = [
			// Light mode draws with the deep shade: links, the focus ring, the switch's track.
			["light: deep shade as text on white", deep, white, 4.5],
			["light: deep shade as an icon in a field", deep, lightField, 3],
			["light: white knob on the deep track", white, deep, 3],
			// Dark mode draws with the pastel itself, and a knob in the page colour on it.
			["dark: pastel as text on the page", pastel, darkBg, 4.5],
			["dark: pastel as text on a card", pastel, darkCard, 4.5],
			["dark: pastel as an icon in a field", pastel, darkField, 3],
			["dark: page-coloured knob on the pastel track", darkBg, pastel, 3],
			// A vault's avatar: dark letters on the pastel.
			["letters on the pastel", onTint, pastel, 4.5],
		];
		const failing = pairs
			.map(([name, fg, under, min]) => [name, contrast(fg, under), min] as const)
			.filter(([, ratio, min]) => ratio < min)
			.map(([name, ratio, min]) => `${name}: ${ratio.toFixed(2)} < ${min}`);
		expect(failing).toEqual([]);
	});

	it("black and white is the text colour, with the page colour on it", () => {
		const mono = block(/:is\(:root\[data-tint="mono"\], \.tint-mono\)/);
		expect(mono).toEqual({
			tint: "var(--foreground)",
			"tint-ink": "var(--foreground)",
			"on-tint": "var(--background)",
		});
		const pairs: [string, RGB, RGB, number][] = [
			// Light: black links, a black track with the white knob, page-coloured letters on black.
			["light: ink as text on white", color(light.foreground), white, 4.5],
			["light: white knob on the track", white, color(light.foreground), 3],
			["light: letters on the fill", color(light.background), color(light.foreground), 4.5],
			// Dark: white links, a white track with a page-coloured knob and letters.
			["dark: ink as text on the page", color(dark.foreground), darkBg, 4.5],
			["dark: ink as text on a card", color(dark.foreground), darkCard, 4.5],
			["dark: page-coloured knob on the track", darkBg, color(dark.foreground), 3],
		];
		const failing = pairs
			.map(([name, fg, under, min]) => [name, contrast(fg, under), min] as const)
			.filter(([, ratio, min]) => ratio < min)
			.map(([name, ratio, min]) => `${name}: ${ratio.toFixed(2)} < ${min}`);
		expect(failing).toEqual([]);
	});
});

describe("the 64 list icon colours", () => {
	const TONES = [
		[0.85, 0.075],
		[0.79, 0.105],
		[0.89, 0.05],
		[0.74, 0.085],
	] as const;
	const colours = TONES.flatMap(([l, c]) =>
		Array.from({ length: 16 }, (_, i) => ({ l, c, h: i * 22.5 + 8 })),
	);
	it("put their letters at 4.5:1 on the tile, in both modes", () => {
		const failing = colours.flatMap(({ l, c, h }) => {
			const lightRatio = contrast(oklch(0.33, c * 1.15, h), oklch(l, c, h));
			const darkRatio = contrast(oklch(0.91, c * 0.9, h), oklch(0.39, c * 0.8, h));
			return [
				...(lightRatio < 4.5 ? [`light ${l} ${c} ${h}: ${lightRatio.toFixed(2)}`] : []),
				...(darkRatio < 4.5 ? [`dark ${l} ${c} ${h}: ${darkRatio.toFixed(2)}`] : []),
			];
		});
		expect(failing).toEqual([]);
	});
});
