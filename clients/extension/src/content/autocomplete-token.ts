// The autocomplete attribute read with the HTML grammar:
// [section-*] [shipping | billing] [home | work | mobile | fax | pager] field [webauthn].
// Read from the attribute, since the spec has the property answer "" for what it doesn't know.

export interface AutocompleteToken {
	section?: string;
	mode?: "shipping" | "billing";
	contact?: "home" | "work" | "mobile" | "fax" | "pager";
	field: string;
}

const CONTACT_FIELDS = new Set([
	"tel",
	"tel-country-code",
	"tel-national",
	"tel-area-code",
	"tel-local",
	"tel-local-prefix",
	"tel-local-suffix",
	"tel-extension",
	"email",
	"impp",
]);

const FIELDS = new Set([
	...CONTACT_FIELDS,
	"name",
	"honorific-prefix",
	"given-name",
	"additional-name",
	"family-name",
	"honorific-suffix",
	"nickname",
	"username",
	"new-password",
	"current-password",
	"one-time-code",
	"organization-title",
	"organization",
	"street-address",
	"address-line1",
	"address-line2",
	"address-line3",
	"address-level4",
	"address-level3",
	"address-level2",
	"address-level1",
	"country",
	"country-name",
	"postal-code",
	"cc-name",
	"cc-given-name",
	"cc-additional-name",
	"cc-family-name",
	"cc-number",
	"cc-exp",
	"cc-exp-month",
	"cc-exp-year",
	"cc-csc",
	"cc-type",
	"transaction-currency",
	"transaction-amount",
	"language",
	"bday",
	"bday-day",
	"bday-month",
	"bday-year",
	"sex",
	"url",
	"photo",
]);

const CONTACTS = new Set(["home", "work", "mobile", "fax", "pager"]);

/** The attribute's parts, or null for empty, `on`, `off`, or anything the grammar rejects. */
export function parseAutocomplete(attr: string | null | undefined): AutocompleteToken | null {
	const tokens = (attr ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.at(-1) === "webauthn") tokens.pop();
	const field = tokens.pop();
	if (!field || !FIELDS.has(field)) return null;
	const out: AutocompleteToken = { field };
	if (tokens.length > 0 && CONTACTS.has(tokens.at(-1)!)) {
		if (!CONTACT_FIELDS.has(field)) return null;
		out.contact = tokens.pop() as AutocompleteToken["contact"];
	}
	if (tokens.at(-1) === "shipping" || tokens.at(-1) === "billing") {
		out.mode = tokens.pop() as AutocompleteToken["mode"];
	}
	if (tokens.length > 0 && tokens.at(-1)!.startsWith("section-")) {
		out.section = tokens.pop()!.slice("section-".length);
	}
	return tokens.length === 0 ? out : null;
}

// The picker writes autocomplete="off" over the field it opens on, so the browser's own dropdown
// stays out from under the menu (picker.ts). What the page declared is kept here, and the field
// model reads that: reading "off" took a box that only its token makes the username out of the
// model, and the pick from its own menu then filled nothing.
const declared = new WeakMap<HTMLInputElement, { attribute: string | null; value: string }>();

/** Write "off" over the page's own autocomplete, keeping what it declared. */
export function quietAutocomplete(el: HTMLInputElement): void {
	if (declared.has(el)) return;
	declared.set(el, { attribute: el.getAttribute("autocomplete"), value: el.autocomplete });
	el.setAttribute("autocomplete", "off");
}

/** Put the page's own autocomplete back on a field `quietAutocomplete` wrote over. */
export function restoreAutocomplete(el: HTMLInputElement): void {
	const was = declared.get(el);
	if (!was) return;
	declared.delete(el);
	if (was.attribute === null) el.removeAttribute("autocomplete");
	else el.setAttribute("autocomplete", was.attribute);
}

/** The field's `autocomplete` property as the page declared it, whatever Bramble wrote since. */
export function declaredAutocomplete(el: HTMLInputElement): string {
	return declared.get(el)?.value ?? el.autocomplete ?? "";
}

/** The field's `autocomplete` attribute as the page wrote it, whatever Bramble wrote since. A
 *  browser reads a token list it won't parse, like "email username", as "" through the property. */
export function declaredAutocompleteAttribute(el: HTMLInputElement): string {
	const was = declared.get(el);
	return (was ? was.attribute : el.getAttribute("autocomplete")) ?? "";
}
