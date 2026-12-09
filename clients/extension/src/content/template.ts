// Tiny HTML templating shared by the picker, the corner prompt, and the html/*
// body templates. Kept as an explicit import (not a flat-bundle global) so the
// content script stays a correct flat bundle.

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
