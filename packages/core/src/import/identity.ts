// An identity record from an import file, mapped onto Bramble's identity. Each format names its
// own keys; whatever it holds that no part of an identity takes stays as a custom field, so an
// import loses nothing. See docs/identities.md, "Importing and exporting".

import type { CustomField, IdentityEntryData, IdentityPerson } from "../hooks/useVault";
import { parseBirthday } from "../identity/birthday";
import { resolveCountry } from "../identity/countries";
import { splitFullName } from "../identity/names";

/** Where each part of an identity is in a format's record: source keys, first non-empty wins
 *  where a list is given. */
export interface IdentityFieldMap {
	title?: string;
	first?: string;
	middle?: string;
	last?: string;
	/** Used only when first and last are both empty. */
	full?: string;
	email?: string[];
	phone?: string[];
	company?: string[];
	/** Joined as lines. */
	street?: string[];
	city?: string;
	region?: string[];
	postalCode?: string;
	country?: string;
	birthday?: string;
	/** Kept as hidden custom fields: identity document numbers. */
	hidden?: string[];
	/** What the source app calls a key that stays a custom field, where its key isn't that. */
	labels?: Readonly<Record<string, string>>;
}

/** The languages the app speaks: a country typed as a name in any of them is read as its code. */
export const IMPORT_LANGS: readonly string[] = [
	"en",
	"de",
	"es",
	"fr",
	"pt-BR",
	"it",
	"ko",
	"bn",
	"ru",
	"zh-Hans",
	"ar",
	"fa",
	"he",
];

/** Titles written in capitals or lower case by an export, and how people write them. */
const HONORIFICS: Readonly<Record<string, string>> = {
	mr: "Mr",
	mrs: "Mrs",
	ms: "Ms",
	miss: "Miss",
	mx: "Mx",
	dr: "Dr",
	prof: "Prof",
	mlle: "Mlle",
	mme: "Mme",
};

/** "MR" and "mrs" as "Mr" and "Mrs"; a title written any other way is kept as it is. */
function honorific(title: string | undefined): string | undefined {
	if (!title || (title !== title.toUpperCase() && title !== title.toLowerCase())) return title;
	const dot = title.endsWith(".") ? "." : "";
	const known = HONORIFICS[title.slice(0, title.length - dot.length).toLowerCase()];
	return known ? known + dot : title;
}

const words = (text: string) =>
	new Set(
		text
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter(Boolean),
	);

/** The same words in any order: "Lovelace, Ada" says no more than Ada and Lovelace. */
function sameWords(a: string, b: string): boolean {
	const [x, y] = [words(a), words(b)];
	return x.size === y.size && [...x].every((w) => y.has(w));
}

export interface IdentityContext {
	name: string;
	/** Languages to read a country name in, besides English: the app's own when not given. */
	langs?: readonly string[];
	/** The format's own birthday reader, when it isn't one parseBirthday knows. */
	birthday?: (raw: string) => string | null;
}

/** `source` as an identity, unmapped values as custom fields in source order. */
export function toIdentity(
	source: Readonly<Record<string, string>>,
	map: IdentityFieldMap,
	ctx: IdentityContext,
): IdentityEntryData {
	const used = new Set<string>();
	const take = (key: string | undefined): string | undefined => {
		if (!key) return undefined;
		used.add(key);
		return source[key]?.trim() || undefined;
	};
	/** The first non-empty of `keys`; the others with a value stay custom fields. */
	const first = (keys: string[] | undefined): string | undefined => {
		for (const key of keys ?? []) {
			const value = source[key]?.trim();
			if (value) {
				used.add(key);
				return value;
			}
			used.add(key);
		}
		return undefined;
	};
	const keepOthers = (keys: string[] | undefined, chosen: string | undefined) => {
		for (const key of keys ?? []) {
			if (source[key]?.trim() && source[key]?.trim() !== chosen) used.delete(key);
		}
	};

	let person: IdentityPerson = {
		title: honorific(take(map.title)),
		first: take(map.first),
		middle: take(map.middle),
		last: take(map.last),
	};
	const full = take(map.full);
	if (!person.first && !person.last && full) person = { ...person, ...splitFullName(full) };
	else if (full && map.full) {
		const parts = [person.first, person.middle, person.last].filter(Boolean).join(" ");
		if (!sameWords(full, parts)) used.delete(map.full);
	}

	const email = first(map.email);
	keepOthers(map.email, email);
	const phone = first(map.phone);
	keepOthers(map.phone, phone);
	const company = first(map.company);

	const lines = (map.street ?? []).map((key) => take(key)).filter(Boolean);
	const rawCountry = take(map.country);
	const address = {
		street: lines.length > 0 ? lines.join("\n") : undefined,
		city: take(map.city),
		region: first(map.region),
		postalCode: take(map.postalCode),
		country: rawCountry
			? (resolveCountry(rawCountry, ctx.langs ?? IMPORT_LANGS) ?? rawCountry)
			: undefined,
	};

	const rawBirthday = take(map.birthday);
	const birthday = rawBirthday ? (ctx.birthday ?? parseBirthday)(rawBirthday) : null;
	if (rawBirthday && !birthday && map.birthday) used.delete(map.birthday);

	const hidden = new Set(map.hidden ?? []);
	const customFields: CustomField[] = [];
	for (const [key, raw] of Object.entries(source)) {
		const value = raw?.trim();
		if (!value || used.has(key)) continue;
		const label = map.labels?.[key] ?? key;
		customFields.push(
			hidden.has(key) ? { key: label, value, hidden: true } : { key: label, value },
		);
	}

	const defined = <T extends object>(o: T): T | undefined =>
		Object.values(o).some((v) => v !== undefined)
			? (Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T)
			: undefined;

	const out: IdentityEntryData = { type: "identity", name: ctx.name };
	const p = defined(person);
	if (p) out.person = p;
	if (email) out.email = email;
	if (phone) out.phone = phone;
	if (company) out.company = company;
	const a = defined(address);
	if (a) out.address = a;
	if (birthday) out.birthday = birthday;
	if (customFields.length > 0) out.customFields = customFields;
	return out;
}
