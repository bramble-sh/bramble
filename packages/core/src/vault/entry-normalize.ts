import type { EntryIcon } from "../entry-icons/saved";
import type { EntryData } from "../hooks/useVault";
import { HlcSchema } from "../sync/hlc";
import { undoEpochShift } from "../util/epoch-shift";
import { z } from "../zod";
import { isPrfSecret, largeBlobSchema } from "./passkey";
import type { UriMatchType } from "./uri-match";

// Runtime mirror of EntryData; the z.ZodType<EntryData> annotation fails the
// build if schema and union diverge.

const customFieldSchema = z.object({
	key: z.string(),
	value: z.string(),
	hidden: z.boolean().optional(),
	type: z.string().optional(),
	used: z.array(z.string()).optional(),
});

const baseEntryFields = {
	name: z.string(),
	notes: z.string().optional(),
	customFields: z.array(customFieldSchema).optional(),
	// Optional so pre-timestamp entries still validate.
	createdAt: z.number().optional(),
	updatedAt: z.number().optional(),
	lastUsedAt: z.number().optional(),
	archivedAt: z.number().optional(),
	tags: z.array(z.string()).optional(),
	// Any object: a newer build may save a kind this one doesn't know. entryIcon() checks it before
	// it is drawn.
	icon: z
		.custom<EntryIcon>((v) => typeof v === "object" && v !== null && !Array.isArray(v))
		.optional(),
	// Sync bookkeeping; vault/parts.ts is the only writer. See docs/sync-conflicts.md, Phase B.
	partStamps: z.record(z.string(), HlcSchema).optional(),
	itemStamps: z
		.object({
			urls: z.record(z.string(), HlcSchema).optional(),
			tags: z.record(z.string(), HlcSchema).optional(),
			passkeys: z.record(z.string(), HlcSchema).optional(),
		})
		.optional(),
	partStampsAt: HlcSchema.optional(),
};

// Mirror of PasskeyCredential. Kept in lockstep with the interface in useVault.
export const passkeyCredentialSchema = z.object({
	credentialId: z.string(),
	rpId: z.string(),
	rpName: z.string().optional(),
	userHandle: z.string(),
	userName: z.string().optional(),
	userDisplayName: z.string().optional(),
	alg: z.number(),
	publicKeyCose: z.string(),
	privateKey: z.string(),
	signCount: z.number(),
	createdAt: z.number(),
	lastUsedAt: z.number().optional(),
	prf: z
		.object({
			credWithUV: z.string().refine(isPrfSecret),
			credWithoutUV: z.string().refine(isPrfSecret),
		})
		.optional(),
	// Kept verbatim for a later export.
	fido2Extensions: z.looseObject({ largeBlob: largeBlobSchema.optional() }).optional(),
});

// Mirror of PasswordChange. Kept in lockstep with the interface in useVault.
const passwordChangeSchema = z.object({
	value: z.string(),
	changedAt: z.number(),
});

const entryUnion = z.discriminatedUnion("type", [
	z.object({
		...baseEntryFields,
		type: z.literal("login"),
		urls: z.array(z.string()),
		username: z.string(),
		password: z.string(),
		totp: z.string().optional(),
		breach: z.object({ leaked: z.boolean(), checkedAt: z.number() }).optional(),
		strength: z.object({ score: z.literal([0, 1, 2, 3, 4]), fingerprint: z.string() }).optional(),
		riskAccepted: z
			.object({
				kinds: z.array(z.enum(["breached", "reused", "weak"])),
				fingerprint: z.string(),
				at: z.number(),
			})
			.optional(),
		autofillEnabled: z.boolean().optional(),
		autoSubmit: z.boolean().optional(),
		subdomainMatch: z.enum(["etld1", "exact", "subdomain"]).optional(),
		urlMatches: z
			.custom<Record<string, UriMatchType>>(
				(v) => v === null || (typeof v === "object" && !Array.isArray(v)),
			)
			.optional(),
		passkeys: z.array(passkeyCredentialSchema).optional(),
		passwordChangelog: z.array(passwordChangeSchema).optional(),
	}),
	z.object({
		...baseEntryFields,
		type: z.literal("card"),
		cardholderName: z.string(),
		number: z.string(),
		brand: z.string().optional(),
		expMonth: z.string(),
		expYear: z.string(),
		cvv: z.string(),
	}),
	z.object({ ...baseEntryFields, type: z.literal("note") }),
	z.object({
		...baseEntryFields,
		type: z.literal("ssh-key"),
		publicKey: z.string(),
		privateKey: z.string(),
		passphrase: z.string().optional(),
		keyType: z.string().optional(),
		hosts: z.array(z.string()).optional(),
		agentDisabled: z.literal(true).optional(),
	}),
	z.object({
		...baseEntryFields,
		type: z.literal("identity"),
		// Loose, so a subfield a later build adds survives this build's parse.
		person: z
			.looseObject({
				title: z.string().optional(),
				first: z.string().optional(),
				middle: z.string().optional(),
				last: z.string().optional(),
			})
			.optional(),
		email: z.string().optional(),
		phone: z.string().optional(),
		company: z.string().optional(),
		address: z
			.looseObject({
				street: z.string().optional(),
				city: z.string().optional(),
				region: z.string().optional(),
				postalCode: z.string().optional(),
				country: z.string().optional(),
			})
			.optional(),
		birthday: z.string().optional(),
	}),
	z.object({ ...baseEntryFields, type: z.literal("unlock-key"), passkey: passkeyCredentialSchema }),
]);

/** Runtime validation schema for a decrypted entry, by `type`. */
export const entryDataSchema: z.ZodType<EntryData> = entryUnion;

/** The types this build has a schema for. Anything else was written by a newer build. */
export const KNOWN_ENTRY_TYPES: ReadonlySet<string> = new Set(
	entryUnion.options.map((option) => option.shape.type.value),
);

// A type a newer build made keeps every field this build doesn't know, but the fields every entry
// shares must still have their shape: the vault list and search read them from every entry.
const sharedFieldsSchema = z.looseObject({ ...baseEntryFields, type: z.string() });

/** Where an entry breaks its shape, as paths (never values: an entry holds secrets). Empty when it
 * has none. A type a newer build made is checked only for the fields every entry shares. */
export function entryShapeIssues(data: unknown): string[] {
	const type = typeof data === "object" && data !== null ? (data as { type?: unknown }).type : null;
	const newer = typeof type === "string" && !KNOWN_ENTRY_TYPES.has(type);
	const result = (newer ? sharedFieldsSchema : entryDataSchema).safeParse(data);
	return result.success ? [] : result.error.issues.map((i) => i.path.join(".") || "<root>");
}

/**
 * Migrate a decrypted entry to the current shape: typeless entries become
 * logins, legacy `url: string` collapses into `urls`. Never drops the entry on
 * a schema miss (unknown keys survive for forward-compat).
 */
export function normalizeEntryData(raw: Record<string, unknown>): EntryData {
	const candidate: Record<string, unknown> = raw.type ? { ...raw } : { type: "login", ...raw };
	if (candidate.type === "login" && !Array.isArray(candidate.urls)) {
		const legacy = typeof candidate.url === "string" ? candidate.url : "";
		candidate.urls = legacy ? [legacy] : [];
		delete candidate.url;
	}
	// Entries imported from 1Password's iOS export before from-cxf.ts undid its 2001 dates.
	for (const key of ["createdAt", "updatedAt"]) {
		const at = candidate[key];
		if (typeof at === "number") candidate[key] = undoEpochShift(at);
	}
	// Earlier builds dated an undated entry from its first edit, or its move to another vault.
	const { createdAt, lastUsedAt } = candidate;
	if (typeof createdAt === "number" && typeof lastUsedAt === "number" && lastUsedAt < createdAt) {
		candidate.createdAt = lastUsedAt;
	}
	if (Array.isArray(candidate.passkeys)) {
		candidate.passkeys = candidate.passkeys.map((p: unknown) =>
			p && typeof p === "object" && "createdAt" in p && typeof p.createdAt === "number"
				? { ...p, createdAt: undoEpochShift(p.createdAt) }
				: p,
		);
	}
	// Tripwire for our own write/migration bugs (bytes are AES-GCM-authenticated). A type a newer
	// build made isn't one: it is kept whole, unvalidated.
	const known = typeof candidate.type === "string" && KNOWN_ENTRY_TYPES.has(candidate.type);
	if (known && !entryDataSchema.safeParse(candidate).success) {
		// WARNING: log shape only, never values: candidate holds decrypted secrets.
		const type = typeof candidate?.type === "string" ? candidate.type : "<missing>";
		const keys = Object.keys(candidate ?? {})
			.sort()
			.join(",");
		console.error(`[vault] decrypted entry has an unexpected shape (type=${type}, keys=${keys})`);
	}
	// candidate is validated by the schema tripwire above but deliberately returned even on a
	// mismatch (the bytes are AES-GCM-authenticated); Record<string, unknown> has no overlap with
	// EntryData's shape, so this is a genuine reinterpret, not a reducible cast.
	return candidate as unknown as EntryData;
}
