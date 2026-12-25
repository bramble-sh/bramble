import type { CardEntryData, EntryData, LoginEntryData } from "../hooks/useVault";
import { cardBrand } from "../util/card";
import { deriveKeyType } from "../util/ssh";
import { mimeFor } from "../vault/mime";
import { normalizeTags } from "../vault/tags";
import { z } from "../zod";
import { type IdentityFieldMap, toIdentity } from "./identity";
import { dayOf, PIF_FORMAT_ERROR, parseOnePif, pifPaths } from "./onepassword-1pif";
import {
	asText,
	missingFilesWarning,
	parseZippedJson,
	type RawField,
	summarize,
	toCustomFields,
	unzipCapped,
} from "./shared";
import type { ImportAttachment, ImportParserContext, ImportResult, SourceVault } from "./types";

// 1Password .1pux = a zip whose export.data is JSON (accounts > vaults > items), with each file
// under files/, named by the documentId export.data refers to it by.
// Schema is lenient except the top-level accounts array, which identifies the format.
// https://support.1password.com/1pux-format/
const fileSchema = z.object({
	fileName: z.string().nullish(),
	documentId: z.string().nullish(),
});
const valueSchema = z.object({
	string: z.string().nullish(),
	concealed: z.string().nullish(),
	totp: z.string().nullish(),
	creditCardNumber: z.string().nullish(),
	monthYear: z.number().nullish(),
	email: z.union([z.string(), z.object({ email_address: z.string().nullish() })]).nullish(),
	phone: z.string().nullish(),
	url: z.string().nullish(),
	date: z.number().nullish(),
	// A dropdown's choice: an Identity's sex, a licence's class.
	menu: z.string().nullish(),
	gender: z.string().nullish(),
	creditCardType: z.string().nullish(),
	file: fileSchema.nullish(),
	// An Identity's address, one structured value.
	address: z
		.object({
			street: z.string().nullish(),
			city: z.string().nullish(),
			state: z.string().nullish(),
			zip: z.string().nullish(),
			country: z.string().nullish(),
		})
		.nullish(),
});
const fieldSchema = z.object({
	id: z.string().nullish(),
	title: z.string().nullish(),
	value: valueSchema.nullish(),
});
const itemSchema = z.object({
	categoryUuid: z.string().nullish(),
	// "active" or "archived".
	state: z.string().nullish(),
	// Unix seconds.
	updatedAt: z.number().nullish(),
	overview: z
		.object({
			title: z.string().nullish(),
			url: z.string().nullish(),
			urls: z.array(z.object({ label: z.string().nullish(), url: z.string().nullish() })).nullish(),
			tags: z.array(z.string()).nullish(),
		})
		.nullish(),
	details: z
		.object({
			loginFields: z
				.array(z.object({ value: z.string().nullish(), designation: z.string().nullish() }))
				.nullish(),
			sections: z.array(z.object({ fields: z.array(fieldSchema).nullish() })).nullish(),
			notesPlain: z.string().nullish(),
			password: z.string().nullish(),
			// A Document item's own file.
			documentAttributes: fileSchema.nullish(),
		})
		.nullish(),
});
const exportSchema = z.object({
	accounts: z.array(
		z.object({
			// accountName is the account's (a company's, a family's); name is its owner's.
			attrs: z.object({ accountName: z.string().nullish(), name: z.string().nullish() }).nullish(),
			vaults: z
				.array(
					z.object({
						attrs: z.object({ name: z.string().nullish() }).nullish(),
						items: z.array(itemSchema).nullish(),
					}),
				)
				.nullish(),
		}),
	),
});

type OpFile = z.infer<typeof fileSchema>;
type OpValue = z.infer<typeof valueSchema>;
type OpItem = z.infer<typeof itemSchema>;

const FORMAT_ERROR = "This doesn't look like a 1Password .1pux export.";

// Category codes we recognize. Everything else folds into a note.
const CAT_LOGIN = "001";
const CAT_CARD = "002";
const CAT_PASSWORD = "005";
const CAT_SSH_KEY = "114";
const CAT_IDENTITY = "004";

/** Where an Identity's field ids go; its address arrives as address.street and so on. */
const ONE_PASSWORD_IDENTITY: IdentityFieldMap = {
	first: "firstname",
	middle: "initial",
	last: "lastname",
	email: ["email"],
	phone: ["defphone", "cellphone", "homephone", "busphone"],
	company: ["company"],
	street: ["address.street"],
	city: "address.city",
	region: ["address.state"],
	postalCode: "address.zip",
	country: "address.country",
	birthday: "birthdate",
};

/** An Identity item; whatever it holds besides stays a custom field under its title. */
function mapIdentity(item: OpItem, name: string, notes: string | undefined): EntryData {
	const source: Record<string, string> = {};
	const titles = new Map<string, string>();
	const hidden: string[] = [];
	// A person may keep their email or phone in a field they added rather than the built-in one.
	const emails: string[] = [];
	const phones: string[] = [];
	let hasAddress = false;
	let unnamed = 0;
	for (const section of item.details?.sections ?? []) {
		for (const f of section.fields ?? []) {
			const value = readValue(f.value);
			if (!value.text) continue;
			const address = f.value?.address;
			// An identity has one address: any other stays a custom field, as one line.
			if (address && !hasAddress) {
				hasAddress = true;
				for (const part of ["street", "city", "state", "zip", "country"] as const) {
					source[`address.${part}`] = address[part] ?? "";
				}
				continue;
			}
			const id = f.id && !(f.id in source) ? f.id : `unnamed.${unnamed++}`;
			if (f.value?.email) emails.push(id);
			if (typeof f.value?.phone === "string") phones.push(id);
			source[id] = value.text;
			titles.set(id, f.title || f.id || "Field");
			if (value.hidden) hidden.push(id);
		}
	}
	const identity = toIdentity(
		source,
		{
			...ONE_PASSWORD_IDENTITY,
			email: [...new Set(["email", ...emails])],
			phone: [...new Set([...(ONE_PASSWORD_IDENTITY.phone ?? []), ...phones])],
			hidden,
		},
		{ name },
	);
	const customFields = [
		...(identity.customFields ?? []).map((c) => ({ ...c, key: titles.get(c.key) ?? c.key })),
		...siteFields(item),
	];
	return { ...identity, notes, customFields: customFields.length > 0 ? customFields : undefined };
}

/** An item's websites when it isn't a login: kept, never filled. */
function siteFields(item: OpItem): RawField[] {
	return allUrls(item).map((value) => ({ key: "URL", value }));
}

/** YYYYMM as MM/YYYY. */
function monthYearText(n: number): string {
	const s = String(n);
	return /^\d{6}$/.test(s) ? `${s.slice(4)}/${s.slice(0, 4)}` : s;
}
// Secure note (003) and every other category fall through to the note mapping.

// Collapse a section field's polymorphic value into text + masking + optional TOTP.
function readValue(v: OpValue | null | undefined): {
	text: string;
	hidden: boolean;
	totp?: string;
	/** A card expiry's YYYYMM, as written. */
	monthYear?: number;
} {
	if (!v) return { text: "", hidden: false };
	if (typeof v.totp === "string") return { text: v.totp, hidden: false, totp: v.totp };
	if (typeof v.concealed === "string") return { text: v.concealed, hidden: true };
	if (typeof v.string === "string") return { text: v.string, hidden: false };
	if (typeof v.creditCardNumber === "string") return { text: v.creditCardNumber, hidden: false };
	if (typeof v.monthYear === "number") {
		return { text: monthYearText(v.monthYear), hidden: false, monthYear: v.monthYear };
	}
	if (typeof v.url === "string") return { text: v.url, hidden: false };
	if (typeof v.phone === "string") return { text: v.phone, hidden: false };
	if (typeof v.date === "number") return { text: dayOf(v.date), hidden: false };
	for (const choice of [v.menu, v.gender, v.creditCardType]) {
		if (typeof choice === "string") return { text: choice, hidden: false };
	}
	if (typeof v.email === "string") return { text: v.email, hidden: false };
	if (v.email && typeof v.email === "object")
		return { text: v.email.email_address ?? "", hidden: false };
	if (v.address) {
		const { street, city, state, zip, country } = v.address;
		const text = [street, city, state, zip, country].filter(Boolean).join(", ");
		return { text, hidden: false };
	}
	return { text: "", hidden: false };
}

interface FlatField {
	id: string;
	title: string;
	text: string;
	hidden: boolean;
	totp?: string;
	monthYear?: number;
}

function flattenFields(item: OpItem): FlatField[] {
	const out: FlatField[] = [];
	for (const section of item.details?.sections ?? []) {
		for (const f of section.fields ?? []) {
			const r = readValue(f.value);
			out.push({ id: f.id ?? "", title: f.title || f.id || "Field", ...r });
		}
	}
	return out;
}

// Merge the legacy overview.url slot with the modern overview.urls[] list,
// de-duped and blank-stripped.
function allUrls(item: OpItem): string[] {
	const out = new Set<string>();
	const push = (u: string | null | undefined) => {
		if (typeof u === "string" && u) out.add(u);
	};
	push(item.overview?.url);
	for (const entry of item.overview?.urls ?? []) push(entry.url);
	return [...out];
}

function loginCredentials(item: OpItem): { username: string; password: string } {
	const fields = item.details?.loginFields ?? [];
	const username = fields.find((f) => f.designation === "username")?.value ?? "";
	const password =
		fields.find((f) => f.designation === "password")?.value ?? item.details?.password ?? "";
	return { username, password };
}

function mapLogin(item: OpItem, name: string, notes: string | undefined): LoginEntryData {
	const { username, password } = loginCredentials(item);
	const flat = flattenFields(item);
	const totp = flat.find((f) => f.totp)?.totp;
	const extras: RawField[] = flat
		.filter((f) => !f.totp)
		.map((f) => ({ key: f.title, value: f.text, hidden: f.hidden }));
	return {
		type: "login",
		name,
		notes,
		urls: allUrls(item),
		username,
		password,
		totp: totp || undefined,
		customFields: toCustomFields(extras),
	};
}

function mapCard(item: OpItem, name: string, notes: string | undefined): CardEntryData {
	let number = "";
	let cardholderName = "";
	let cvv = "";
	let expMonth = "";
	let expYear = "";
	const extras: RawField[] = [];
	for (const f of flattenFields(item)) {
		switch (f.id) {
			case "ccnum":
				number = f.text;
				break;
			case "cardholder":
				cardholderName = f.text;
				break;
			case "cvv":
				cvv = f.text;
				break;
			case "expiry": {
				// 1Password encodes expiry as one integer YYYYMM (e.g. 202703).
				const n = f.monthYear ?? Number(f.text);
				if (Number.isFinite(n) && n > 0) {
					expYear = String(Math.floor(n / 100));
					expMonth = String(n % 100);
				}
				break;
			}
			case "type":
				break; // issuer name — we re-derive from the number
			default:
				extras.push({ key: f.title, value: f.text, hidden: f.hidden });
		}
	}
	return {
		type: "card",
		name,
		notes,
		cardholderName,
		number,
		brand: cardBrand(number),
		expMonth,
		expYear,
		cvv,
		customFields: toCustomFields(extras),
	};
}

// 1Password's SSH-key shape varies; detect keys heuristically from field text,
// fold the rest into custom fields.
function mapSshKey(item: OpItem, name: string, notes: string | undefined): EntryData {
	const flat = flattenFields(item);
	const privateKey = flat.find((f) => /PRIVATE KEY/.test(f.text))?.text ?? "";
	const publicKey = flat.find((f) => /^(ssh-|ecdsa-|sk-)/.test(f.text.trim()))?.text ?? "";
	const extras: RawField[] = flat
		.filter((f) => f.text !== privateKey && f.text !== publicKey)
		.map((f) => ({ key: f.title, value: f.text, hidden: f.hidden }));
	if (!privateKey && !publicKey) {
		return { type: "note", name, notes, customFields: toCustomFields(extras) };
	}
	return {
		type: "ssh-key",
		name,
		notes,
		publicKey,
		privateKey,
		keyType: deriveKeyType(publicKey, privateKey),
		customFields: toCustomFields(extras),
	};
}

function mapNote(item: OpItem, name: string, notes: string | undefined): EntryData {
	const extras: RawField[] = flattenFields(item).map((f) => ({
		key: f.title,
		value: f.text,
		hidden: f.hidden,
	}));
	return {
		type: "note",
		name,
		notes,
		customFields: toCustomFields([...extras, ...siteFields(item)]),
	};
}

// The files an item names: a Document item's own, then any on its fields.
function fileRefs(item: OpItem): { documentId: string; name: string }[] {
	const refs: { documentId: string; name: string }[] = [];
	const push = (f: OpFile | null | undefined) => {
		if (f?.documentId)
			refs.push({ documentId: f.documentId, name: f.fileName?.trim() || "attachment" });
	};
	push(item.details?.documentAttributes);
	for (const section of item.details?.sections ?? []) {
		for (const field of section.fields ?? []) push(field.value?.file);
	}
	return refs;
}

// files/<documentId>__<fileName>, keyed by documentId. 1Password's format page shows three
// underscores where real exports (as KeePassXC and Proton Pass read them) have two, and a
// documentId has none, so everything up to the first one is the id.
function filesById(files: Record<string, Uint8Array>): Map<string, Uint8Array> {
	const out = new Map<string, Uint8Array>();
	for (const [path, bytes] of Object.entries(files)) {
		const id = /(?:^|\/)files\/([^/_]+)_[^/]*$/.exec(path)?.[1];
		if (id) out.set(id, bytes);
	}
	return out;
}

const isZip = (raw: string | Uint8Array): raw is Uint8Array =>
	typeof raw !== "string" && raw[0] === 0x50 && raw[1] === 0x4b;

/** Each vault in the export by account and position, named as 1Password names it. Two
 * accounts can each have a "Personal": those take their account's name too. Two of one
 * account's vaults can share a name as well, and keep it. */
function sourceVaults(
	accounts: z.infer<typeof exportSchema>["accounts"],
): Map<string, SourceVault> {
	const named = accounts.flatMap((account, a) =>
		(account.vaults ?? []).map((vault, v) => ({
			key: `${a}/${v}`,
			name: vault.attrs?.name?.trim() || "1Password",
			account: (account.attrs?.accountName || account.attrs?.name)?.trim(),
		})),
	);
	const accountsOf = new Map<string, Set<string | undefined>>();
	for (const { name, account } of named) {
		accountsOf.set(name, (accountsOf.get(name) ?? new Set()).add(account));
	}
	return new Map(
		named.map(({ key, name, account }) => [
			key,
			{
				name: (accountsOf.get(name)?.size ?? 0) > 1 && account ? `${name} (${account})` : name,
				items: [],
			},
		]),
	);
}

/**
 * Parse a 1Password export: a .1pux (1Password 8), or 1Password 7's .1pif, picked as its
 * data.1pif or as the export folder zipped up, which brings its attachments too.
 */
export function parseOnePassword(
	raw: string | Uint8Array,
	context: Pick<ImportParserContext, "identities"> = {},
): ImportResult {
	if (!isZip(raw)) return parseOnePif(asText(raw), undefined, context);
	const files = unzipCapped(raw, "Couldn't read this file. It may be corrupt.");
	const exportData =
		files["export.data"] ?? Object.entries(files).find(([p]) => p.endsWith("export.data"))?.[1];
	const pifs = pifPaths(files);
	if (!exportData && pifs.length > 1) {
		throw new Error("This .zip holds more than one .1pif export. Zip one export folder at a time.");
	}
	const pif = pifs[0];
	if (!exportData && pif) {
		return parseOnePif(asText(files[pif] ?? new Uint8Array()), { files, path: pif }, context);
	}
	const parsed = parseZippedJson(files, {
		findData: () => exportData,
		schema: exportSchema,
		formatError: exportData ? FORMAT_ERROR : PIF_FORMAT_ERROR,
	});

	const stored = filesById(files);
	const importedAt = Date.now();
	const imported: EntryData[] = [];
	const attachments: ImportAttachment[] = [];
	const vaults = sourceVaults(parsed.accounts);
	let missing = 0;
	for (const [a, account] of parsed.accounts.entries()) {
		for (const [v, vault] of (account.vaults ?? []).entries()) {
			const into = vaults.get(`${a}/${v}`);
			for (const item of vault.items ?? []) {
				const name = item.overview?.title ?? "";
				const notes = item.details?.notesPlain || undefined;
				// 1Password's own tags, mapped straight across. Applied after the mapper
				// rather than threaded through all four of them, since it is the same for
				// every category.
				const tags = normalizeTags(item.overview?.tags);
				let entry: EntryData;
				switch (item.categoryUuid) {
					case CAT_LOGIN:
					case CAT_PASSWORD:
						entry = mapLogin(item, name, notes);
						break;
					case CAT_CARD:
						entry = mapCard(item, name, notes);
						break;
					case CAT_SSH_KEY:
						entry = mapSshKey(item, name, notes);
						break;
					case CAT_IDENTITY:
						entry = context.identities
							? mapIdentity(item, name, notes)
							: mapNote(item, name, notes);
						break;
					default:
						entry = mapNote(item, name, notes);
				}
				if (tags) entry = { ...entry, tags };
				// 1Password records no archive date, so the last change stands in for it.
				if (item.state === "archived") {
					entry = { ...entry, archivedAt: item.updatedAt ? item.updatedAt * 1000 : importedAt };
				}
				imported.push(entry);
				into?.items.push(entry);
				for (const { documentId, name } of fileRefs(item)) {
					const bytes = stored.get(documentId);
					if (!bytes) {
						missing++;
						continue;
					}
					attachments.push({
						entry,
						name,
						mime: mimeFor(name),
						source: { kind: "blob", blob: new Blob([bytes as BlobPart]) },
						size: bytes.length,
					});
				}
			}
		}
	}

	const warnings: string[] = [];
	if (missing > 0) {
		warnings.push(missingFilesWarning(missing));
	}
	return summarize(imported, 0, warnings, attachments, [...vaults.values()]);
}
