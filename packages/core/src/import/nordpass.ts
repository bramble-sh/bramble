// NordPass CSV export: one file and one header for every kind of item, told apart by a `type`
// column. Each kind reads the columns it has a place for, and any other it filled stays a custom
// field. docs/nordpass-import.md records the format.

import type { EntryData } from "../hooks/useVault";
import { cardBrand } from "../util/card";
import { normalizeTags } from "../vault/tags";
import { z } from "../zod";
import { assertFormat, headerLabels, NORDPASS_CSV } from "./csv-format";
import { type IdentityFieldMap, toIdentity } from "./identity";
import {
	asText,
	hostLabel,
	parseCsvRows,
	type RawField,
	splitExpiry,
	summarize,
	toCustomFields,
} from "./shared";
import type { ImportParserContext, ImportResult } from "./types";

type Kind = "login" | "note" | "card" | "identity" | "folder" | "unknown";

const KINDS = new Map<string, Kind>([
	["password", "login"],
	["note", "note"],
	["credit_card", "card"],
	["identity", "identity"],
	["folder", "folder"],
]);

// Labels for the columns kept as fields; a column not listed keeps its own name.
const LABELS: Record<string, string> = {
	url: "Website",
	additional_urls: "Additional URLs",
	username: "Username",
	password: "Password",
	cardholdername: "Cardholder",
	cardnumber: "Card number",
	cvc: "Security code",
	pin: "PIN",
	expirydate: "Expiry",
	zipcode: "Postcode",
	full_name: "Full name",
	phone_number: "Phone",
	email: "Email",
	address1: "Address 1",
	address2: "Address 2",
	city: "City",
	country: "Country",
	state: "State",
	type: "Type",
	totp: "One-time code",
};
const SECRET = new Set(["password", "cardnumber", "cvc", "pin", "totp"]);

/** Read for every kind, so never left over. */
const COMMON = ["name", "note", "folder", "custom_fields"];

const IDENTITY: IdentityFieldMap = {
	full: "full_name",
	email: ["email"],
	phone: ["phone_number"],
	street: ["address1", "address2"],
	city: "city",
	region: ["state"],
	postalCode: "zipcode",
	country: "country",
	hidden: [...SECRET],
};

const urlsSchema = z.array(z.string());
const customFieldsSchema = z.array(
	z.object({
		label: z.string().nullish(),
		type: z.string().nullish(),
		value: z.union([z.string(), z.number(), z.boolean()]).nullish(),
	}),
);

/** A cell holding JSON, or null when it isn't the shape expected. */
function readJson<T>(cell: string, schema: z.ZodType<T>): T | null {
	try {
		const parsed = schema.safeParse(JSON.parse(cell));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** The `custom_fields` cell. One that can't be read is kept whole, masked: it may hold a secret. */
function readCustomFields(cell: string): RawField[] {
	if (!cell.trim()) return [];
	const fields = readJson(cell, customFieldsSchema);
	if (!fields) return [{ key: "Custom fields", value: cell, hidden: true }];
	return fields.map(({ label, type, value }) => ({
		key: label?.trim() || "Field",
		value: String(value ?? ""),
		hidden: type === "hidden" || type === "password" || undefined,
	}));
}

/** The kind of a row with no type, by the columns it filled. A name alone is a folder's row. */
function inferKind(filled: ReadonlySet<string>): Kind {
	const any = (...columns: string[]) => columns.some((c) => filled.has(c));
	if (any("cardnumber", "cardholdername", "cvc")) return "card";
	if (any("url", "username", "password")) return "login";
	if (any("full_name", "phone_number", "email", "address1", "city")) return "identity";
	return filled.size === 1 && filled.has("name") ? "folder" : "note";
}

/** Parse a NordPass CSV export. */
export function parseNordPass(
	raw: string | Uint8Array,
	context: Pick<ImportParserContext, "identities"> = {},
): ImportResult {
	const rows = parseCsvRows(asText(raw));
	const header = headerLabels(rows[0]);
	assertFormat(NORDPASS_CSV, header);
	const labels = Object.fromEntries(
		(rows[0] ?? []).map((written, i) => {
			const column = header[i] ?? "";
			return [column, LABELS[column] ?? written.trim()];
		}),
	);

	const imported: EntryData[] = [];
	let skipped = 0;
	let foldered = 0;

	for (const row of rows.slice(1)) {
		const get = (column: string): string => row[header.indexOf(column)] ?? "";
		const filled = new Set(header.filter((_, i) => row[i]?.trim()));
		const type = get("type").trim().toLowerCase();
		filled.delete("type");
		if (filled.size === 0) {
			skipped++;
			continue;
		}
		const kind = type ? (KINDS.get(type) ?? "unknown") : inferKind(filled);
		// A folder's own row: the items in it name it themselves.
		if (kind === "folder") continue;

		/** Every filled column not in `used`, then the item's own custom fields. */
		const extras = (...used: string[]) =>
			toCustomFields([
				...header.flatMap((column, i): RawField[] => {
					if (!filled.has(column) || COMMON.includes(column) || used.includes(column)) return [];
					return [
						{
							key: labels[column] ?? column,
							value: row[i] ?? "",
							hidden: SECRET.has(column) || undefined,
						},
					];
				}),
				...readCustomFields(get("custom_fields")),
			]);

		const name = get("name").trim();
		const notes = get("note") || undefined;
		// NordPass writes a folder's own name, not a path, so a slash is part of it.
		const tags = normalizeTags([get("folder")]);
		if (tags) foldered++;

		switch (kind) {
			case "login": {
				const url = get("url");
				const username = get("username");
				const more = readJson(get("additional_urls"), urlsSchema);
				const used = ["url", "username", "password", "totp"];
				imported.push({
					type: "login",
					name: name || hostLabel(url) || username,
					notes,
					urls: [...new Set([url, ...(more ?? [])].filter((u) => u.trim()))],
					username,
					password: get("password"),
					totp: get("totp") || undefined,
					customFields: more ? extras(...used, "additional_urls") : extras(...used),
					tags,
				});
				break;
			}
			case "card": {
				const number = get("cardnumber");
				const expiry = splitExpiry(get("expirydate"));
				const used = ["cardholdername", "cardnumber", "cvc"];
				imported.push({
					type: "card",
					name: name || get("cardholdername").trim(),
					notes,
					cardholderName: get("cardholdername"),
					number,
					brand: cardBrand(number),
					...(expiry ?? { expMonth: "", expYear: "" }),
					cvv: get("cvc"),
					customFields: expiry ? extras(...used, "expirydate") : extras(...used),
					tags,
				});
				break;
			}
			case "identity": {
				const title = name || get("full_name").trim() || get("email").trim();
				if (!context.identities) {
					imported.push({ type: "note", name: title, notes, customFields: extras(), tags });
					break;
				}
				const columns = header.flatMap((column, i): [string, string][] =>
					column === "type" || COMMON.includes(column) ? [] : [[column, row[i] ?? ""]],
				);
				const map = { ...IDENTITY, labels };
				const entry = toIdentity(Object.fromEntries(columns), map, { name: title });
				const own = toCustomFields(readCustomFields(get("custom_fields"))) ?? [];
				const customFields = [...(entry.customFields ?? []), ...own];
				imported.push({
					...entry,
					notes,
					customFields: customFields.length > 0 ? customFields : undefined,
					tags,
				});
				break;
			}
			case "note":
				imported.push({ type: "note", name, notes, customFields: extras(), tags });
				break;
			default: {
				// A kind this doesn't know: its name is the only thing saying what the item is.
				const customFields = [...(extras() ?? []), { key: "Type", value: get("type").trim() }];
				imported.push({ type: "note", name, notes, customFields, tags });
			}
		}
	}

	const warnings: string[] = [];
	if (foldered > 0) {
		warnings.push(`${foldered} item(s) were in a NordPass folder, imported as tags.`);
	}
	return summarize(imported, skipped, warnings);
}
