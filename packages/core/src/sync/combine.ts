// Combining sibling versions of one entry part by part. See docs/sync-conflicts.md, Phase B.
//
// The output is a wire protocol: two builds that combine the same inputs must write the same
// version, so any change to parts, normalization or the list rules bumps COMBINE_RULES_VERSION
// (combine.golden.test.ts pins the output of the current one).

import { iconRank } from "../entry-icons/saved";
import type { CustomField, Entry, EntryData } from "../hooks/useVault";
import { combineUsedMarks } from "../vault/custom-fields";
import { normalizeEntryData } from "../vault/entry-normalize";
import {
	effectivePartStamps,
	fieldsOfPart,
	ITEM_LISTS,
	type ItemAdds,
	itemsOf,
	joinAdds,
	type PartStamps,
	partsEqual,
	partsOf,
	storeAdds,
	URL_ORDER,
} from "../vault/parts";
import { withSupersededPasswords } from "../vault/password-changelog";
import type { EncryptedEntry } from "../vault-format";
import {
	type Causal,
	causalKey,
	inHistory,
	joinCausal,
	MERGE_WRITER_PREFIX,
	type Versioned,
} from "./causal";
import type { EntriesPayload } from "./entries-payload";
import { compareHlc, type Hlc } from "./hlc";
import { mergeEntriesPayload } from "./vault-merge";

/** Whether combining runs (release B2). Off, siblings stay a conflict, as in Phase A. */
export const COMBINE_CONCURRENT_EDITS = true;
/** The combine rules' version; a newer one's result descends from an older one's. 2: an icon
 *  changed on both sides never conflicts (chooseIcon). 3: custom fields that differ only in which
 *  recovery codes are marked used combine (combineUsedMarks). 4: accepted risks changed on both
 *  sides never conflict (chooseLater). 5: a remembered strength score is not a part. 6: a login's
 *  websites keep the order they were last put in (urlOrder), and an item devices added apart keeps
 *  every add (standingAdds). */
export const COMBINE_RULES_VERSION = 6;

/** One version of an entry, sealed and decrypted. */
export interface Sibling {
	envelope: EncryptedEntry;
	data: EntryData;
}

/** A combined version: what to seal, its stamp and history, and the versions it replaces. */
export interface Combined {
	data: EntryData;
	hlc: Hlc;
	causal: Causal;
	replaces: EncryptedEntry[];
}

/**
 * Whether `other` has seen `stamp`, which `holder` carries. A stamp the holder records through its
 * vv (a write that carried a history) only counts as seen through the other's vv: a floor is an
 * older build's guess and may stand in for older builds' events, never for a newer build's change.
 * `stripped` is a newer build's version an old relay dropped the vv from: all its stamps count as
 * tracked, since which ones were can't be told any more.
 */
export function seenBy(stamp: Hlc, holder: Versioned, other: Versioned, stripped = false): boolean {
	const tracked = holder.vv?.[stamp.node];
	if (stripped || (tracked && compareHlc(stamp, tracked) <= 0)) {
		const seen = other.vv?.[stamp.node];
		return seen !== undefined && compareHlc(stamp, seen) <= 0;
	}
	return inHistory(stamp.node, stamp, other);
}

interface Side {
	data: Record<string, unknown>;
	version: Versioned;
	stale: boolean;
	parts: PartStamps;
	/** When a login's websites were last put in order. */
	order: Hlc | undefined;
	items: ItemAdds;
}

function sideOf(s: Sibling): Side {
	const eff = effectivePartStamps(s.data, s.envelope);
	return {
		data: s.data as unknown as Record<string, unknown>,
		version: s.envelope,
		stale: eff.stale,
		parts: eff.parts,
		order: eff.order,
		items: eff.items,
	};
}

/** Whether `to` has seen `stamp`, which `from` carries. */
const seen = (stamp: Hlc, from: Side, to: Side) =>
	seenBy(stamp, from.version, to.version, !from.stale && !from.version.vv);

/** A part's stamp on a side; undefined means the part was never touched there. */
const partStamp = (side: Side, part: string): Hlc | undefined =>
	side.stale ? side.version.hlc : side.parts[part];

const later = (x: Hlc, y: Hlc) => (compareHlc(x, y) >= 0 ? x : y);

/** Which side's value a part takes, or a conflict when both changed it. `a` is the higher stamp. */
function choosePart(a: Side, b: Side, part: string, va: unknown, vb: unknown): "a" | "b" | null {
	const sa = partStamp(a, part);
	const sb = partStamp(b, part);
	if (partsEqual(va, vb)) return !sa || (sb && compareHlc(sb, sa) > 0) ? "b" : "a";
	// No stamp means never set, unless that side saw the other's change and still lacks the
	// value: then it cleared it (an older build's clear records no stamp).
	if (!sa) return sb && seen(sb, b, a) ? "a" : "b";
	if (!sb) return seen(sa, a, b) ? "b" : "a";
	const aSeen = seen(sa, a, b);
	const bSeen = seen(sb, b, a);
	if (aSeen && !bSeen) return "b";
	if (bSeen && !aSeen) return "a";
	// Neither saw the other's change, or both did and still differ: not ours to pick.
	return null;
}

/** An icon both sides changed: the user's choice beats an automatic one or none, else the later
 *  change wins. Never a conflict, which would be far too loud for an icon (docs/entry-icons.md). */
function chooseIcon(a: Side, b: Side): "a" | "b" {
	const rank = iconRank(a.data.icon) - iconRank(b.data.icon);
	if (rank !== 0) return rank > 0 ? "a" : "b";
	const sa = partStamp(a, "icon");
	const sb = partStamp(b, "icon");
	return !sb || (sa && compareHlc(sa, sb) >= 0) ? "a" : "b";
}

/** A part both sides changed that is never worth a conflict: the later change wins. Accepted
 *  risks (docs/accept-risk.md): a decision about warnings, not content anyone would compare. */
function chooseLater(a: Side, b: Side, part: string): "a" | "b" {
	const sa = partStamp(a, part);
	const sb = partStamp(b, part);
	return !sb || (sa && compareHlc(sa, sb) >= 0) ? "a" : "b";
}

/** Whose order a login's websites take: a reorder the other side never saw wins, the later of two.
 *  Never a conflict. With neither, the higher stamp's. */
function urlOrder(a: Side, b: Side): { from: Side; stamp: Hlc | undefined } {
	const sa = a.order;
	const sb = b.order;
	const bIsNews = sb && !seen(sb, b, a);
	const aIsNews = sa && !seen(sa, a, b);
	const from = bIsNews && (!aIsNews || compareHlc(sb, sa) > 0) ? b : a;
	return { from, stamp: sa && sb ? later(sa, sb) : (sa ?? sb) };
}

/**
 * The adds of an item that still stand: those both sides have, and those the other never saw. A
 * side that saw an add and lacks it removed it. None left means the item goes.
 */
function standingAdds(a: Side, b: Side, sa: readonly Hlc[], sb: readonly Hlc[]): Hlc[] {
	const has = (adds: readonly Hlc[], s: Hlc) => adds.some((o) => compareHlc(o, s) === 0);
	// A stale side has only its own claim, which yields to the adds it has seen.
	const real = (side: Side, own: readonly Hlc[], other: Side, theirs: readonly Hlc[]) => {
		const known = side.stale && own.length > 0 ? theirs.filter((s) => seen(s, other, side)) : [];
		return known.length > 0 ? known : own;
	};
	const ra = real(a, sa, b, sb);
	const rb = real(b, sb, a, sa);
	return joinAdds(
		ra.filter((s) => has(rb, s) || !seen(s, a, b)),
		rb.filter((s) => has(ra, s) || !seen(s, b, a)),
	);
}

/** Whether every item of every list has its own key; two under one key can't combine safely. */
const listsIntact = (data: EntryData) =>
	ITEM_LISTS.every((list) => {
		const items = (data as unknown as Record<string, unknown>)[list];
		return !Array.isArray(items) || itemsOf(data, list).size === items.length;
	});

/** Combine two sides, `a` the higher stamp, or null when they conflict. */
function combinePair(a: Side, b: Side): Side | null {
	if (a.data.type !== b.data.type) return null;
	// Neither carries part stamps, only claims: nothing to combine by.
	if (a.stale && b.stale) return null;
	if (
		!listsIntact(a.data as unknown as EntryData) ||
		!listsIntact(b.data as unknown as EntryData)
	) {
		return null;
	}
	const type = String(a.data.type);
	const aParts = partsOf(a.data as unknown as EntryData);
	const bParts = partsOf(b.data as unknown as EntryData);
	const names = new Set([
		...aParts.keys(),
		...bParts.keys(),
		...Object.keys(a.parts),
		...Object.keys(b.parts),
	]);
	const out: Record<string, unknown> = { ...a.data };
	const parts: PartStamps = {};
	let credentialFrom = a;
	for (const name of [...names].sort()) {
		const pick =
			choosePart(a, b, name, aParts.get(name), bParts.get(name)) ??
			(name === "icon"
				? chooseIcon(a, b)
				: name === "riskAccepted"
					? chooseLater(a, b, name)
					: null);
		if (!pick && name === "customFields") {
			const marked = combineUsedMarks(
				a.data.customFields as CustomField[] | undefined,
				b.data.customFields as CustomField[] | undefined,
			);
			if (!marked) return null;
			out.customFields = marked;
			parts[name] = later(partStamp(a, name) as Hlc, partStamp(b, name) as Hlc);
			continue;
		}
		if (!pick) return null;
		const from = pick === "a" ? a : b;
		if (name === "credential") credentialFrom = from;
		for (const field of fieldsOfPart(type, name)) {
			if (from.data[field] === undefined) delete out[field];
			else out[field] = from.data[field];
		}
		const stamp = partStamp(from, name);
		if (stamp) parts[name] = stamp;
	}
	const order = urlOrder(a, b);
	const items = {} as ItemAdds;
	for (const list of ITEM_LISTS) {
		const aItems = itemsOf(a.data as unknown as EntryData, list);
		const bItems = itemsOf(b.data as unknown as EntryData, list);
		const kept: [string, unknown, readonly Hlc[]][] = [];
		for (const [key, item] of new Map([...bItems, ...aItems])) {
			const sa = a.items[list].get(key) ?? [];
			const sb = b.items[list].get(key) ?? [];
			const adds = standingAdds(a, b, sa, sb);
			const both = sa.length > 0 && sb.length > 0;
			if (adds.length === 0 && !both) continue;
			// Only on an older build's side: can't be told from one the other side removed.
			if (!both && (sa.length > 0 ? a : b).stale) return null;
			// On both: kept once, as the higher stamp has it.
			kept.push([key, item, adds.length > 0 ? adds : joinAdds(sa, sb)]);
		}
		const [lead, rest] = list === "urls" && order.from === b ? [bItems, aItems] : [aItems, bItems];
		const place = new Map([...new Set([...lead.keys(), ...rest.keys()])].map((key, i) => [key, i]));
		kept.sort(([x], [y]) => (place.get(x) as number) - (place.get(y) as number));
		items[list] = new Map(kept.map(([key, , adds]) => [key, adds]));
		if (kept.length > 0) out[list] = kept.map(([, item]) => item);
		// A login's URL list is required, so it stays when empty.
		else if (list === "urls" && type === "login") out[list] = [];
		else delete out[list];
	}
	const min = (x: unknown, y: unknown) =>
		typeof x === "number" && typeof y === "number" ? Math.min(x, y) : (x ?? y);
	const max = (x: unknown, y: unknown) =>
		typeof x === "number" && typeof y === "number" ? Math.max(x, y) : (x ?? y);
	out.createdAt = min(a.data.createdAt, b.data.createdAt);
	out.updatedAt = max(a.data.updatedAt, b.data.updatedAt);
	out.lastUsedAt = max(a.data.lastUsedAt, b.data.lastUsedAt);
	for (const k of ["createdAt", "updatedAt", "lastUsedAt"]) if (out[k] === undefined) delete out[k];
	if (type === "login") {
		if (credentialFrom.data.breach === undefined) delete out.breach;
		else out.breach = credentialFrom.data.breach;
	}
	const join = joinCausal([a.version, b.version]);
	return {
		data: out,
		version: { hlc: later(a.version.hlc, b.version.hlc), ...join },
		stale: false,
		parts,
		order: order.stamp,
		items,
	};
}

/** The synthetic writer and node of a combined version: unique to the exact set it replaces. */
async function mergeNode(inputs: readonly Sibling[]): Promise<string> {
	const text = inputs
		.map((s) => causalKey(s.envelope))
		.sort()
		.join("\n");
	const digest = new Uint8Array(
		await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
	);
	const b64 = btoa(String.fromCharCode(...digest.slice(0, 16)));
	return `${MERGE_WRITER_PREFIX}${b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * Combine sibling versions of one entry: fold them highest stamp first, leaving out any that
 * conflict with the running result. Null when fewer than two fold. A pure function of its inputs
 * (and the rules version), so every device that combines the same set writes the same version.
 */
export async function combineSiblings(
	siblings: readonly Sibling[],
	rulesVersion: number = COMBINE_RULES_VERSION,
): Promise<Combined | null> {
	const sorted = [...siblings].sort((x, y) => compareHlc(y.envelope.hlc, x.envelope.hlc));
	const [first, ...rest] = sorted;
	if (!first) return null;
	let acc = sideOf(first);
	const folded: Sibling[] = [first];
	for (const next of rest) {
		const combined = combinePair(acc, sideOf(next));
		if (!combined) continue;
		acc = combined;
		folded.push(next);
	}
	if (folded.length < 2) return null;
	const top = first.envelope.hlc;
	const hlc: Hlc = {
		wall: top.wall,
		counter: top.counter + rulesVersion,
		node: await mergeNode(folded),
	};
	const join = joinCausal(folded.map((s) => s.envelope));
	const causal: Causal = {
		vv: { ...join.vv, [hlc.node]: hlc },
		...(join.floor ? { floor: join.floor } : {}),
	};
	const { also, itemStamps } = storeAdds(acc.items);
	const { id: _id, ...data } = withSupersededPasswords(
		{
			...acc.data,
			partStamps: { ...acc.parts, ...(acc.order ? { [URL_ORDER]: acc.order } : {}), ...also },
			itemStamps,
			partStampsAt: hlc,
		} as unknown as Entry,
		folded.map((s) => s.data),
		// When the password that won replaced them, not when the versions were combined.
		(acc.parts.credential ?? hlc).wall,
	);
	return { data: data as EntryData, hlc, causal, replaces: folded.map((s) => s.envelope) };
}

/** What combining needs from the crypto host: open sealed entries, seal a new one. */
export interface CombineCrypto {
	decryptEntries(
		ps: { ciphertext: string; iv: string; wrappedDek: string; dekIv: string }[],
	): Promise<(string | null)[]>;
	encryptEntry(
		json: string,
	): Promise<{ ciphertext: string; iv: string; wrappedDek: string; dekIv: string }>;
}

/**
 * Combine every entry's siblings in a payload, or only those of `only`. Only ids with siblings are
 * opened, so a payload without conflicts costs nothing. Returns the payload with each combined
 * version merged in (it prunes what it replaces) and the stamps written, for the clock to witness.
 */
export async function combinePayload(
	payload: EntriesPayload,
	crypto: CombineCrypto,
	only?: ReadonlySet<string>,
): Promise<{ payload: EntriesPayload; stamps: Hlc[] }> {
	const ids = [...new Set((payload.conflicts ?? []).map((e) => e.id))].filter(
		(id) => !only || only.has(id),
	);
	const sealed: EncryptedEntry[] = [];
	for (const id of ids) {
		// One entry that won't combine leaves its siblings as they are, not the others'.
		try {
			const one = await combineOne(payload, id, crypto);
			if (one) sealed.push(one);
		} catch (e) {
			console.warn("[sync] couldn't combine an entry's versions; keeping them as they are:", e);
		}
	}
	if (sealed.length === 0) return { payload, stamps: [] };
	return {
		payload: mergeEntriesPayload(payload, { entries: sealed, tombstones: [] }),
		stamps: sealed.map((e) => e.hlc),
	};
}

/** One id's siblings combined and sealed, or null when they don't combine. */
async function combineOne(
	payload: EntriesPayload,
	id: string,
	crypto: CombineCrypto,
): Promise<EncryptedEntry | null> {
	const envelopes = [
		...payload.entries.filter((e) => e.id === id),
		...(payload.conflicts ?? []).filter((e) => e.id === id),
	];
	const plaintexts = await crypto.decryptEntries(
		envelopes.map(({ ciphertext, iv, wrappedDek, dekIv }) => ({
			ciphertext,
			iv,
			wrappedDek,
			dekIv,
		})),
	);
	const siblings = envelopes.flatMap((envelope, i) => {
		const plaintext = plaintexts[i];
		if (plaintext == null) return [];
		try {
			return [{ envelope, data: normalizeEntryData(JSON.parse(plaintext)) }];
		} catch {
			return [];
		}
	});
	const combined = await combineSiblings(siblings);
	if (!combined) return null;
	const json = JSON.stringify(combined.data);
	const enc = await crypto.encryptEntry(json);
	// It replaces readable versions, so it must open again under this vault's key first.
	const [reopened] = await crypto.decryptEntries([enc]);
	if (reopened !== json) {
		console.warn("[sync] a combined version didn't open again; keeping the versions it combined");
		return null;
	}
	return { id, ...enc, hlc: combined.hlc, ...combined.causal };
}
