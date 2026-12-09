// A deliberate copy of content/template.ts, NOT an import of it.
//
// autofill-ui and content-script are separate rollup entries. A module imported by both is
// hoisted into a shared chunk, and the content script must bundle flat because it loads as a
// classic script (see vite.config.ts). Only autofill-ui imports this file, so it stays inlined.
//
// The copy is pinned against the original by content/template-parity.test.ts. These are
// escapers: if they drift, one entry gets an XSS hole the other doesn\'t, and nothing else in
// the build would notice. Fix BOTH copies, never merge them.

function escapeHtml(value: unknown): string {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Tagged template that html-escapes every interpolation except markup wrapped by `nest`. */
// Arrays made by nest(), and only those, join verbatim. An array that arrived any other way, a
// structured-cloned message field for one, is escaped like any other value.
const nestedArrays = new WeakSet<object>();
declare const NESTED: unique symbol;
export type Nested = readonly string[] & { readonly [NESTED]: true };

/** Markup this code built with `html`, to drop into another `html` template unescaped. */
export function nest(...parts: string[]): Nested {
	nestedArrays.add(parts);
	return parts as unknown as Nested;
}

export function html(
	strings: TemplateStringsArray,
	...values: Array<string | number | boolean | null | undefined | Nested>
): string {
	let out = strings[0] ?? "";
	for (let i = 0; i < values.length; i++) {
		const v = values[i];
		out += Array.isArray(v) && nestedArrays.has(v) ? v.join("") : escapeHtml(v);
		out += strings[i + 1] ?? "";
	}
	return out;
}
