import { describe, expect, it } from "vitest";
import uiSource from "../../autofill-ui.ts?raw";
import { dropdownStyles } from "./dropdown-styles";
import { iconTones } from "./entry-icon";

// The menu has two renderers, the iframe (autofill-ui.ts) and the shadow fallback, and each carries
// its own copy of the stylesheet: they are separate bundles that can't share a module
// (template-parity.test.ts says why). A rule changed in one and not the other makes the menu look
// different on the pages that fall back, which nobody sees until they land on one. This holds every
// rule the two have in common to the same declarations, and names the few that are one's alone.

/** Every rule as "at-rule / selector" -> its declarations, whitespace and comments normalised. */
function rules(css: string): Map<string, string> {
	const out = new Map<string, string>();
	const stack: string[] = [];
	let text = "";
	for (const ch of css.replace(/\/\*[\s\S]*?\*\//g, "")) {
		if (ch === "{") {
			stack.push(text.trim().replace(/\s+/g, " "));
			text = "";
		} else if (ch === "}") {
			const body = text.trim().replace(/\s+/g, " ");
			if (body) out.set(stack.join(" / "), body);
			stack.pop();
			text = "";
		} else if (ch === ";" && stack.length > 0) {
			text += ch;
		} else {
			text += ch;
		}
	}
	return out;
}

const uiStyle = (() => {
	const start = uiSource.indexOf("const STYLE = `");
	expect(start).toBeGreaterThan(-1);
	const body = uiSource.slice(start + "const STYLE = `".length, uiSource.indexOf("`;", start));
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder as the source spells it.
	return body.replace("${iconTones()}", iconTones()).replaceAll(".tp-list", ".tp-dropdown");
})();

const iframe = rules(uiStyle);
const shadow = rules(dropdownStyles);

// Where they are meant to differ: each renderer's own frame, the shadow menu's unfold (the iframe
// is placed and shown by the content script), the suggested password's font, which only the
// extension's own page may name, and site icons, which the shadow menu doesn't draw because the
// page's CSP could block them (docs/entry-icons.md, "Where icons show").
const IFRAME_ONLY = [/^html, body$/, /^:root$/, /tp-site-icon/];
const SHADOW_ONLY = [/^:host/, /tp-animate/, /^@keyframes/, /prefers-reduced-motion/, /^button$/];
const DIFFERENT = [/^\.tp-dropdown$/, /^\.tp-suggest-pw$/];

const allowed = (key: string, list: RegExp[]) => list.some((re) => re.test(key));

describe("the menu's two stylesheets", () => {
	it("draw every shared rule the same way", () => {
		const drift: string[] = [];
		for (const [key, body] of shadow) {
			const other = iframe.get(key);
			if (other === undefined || other === body || allowed(key, DIFFERENT)) continue;
			drift.push(`${key}\n  shadow: ${body}\n  iframe: ${other}`);
		}
		expect(drift).toEqual([]);
	});

	it("have the same rules, but for each one's own", () => {
		const onlyShadow = [...shadow.keys()].filter((k) => !iframe.has(k) && !allowed(k, SHADOW_ONLY));
		const onlyIframe = [...iframe.keys()].filter((k) => !shadow.has(k) && !allowed(k, IFRAME_ONLY));
		expect({ onlyShadow, onlyIframe }).toEqual({ onlyShadow: [], onlyIframe: [] });
	});
});
