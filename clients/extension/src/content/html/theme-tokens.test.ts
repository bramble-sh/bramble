import appStyles from "@core/styles/theme.css?raw";
import { VAULT_COLORS } from "@core/vault/vault-colors";
import { describe, expect, it } from "vitest";
import appTheme from "../../../../../packages/theme/theme.css?raw";
import { iconTones } from "./entry-icon";
import { themeTokens } from "./theme-tokens";

// The UI drawn over pages is the app's: the same greys and the same tints. These hold the page's
// copy (theme-tokens.ts) to Bramble's theme (packages/theme/theme.css), so a change there
// fails here until the page follows.

/** The declarations of the first rule whose selector `selector` matches, as a name -> value map. */
function rule(css: string, selector: RegExp): Record<string, string> {
	const at = css.search(selector);
	expect(at, `no rule for ${selector}`).toBeGreaterThan(-1);
	const body = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at));
	const out: Record<string, string> = {};
	for (const decl of body.replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
		const i = decl.indexOf(":");
		if (i > 0) out[decl.slice(0, i).trim().replace(/^--/, "")] = decl.slice(i + 1).trim();
	}
	return out;
}

const page = themeTokens(".box");
const appLight = rule(appTheme, /^:root(?=\s*\{[^}]*--font-size)/m);
const appDark = rule(appTheme, /^\.dark(?=\s*\{[^}]*--background)/m);
const pageLight = rule(page, /\.box(?=\s*\{)/);
const pageDark = rule(page, /\.box\.tp-dark/);

const SAME = [
	["tp-surface", "popover"],
	["tp-foreground", "popover-foreground"],
	["tp-muted", "muted-foreground"],
	["tp-border", "border"],
	["tp-primary", "primary"],
	["tp-on-primary", "primary-foreground"],
	["tp-fill", "muted"],
	["tp-field-border", "input-border"],
] as const;

describe("the page's colours are the app's", () => {
	it.each([
		["light", pageLight, appLight],
		["dark", pageDark, appDark],
	] as const)("in %s mode", (_mode, mine, app) => {
		for (const [token, appToken] of SAME) {
			expect(mine[token], token).toBeDefined();
			expect(mine[token], token).toBe(app[appToken]);
		}
	});

	it("starts from Bramble's own tint, and has every vault colour's", () => {
		const none = rule(appTheme, /:root,\s*\.tint-none/);
		for (const axis of ["h", "c", "l"]) {
			expect(pageLight[`tp-tint-${axis}`]).toBe(none[`tint-${axis}`]);
		}
		for (const color of VAULT_COLORS.filter((c) => c !== "mono")) {
			const app = rule(appTheme, new RegExp(`:is\\(:root\\[data-tint="${color}"\\]`));
			const mine = rule(page, new RegExp(`:is\\(\\.box, \\.tp-tinted\\)\\.tp-tint-${color}\\b`));
			for (const axis of ["h", "c", "l"]) expect(mine[`tp-tint-${axis}`]).toBe(app[`tint-${axis}`]);
		}
	});

	it("draws black and white in the text colour, as the app does", () => {
		expect(rule(appTheme, /:is\(:root\[data-tint="mono"\]/)["tint-ink"]).toBe("var(--foreground)");
		// The page's text colour, which the scheme and the palette set.
		expect(rule(page, /:is\(\.box, \.tp-tinted\)\.tp-tint-mono\b/)).toEqual({
			"tp-ink": "var(--tp-foreground)",
		});
	});

	it("gives a vault named on a page the same tint and ink, light and dark", () => {
		const light = rule(page, /\.tp-tinted(?=\s*\{)/);
		for (const token of ["tp-tint-h", "tp-tint-c", "tp-tint-l", "tp-ink"]) {
			expect(light[token]).toBe(pageLight[token]);
		}
		expect(rule(page, /\.tp-dark \.tp-tinted/)["tp-ink"]).toBe(pageDark["tp-ink"]);
	});

	it("draws links in the tint's ink as the app does", () => {
		const ink = (s: string) => s.replace(/--tp-/g, "--").replace(/\s+/g, " ");
		const appInk = rule(appTheme, /:root,\s*\.tinted/)["tint-ink"] ?? "";
		expect(ink(pageLight["tp-ink"] ?? "")).toBe(ink(appInk));
		// Dark: the pastel itself.
		expect(ink(pageDark["tp-ink"] ?? "")).toBe("oklch(var(--tint-l) var(--tint-c) var(--tint-h))");
		expect(rule(appTheme, /:root,\s*\.tinted/).tint).toBe(
			"oklch(var(--tint-l) var(--tint-c) var(--tint-h))",
		);
	});
});

describe("the page's icon tiles are the app's", () => {
	it.each([
		["light", /\.tp-ic(?=\s*\{)/, /\.entry-icon(?=\s*\{)/],
		["dark", /\.tp-dark \.tp-ic(?=\s*\{)/, /\.dark \.entry-icon(?=\s*\{)/],
	] as const)("in %s mode", (_mode, mine, app) => {
		const page = rule(iconTones(), mine);
		// The tiles are the app's components (its own theme.css), not shared tokens.
		const theirs = rule(appStyles, app);
		expect(page["background-color"]).toBe(theirs["background-color"]);
		expect(page.color).toBe(theirs.color);
	});
});
