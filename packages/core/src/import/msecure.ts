// mSecure 6 and 7 CSV export. No header row: an optional banner, then one record per row,
// `Title|id,Type,Tags,Notes,Label|type|value,…`. Record types and labels are in the app's language,
// so fields are read by their type number. docs/msecure-import.md records the format.

import type { CardEntryData, EntryData, LoginEntryData } from "../hooks/useVault";
import { parseBirthday } from "../identity/birthday";
import { cardBrand } from "../util/card";
import { normalizeTags } from "../vault/tags";
import {
	assertNotOtherFormat,
	headerLabels,
	MSECURE_BANNER,
	MSECURE_CSV,
	MSECURE_TITLE,
} from "./csv-format";
import { type IdentityFieldMap, toIdentity } from "./identity";
import {
	asText,
	type Expiry,
	hostLabel,
	parseCsvRows,
	type RawField,
	splitExpiry,
	summarize,
	toCustomFields,
} from "./shared";
import type { ImportParserContext, ImportResult } from "./types";

/** The field types that decide anything. The rest (text, phone, email, date…) stay text. */
const TYPE = {
	url: 2,
	username: 7,
	password: 8,
	sensitiveNumber: 9,
	monthYear: 11,
	cardNumber: 12,
	oneTimePassword: 13,
} as const;

const SECRET: ReadonlySet<number> = new Set([
	TYPE.password,
	TYPE.sensitiveNumber,
	TYPE.cardNumber,
	TYPE.oneTimePassword,
]);

// The Login template's name in the languages we've seen. It only matters for a login without a
// username field: any template with one is a login, whatever it's called.
const LOGIN_TEMPLATES = new Set(["login", "anmelden"]);

// Card labels, lower-cased with spaces and punctuation gone. The type can't tell a security code
// from a PIN (both sensitive numbers), and the cardholder has been seen typed as either.
const CVV_LABELS = new Set([
	"securitycode",
	"sicherheitscode",
	"cvv",
	"cvc",
	"cvv2",
	"cvc2",
	"csc",
]);
const HOLDER_LABELS = new Set([
	"nameoncard",
	"cardholder",
	"cardholdername",
	"karteninhaber",
	"name",
]);

/** A line that starts a record: `Title|id,`, the title quoted when it holds a comma. */
const RECORD_START = /^(?:"(?:[^"]|"")*\|\d+"|[^",]*\|\d+),/;
/** A field cell. The value runs to the end of the cell, pipes and all. */
const FIELD = /^([^|]*)\|(\d+)\|([\s\S]*)$/;
/** How mSecure writes a line break inside a value. */
const BREAK = "\\n";

interface Field {
	label: string;
	/** Undefined for a cell that isn't `Label|type|value`. */
	type?: number;
	value: string;
}

const decode = (value: string) => value.split(BREAK).join("\n");
const squash = (label: string) => label.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const openQuote = (text: string) => text.split('"').length % 2 === 0;

/**
 * Physical lines into one string per record. mSecure doesn't quote a line break, so a value
 * holding one runs on over the next lines, written as `\n` on the same line, as a real break
 * followed by `\n`, or as a bare break. With record ids, a line that doesn't start a record
 * continues the one before.
 */
function joinRecords(lines: readonly string[], byId: boolean): string[] {
	const out: string[] = [];
	let blanks = 0;
	for (const line of lines) {
		const last = out.length - 1;
		const current = out[last];
		if (current !== undefined && line.startsWith(BREAK)) {
			out[last] = current + BREAK.repeat(blanks) + line;
		} else if (current !== undefined && openQuote(current)) {
			out[last] = `${current}\n${line}`;
		} else if (line.trim() === "") {
			// Held back: a blank line inside a value counts only if the value goes on after it.
			blanks++;
			continue;
		} else if (current !== undefined && byId && !RECORD_START.test(line)) {
			// Escaped, so the record stays one CSV row.
			out[last] = current + BREAK.repeat(blanks + 1) + line;
		} else {
			out.push(line);
		}
		blanks = 0;
	}
	return out;
}

function readField(cell: string): Field {
	const m = FIELD.exec(cell);
	if (!m) return { label: "", value: decode(cell) };
	const [, label = "", type = "", value = ""] = m;
	return { label: decode(label).trim(), type: Number(type), value: decode(value) };
}

const extra = (f: Field): RawField => ({
	key: f.label || "Field",
	value: f.value,
	hidden: (f.type !== undefined && SECRET.has(f.type)) || undefined,
});

/** "05/2026", "12/28", "06.2028", "01-2037"; old cards write the year "0029". */
function readExpiry(value: string): Expiry | null {
	const expiry = splitExpiry(value);
	if (expiry && /^00\d\d$/.test(expiry.expYear)) expiry.expYear = expiry.expYear.slice(2);
	return expiry;
}

interface Base {
	name: string;
	notes?: string;
	tags?: string[];
}

function toLogin(fields: readonly Field[], base: Base): LoginEntryData {
	const urls: string[] = [];
	let username: string | undefined;
	let password: string | undefined;
	let totp: string | undefined;
	const extras: RawField[] = [];
	for (const f of fields) {
		if (f.type === TYPE.url) urls.push(f.value);
		else if (f.type === TYPE.username && username === undefined) username = f.value;
		else if (f.type === TYPE.password && password === undefined) password = f.value;
		else if (f.type === TYPE.oneTimePassword && totp === undefined) totp = f.value;
		else extras.push(extra(f));
	}
	return {
		type: "login",
		...base,
		name: base.name || hostLabel(urls[0] ?? "") || (username ?? ""),
		urls: [...new Set(urls)],
		username: username ?? "",
		password: password ?? "",
		totp,
		customFields: toCustomFields(extras),
	};
}

function toCard(fields: readonly Field[], base: Base): CardEntryData {
	let number: string | undefined;
	let expiry: Expiry | null = null;
	let cvv: string | undefined;
	let holder: string | undefined;
	const extras: RawField[] = [];
	for (const f of fields) {
		const label = squash(f.label);
		const read: Expiry | null = f.type === TYPE.monthYear && !expiry ? readExpiry(f.value) : null;
		if (f.type === TYPE.cardNumber && number === undefined) number = f.value;
		else if (read) expiry = read;
		else if (cvv === undefined && CVV_LABELS.has(label)) cvv = f.value;
		else if (holder === undefined && HOLDER_LABELS.has(label)) holder = f.value;
		else extras.push(extra(f));
	}
	return {
		type: "card",
		...base,
		number: number ?? "",
		brand: cardBrand(number ?? ""),
		expMonth: expiry?.expMonth ?? "",
		expYear: expiry?.expYear ?? "",
		cvv: cvv ?? "",
		cardholderName: holder ?? "",
		customFields: toCustomFields(extras),
	};
}

/** The Identity template's field types in the order mSecure writes them, the same in every
 *  language: first name, last name, nickname, birth date, company, title, address, address 2,
 *  city, state, country, zip, home, office and mobile phone, email. Email 2, Skype and website
 *  follow. */
const IDENTITY_LAYOUT = [0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 3, 4, 4, 4, 5];
const IDENTITY_PARTS: readonly (keyof IdentityFieldMap | undefined)[] = [
	"first",
	"last",
	undefined,
	"birthday",
	"company",
	undefined,
	"street",
	"street",
	"city",
	"region",
	"country",
	"postalCode",
	"phone",
	"phone",
	"phone",
	"email",
];
const LIST_PARTS: ReadonlySet<keyof IdentityFieldMap> = new Set([
	"street",
	"phone",
	"email",
	"company",
	"region",
]);

const isIdentity = (fields: readonly Field[]) =>
	IDENTITY_LAYOUT.every((type, i) => fields[i]?.type === type);

/** A date as mSecure writes it in every language, MM/DD/YYYY. */
function msecureDate(raw: string): string | null {
	const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw.trim());
	if (!m) return parseBirthday(raw);
	const [, month = "", day = "", year = ""] = m;
	return parseBirthday(`${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`);
}

/** The Identity template by position; its other fields under their own labels. */
function toIdentityEntry(fields: readonly Field[], base: Base): EntryData {
	const source: Record<string, string> = {};
	const labels = new Map<string, string>();
	const map: Record<string, string | string[]> = {};
	fields.forEach((f, i) => {
		const key = `field:${i}`;
		source[key] = f.value;
		labels.set(key, f.label || "Field");
		const part = IDENTITY_PARTS[i];
		if (part && LIST_PARTS.has(part)) {
			map[part] = [...((map[part] as string[] | undefined) ?? []), key];
		} else if (part) map[part] ??= key;
	});
	const identity = toIdentity(source, map as IdentityFieldMap, {
		name: base.name,
		birthday: msecureDate,
	});
	const customFields = identity.customFields?.map((c) => ({
		...c,
		key: labels.get(c.key) ?? c.key,
	}));
	return { ...identity, ...base, customFields };
}

/**
 * An identity if it has the Identity template's fields and identities are on, a card if it has a
 * card number field, a login if it has a username or one-time password field or is the Login
 * template, else a note with every field. Empty fields count, since a template writes all of its
 * own. A licence key with the vendor's website is no login to offer there.
 */
function toEntry(
	template: string,
	fields: readonly Field[],
	base: Base,
	identities: boolean,
): EntryData {
	if (identities && isIdentity(fields)) return toIdentityEntry(fields, base);
	const has = (type: number) => fields.some((f) => f.type === type);
	const filled = fields.filter((f) => f.value);
	if (has(TYPE.cardNumber)) return toCard(filled, base);
	if (
		has(TYPE.username) ||
		has(TYPE.oneTimePassword) ||
		LOGIN_TEMPLATES.has(template.trim().toLowerCase())
	) {
		return toLogin(filled, base);
	}
	return { type: "note", ...base, customFields: toCustomFields(filled.map(extra)) };
}

/** Parse an mSecure 6 or 7 CSV export (`Title|id,Type,Tags,Notes,Label|type|value,…`). */
export function parseMsecure(
	raw: string | Uint8Array,
	context: Pick<ImportParserContext, "identities"> = {},
): ImportResult {
	const text = asText(raw).replace(/^﻿/, "");
	const lines = text.split(/\r\n|\r|\n/);
	const banner = MSECURE_BANNER.test(lines[0]?.trim() ?? "");
	const body = banner ? lines.slice(1) : lines;
	const byId = RECORD_START.test(body.find((line) => line.trim() !== "") ?? "");
	if (!banner && !byId) {
		assertNotOtherFormat(MSECURE_CSV, headerLabels(parseCsvRows(lines[0] ?? "")[0]));
		throw new Error(
			"This doesn't look like an export from mSecure. Use the CSV its Mac or Windows app exports.",
		);
	}

	const imported: EntryData[] = [];
	let skipped = 0;
	for (const record of joinRecords(body, byId)) {
		const [head = "", template = "", tags = "", notes = "", ...cells] =
			parseCsvRows(record)[0] ?? [];
		// Empty cells pad every row to the widest one; an empty field is still `Label|type|`.
		const fields = cells.filter(Boolean).map(readField);
		const base: Base = {
			name: decode(head.replace(MSECURE_TITLE, "")).trim(),
			notes: decode(notes) || undefined,
			tags: normalizeTags(tags.split(",")),
		};
		if (!base.name && !base.notes && fields.every((f) => !f.value)) {
			skipped++;
			continue;
		}
		imported.push(toEntry(template, fields, base, context.identities === true));
	}
	return summarize(imported, skipped, []);
}
