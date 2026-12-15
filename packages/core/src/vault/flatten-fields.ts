// An entry of a type a newer build made, as label/value pairs, so an export that can't name its
// fields still carries them. See docs/identities.md, "Rolling out without breaking older apps".

import type { EntryData } from "../hooks/useVault";
import { PART_STAMP_FIELDS } from "./parts";

/** Fields every type has, or the vault keeps for itself: never a newer type's own. */
const BASE_FIELDS = new Set<string>([
	"id",
	"type",
	"name",
	"notes",
	"tags",
	"customFields",
	"icon",
	"createdAt",
	"updatedAt",
	"lastUsedAt",
	"archivedAt",
	...PART_STAMP_FIELDS,
]);

function text(value: unknown): string | null {
	if (value === undefined || value === null || value === "") return null;
	if (typeof value === "string") return value;
	if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
		return value.length > 0 ? value.join("\n") : null;
	}
	return JSON.stringify(value);
}

/** A newer type's own fields, nested objects flattened one level as `address.city`. */
export function flattenUnknownFields(e: EntryData): { key: string; value: string }[] {
	const out: { key: string; value: string }[] = [];
	for (const [key, value] of Object.entries(e)) {
		if (BASE_FIELDS.has(key)) continue;
		const nested = value !== null && typeof value === "object" && !Array.isArray(value);
		const pairs = nested
			? Object.entries(value).map(([sub, v]) => [`${key}.${sub}`, v])
			: [[key, value]];
		for (const [label, v] of pairs) {
			const t = text(v);
			if (t !== null) out.push({ key: label as string, value: t });
		}
	}
	return out;
}
