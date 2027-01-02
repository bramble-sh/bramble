// The parts of an entry that combine independently, and the stamps that say which write last
// changed each one. See docs/sync-conflicts.md, Phase B.
//
// This module is the ONLY writer of `partStamps`, `itemStamps` and `partStampsAt`: every write
// routes its new entry through `withPartStamps`, which derives them from the version it replaces
// and discards whatever the caller supplied, the way password-changelog.ts owns its field.

import type { Entry, EntryData } from "../hooks/useVault";
import type { Versioned } from "../sync/causal";
import { compareHlc, type Hlc } from "../sync/hlc";
import { normalizeEntryData } from "./entry-normalize";

export type ItemList = "urls" | "tags" | "passkeys";
export type PartStamps = Record<string, Hlc>;
export type ItemStamps = Partial<Record<ItemList, Record<string, Hlc>>>;
/** Item key -> the stamps of every write that added it and still stands, latest first. More than
 *  one when devices added it apart. */
export type ItemAdds = Record<ItemList, Map<string, readonly Hlc[]>>;

export const ITEM_LISTS: readonly ItemList[] = ["urls", "tags", "passkeys"];

/** The fields this module writes: vault bookkeeping, never content. */
export const PART_STAMP_FIELDS = ["partStamps", "itemStamps", "partStampsAt"] as const;

/** Fields that change together, so a combine never pairs one side's with the other's. */
const GROUPS: Record<string, Record<string, readonly string[]>> = {
	login: { credential: ["username", "password", "totp"] },
	card: { card: ["cardholderName", "number", "brand", "expMonth", "expYear", "cvv"] },
	"ssh-key": { key: ["publicKey", "privateKey", "passphrase", "keyType"] },
};

/** Derived, per-device or bookkeeping fields: never a part. */
const NOT_PARTS = new Set<string>([
	"id",
	"type",
	"createdAt",
	"updatedAt",
	"lastUsedAt",
	"breach",
	"strength",
	"passwordChangelog",
	...PART_STAMP_FIELDS,
	...ITEM_LISTS,
]);

/** The stamp, among `partStamps`, of the write that last changed the order of a login's websites.
 *  It has no value of its own, so builds before combine rules version 6 carry it untouched. */
export const URL_ORDER = "order:urls";

/** Names, among `partStamps`, the stamp of a further add of an item, by who made it (one a writer:
 *  who saw their later add saw the earlier). `itemStamps` has room for the latest add only. Like
 *  URL_ORDER it has no value of its own, so older builds carry it. */
const ALSO_ADDED = "added:";
const alsoAdded = (list: ItemList, key: string, node: string) =>
	`${ALSO_ADDED}${JSON.stringify([list, key, node])}`;

/** Whether a `partStamps` name is bookkeeping about a list, never a part. */
const isListStamp = (name: string) => name === URL_ORDER || name.startsWith(ALSO_ADDED);

/** The stamps of `lists` as one, each once, latest first. */
export function joinAdds(...lists: (readonly Hlc[])[]): Hlc[] {
	const out: Hlc[] = [];
	for (const s of lists.flat()) if (!out.some((o) => compareHlc(o, s) === 0)) out.push(s);
	return out.sort((x, y) => compareHlc(y, x));
}

/** How a version stores its items' adds: the latest in `itemStamps`, the others in `partStamps`. */
export function storeAdds(items: Partial<ItemAdds>): { also: PartStamps; itemStamps: ItemStamps } {
	const also: PartStamps = {};
	const itemStamps: ItemStamps = {};
	for (const list of ITEM_LISTS) {
		const latest: [string, Hlc][] = [];
		for (const [key, [first, ...rest]] of items[list] ?? []) {
			if (!first) continue;
			latest.push([key, first]);
			// Oldest first, so a writer's latest is the one that stays.
			for (const s of rest.reverse()) also[alsoAdded(list, key, s.node)] = s;
		}
		if (latest.length > 0) itemStamps[list] = Object.fromEntries(latest);
	}
	return { also, itemStamps };
}

/** Whether `next` is more than `prev` with items removed and new ones added at the end. */
function reordered(prev: EntryData, next: EntryData): boolean {
	const before = itemsOf(prev, "urls");
	const items = itemsOf(next, "urls");
	const after = [...items.keys()];
	const kept = [...before.keys()].filter((k) => items.has(k));
	const expected = [...kept, ...after.filter((k) => !before.has(k))];
	return expected.some((k, i) => k !== after[i]);
}

/** The part name of a field named like one of its type's groups, so it can't take its place. */
const FIELD_PART = "field:";

/** The fields a part covers: a group's fields, or the field the part is named after. */
export function fieldsOfPart(type: string, part: string): readonly string[] {
	if (part.startsWith(FIELD_PART)) return [part.slice(FIELD_PART.length)];
	return GROUPS[type]?.[part] ?? [part];
}

/** `""`, `[]` and `undefined` are the same value; objects drop keys that normalize away. */
function normalize(value: unknown): unknown {
	if (value === undefined || value === null || value === "") return undefined;
	if (Array.isArray(value)) return value.length === 0 ? undefined : value.map(normalize);
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const v = normalize((value as Record<string, unknown>)[key]);
			if (v !== undefined) out[key] = v;
		}
		return Object.keys(out).length === 0 ? undefined : out;
	}
	return value;
}

export function partsEqual(a: unknown, b: unknown): boolean {
	return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

/** Whether an edit changed anything the user can set, not only what the app keeps beside it. */
export function contentChanged(prev: EntryData, next: EntryData): boolean {
	const content = (data: EntryData) => ({
		parts: Object.fromEntries(partsOf(data)),
		lists: ITEM_LISTS.map((list) => (data as unknown as Record<string, unknown>)[list]),
	});
	return !partsEqual(content(prev), content(next));
}

/** Part name -> normalized value. Grouped fields are one part; every other field is its own. */
export function partsOf(data: EntryData): Map<string, unknown> {
	const record = data as unknown as Record<string, unknown>;
	const groups = GROUPS[data.type] ?? {};
	const grouped = new Set(Object.values(groups).flat());
	const parts = new Map<string, unknown>();
	for (const [name, fields] of Object.entries(groups)) {
		parts.set(name, normalize(Object.fromEntries(fields.map((f) => [f, record[f]]))));
	}
	for (const key of Object.keys(record)) {
		if (NOT_PARTS.has(key) || grouped.has(key)) continue;
		parts.set(key in groups ? `${FIELD_PART}${key}` : key, normalize(record[key]));
	}
	return parts;
}

/**
 * Item key -> item, for a list that combines item by item. Keys are stored and compared across
 * devices, so a tag's is case-folded without the locale `tagKey` uses for display.
 */
export function itemsOf(data: EntryData, list: ItemList): Map<string, unknown> {
	const items = (data as unknown as Record<string, unknown>)[list];
	if (!Array.isArray(items)) return new Map();
	if (list === "tags") return new Map(items.map((t: string) => [t.trim().toLowerCase(), t]));
	if (list === "passkeys") {
		return new Map(items.map((p: { credentialId: string }) => [p.credentialId, p]));
	}
	return new Map(items.map((u: string) => [u, u]));
}

/** Every item's adds. One without a stamp was added by the version itself, at `own`. */
function addsOf(data: EntryData, own: Hlc, stale = false): ItemAdds {
	const also = new Map<string, Hlc[]>();
	for (const [name, stamp] of stale ? [] : Object.entries(data.partStamps ?? {})) {
		if (!name.startsWith(ALSO_ADDED)) continue;
		const item = name.slice(ALSO_ADDED.length, name.lastIndexOf(","));
		also.set(item, [...(also.get(item) ?? []), stamp]);
	}
	const items = {} as ItemAdds;
	for (const list of ITEM_LISTS) {
		const known = new Map(stale ? [] : Object.entries(data.itemStamps?.[list] ?? {}));
		items[list] = new Map(
			[...itemsOf(data, list).keys()].map((key) => [
				key,
				joinAdds([known.get(key) ?? own], also.get(JSON.stringify([list, key]).slice(0, -1)) ?? []),
			]),
		);
	}
	return items;
}

/**
 * The stamps a version's parts and items carry. A version whose `partStampsAt` isn't its own stamp
 * was rewritten by a build that doesn't keep part stamps, so everything in it counts as changed
 * at its own stamp (`stale`).
 */
export function effectivePartStamps(
	data: EntryData,
	version: Versioned,
): { stale: boolean; parts: PartStamps; order?: Hlc; items: ItemAdds } {
	const stale = !data.partStampsAt || compareHlc(data.partStampsAt, version.hlc) !== 0;
	const grouped = new Set(Object.values(GROUPS[data.type] ?? {}).flat());
	const parts: PartStamps = {};
	if (!stale) {
		for (const [name, stamp] of Object.entries(data.partStamps ?? {})) {
			if (!grouped.has(name) && !isListStamp(name)) parts[name] = stamp;
		}
	}
	// A stamp left out is the version's own (withPartStamps stores only older ones and clears).
	for (const name of partsOf(data).keys()) {
		if (stale || !parts[name]) parts[name] = version.hlc;
	}
	const order = stale ? undefined : data.partStamps?.[URL_ORDER];
	return { stale, parts, ...(order ? { order } : {}), items: addsOf(data, version.hlc, stale) };
}

/**
 * Stamp a new entry's parts and items against the version it replaces: unchanged parts keep their
 * stamp, changed ones (cleared included) take `hlc`, new items take `hlc`, removed items go. A
 * change to the order of the websites takes `hlc` too, under URL_ORDER.
 *
 * A resolution also replaces the versions the user chose against (`superseded`): wherever one of
 * them disagrees, the kept value is a choice made at `hlc`, so it takes `hlc` too. Keeping the old
 * stamp would let a later combine with an edit of a dropped version bring its value back. An item
 * they all have keeps every add of it any of them knew.
 */
export function withPartStamps(
	next: Entry,
	prev: { data: EntryData; version: Versioned } | undefined,
	hlc: Hlc,
	superseded: readonly EntryData[] = [],
): Entry {
	const nextParts = partsOf(next);
	const before = prev ? effectivePartStamps(prev.data, prev.version) : undefined;
	const prevParts = prev ? partsOf(prev.data) : new Map<string, unknown>();
	const otherParts = superseded.map(partsOf);
	const partStamps: PartStamps = {};
	const names = new Set([
		...nextParts.keys(),
		...prevParts.keys(),
		...Object.keys(before?.parts ?? {}),
		...otherParts.flatMap((parts) => [...parts.keys()]),
	]);
	// Only stamps older than `hlc` are stored, plus clears: a present part or item without one is
	// read back as changed at the version's own stamp (effectivePartStamps).
	for (const name of names) {
		const stamp = before?.parts[name];
		const value = nextParts.get(name);
		const chosen = otherParts.some((parts) => !partsEqual(parts.get(name), value));
		if (stamp && !chosen && partsEqual(prevParts.get(name), value)) {
			if (value === undefined || compareHlc(stamp, hlc) !== 0) partStamps[name] = stamp;
		} else if (value === undefined && (stamp || chosen)) partStamps[name] = hlc;
	}
	if (before?.order) partStamps[URL_ORDER] = before.order;
	const replaced = [...(prev ? [prev.data] : []), ...superseded];
	if (replaced.some((data) => reordered(data, next))) partStamps[URL_ORDER] = hlc;
	// One an older build left as it found it still names the stamp of the version that wrote it.
	const others = superseded.map((data) => addsOf(data, data.partStampsAt ?? hlc));
	const kept: Partial<ItemAdds> = {};
	for (const list of ITEM_LISTS) {
		const items = new Map<string, readonly Hlc[]>();
		for (const k of itemsOf(next, list).keys()) {
			const adds = before?.items[list].get(k);
			const theirs = others.map((o) => o[list].get(k));
			if (!adds || theirs.includes(undefined)) continue;
			const all = joinAdds(adds, ...theirs.map((t) => t ?? []));
			if (all.every((s) => compareHlc(s, hlc) !== 0)) items.set(k, all);
		}
		kept[list] = items;
	}
	const { also, itemStamps } = storeAdds(kept);
	Object.assign(partStamps, also);
	const { partStamps: _p, itemStamps: _i, ...rest } = next;
	return {
		...rest,
		...(Object.keys(partStamps).length > 0 ? { partStamps } : {}),
		...(Object.keys(itemStamps).length > 0 ? { itemStamps } : {}),
		partStampsAt: hlc,
	} as Entry;
}

/**
 * The JSON to seal for a write made outside EntryMutations (the extension background): the entry
 * with its parts stamped against the version it replaces, without its id.
 */
export function stampedPlaintext(
	id: string,
	next: EntryData,
	prev: { data: EntryData; version: Versioned } | undefined,
	hlc: Hlc,
): string {
	// Raw plaintext from an old build can lack `type`; parts are grouped by it.
	const normalize = (d: EntryData) => normalizeEntryData(d as unknown as Record<string, unknown>);
	const { id: _id, ...data } = withPartStamps(
		{ ...normalize(next), id } as Entry,
		prev && { data: normalize(prev.data), version: prev.version },
		hlc,
	);
	return JSON.stringify(data);
}
