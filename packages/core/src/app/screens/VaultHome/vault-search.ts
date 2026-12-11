// Pure filter + sort for the vault list; the test surface behind VaultHome.

import type { EntryType } from "../../../hooks/useVault";
import { z } from "../../../zod";

/** Type filter values; "all" disables the filter. */
const TYPE_FILTERS = ["all", "login", "card", "note", "ssh-key", "identity"] as const;
export type TypeFilter = (typeof TYPE_FILTERS)[number];

const SORT_KEYS = [
	"name-asc",
	"name-desc",
	"recent-activity",
	"recent-used",
	"recent-added",
	"recent-updated",
] as const;
export type SortKey = (typeof SORT_KEYS)[number];

export const isSortKey = (v: unknown): v is SortKey => SORT_KEYS.includes(v as SortKey);

/** The Overview cards as filters: every item, the logins at risk, or the strong ones. */
const HEALTH_FILTERS = ["all", "atRisk", "strong"] as const;
export type HealthFilter = (typeof HEALTH_FILTERS)[number];

/** The search/filter/sort state, mirrored in the route's search params. */
export interface VaultSearch {
	q: string;
	type: TypeFilter;
	sort: SortKey;
	/**
	 * Which side of the archive to list. The two sets are disjoint, not additive: false
	 * (the default) lists live entries only, true lists archived ones only. A view rather
	 * than an include-flag, so an archived entry can't be mistaken for a live one in a
	 * list the user searches and fills from.
	 */
	archived: boolean;
	/** Only entries with an attachment (#157). Names are sealed, so this is the whole of it. */
	attachments: boolean;
	/** Which Overview card is selected; "all" is Total Items. */
	health: HealthFilter;
	/** Only the logins sharing this login's password, by its entry id. Never the password. */
	samePassword?: string;
}

export const DEFAULT_SEARCH: VaultSearch = {
	q: "",
	type: "all",
	sort: "name-asc",
	archived: false,
	attachments: false,
	health: "all",
};

// Route search-param validator. All-optional (`.catch` drops garbage) so bad
// params fall back to DEFAULT_SEARCH (the sort to the remembered one, prefs.vaultSort) and
// `navigate({ to: "/vault" })` needs no search.
export const vaultSearchSchema = z.object({
	q: z.string().optional().catch(undefined),
	type: z.enum(TYPE_FILTERS).optional().catch(undefined),
	sort: z.enum(SORT_KEYS).optional().catch(undefined),
	archived: z.boolean().optional().catch(undefined),
	attachments: z.boolean().optional().catch(undefined),
	health: z.enum(HEALTH_FILTERS).optional().catch(undefined),
	samePassword: z.string().optional().catch(undefined),
});

/**
 * A login password's standing, worst first: in a known breach (while breach checks are on), used
 * by another live login, easy to guess, or none of those. Absent for other types, for a login with
 * neither password nor passkey, and for a password not scored yet.
 */
export type LoginHealth = "breached" | "reused" | "weak" | "strong";

/** The fields the search reads. A `VaultListItem` satisfies this. */
export interface SearchableEntry {
	id: string;
	name: string;
	type: EntryType;
	/** Pre-lowercased haystack (name, username, urls, notes, custom fields, ...). */
	searchText: string;
	/** `searchText` split by rank, best first: name, then username and the like, then notes. */
	searchTiers?: readonly string[];
	createdAt?: number;
	updatedAt?: number;
	lastUsedAt?: number;
	archived?: boolean;
	/** Lowercased tag keys, so the filter never re-derives them per keystroke. */
	tagKeys?: string[];
	/** Has at least one attachment. */
	hasFiles?: boolean;
	health?: LoginHealth;
	/** Shared by the live logins with the same password; absent when no other login has it. */
	reuseGroup?: number;
}

/** What the Overview's At Risk card counts and lists. */
export function isAtRisk(item: Pick<SearchableEntry, "health">): boolean {
	return item.health !== undefined && item.health !== "strong";
}

/** Split a raw query into lowercased tokens. */
export function queryTokens(q: string): string[] {
	return q.toLowerCase().split(/\s+/).filter(Boolean);
}

/** A query split into its free-text tokens and its `#tag` filters (both lowercased). */
export interface ParsedQuery {
	text: string[];
	tags: string[];
}

/**
 * Split a query into free text and `#tag` filters. A bare `#` is not a filter (the user
 * is mid-word), so it is dropped rather than matching every tag.
 */
export function parseQuery(q: string): ParsedQuery {
	const text: string[] = [];
	const tags: string[] = [];
	for (const token of queryTokens(q)) {
		if (!token.startsWith("#")) {
			text.push(token);
			continue;
		}
		const tag = token.replace(/^#+/, "");
		if (tag) tags.push(tag);
	}
	return { text, tags };
}

function byName(a: SearchableEntry, b: SearchableEntry): number {
	return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}

type Stamp = "lastUsedAt" | "createdAt" | "updatedAt";

type Dated = Pick<SearchableEntry, Stamp>;

/** The dates each sort goes by, latest first. A name sort has none: its rows show the last use. */
const SORT_STAMPS: Record<SortKey, readonly Stamp[]> = {
	"name-asc": ["lastUsedAt"],
	"name-desc": ["lastUsedAt"],
	"recent-activity": ["lastUsedAt", "createdAt", "updatedAt"],
	"recent-used": ["lastUsedAt"],
	"recent-added": ["createdAt"],
	"recent-updated": ["updatedAt"],
};

function latest(entry: Dated, sort: SortKey): number {
	return Math.max(...SORT_STAMPS[sort].map((k) => entry[k] ?? Number.NEGATIVE_INFINITY));
}

/** The time a row shows: the one its place in the list comes from. */
export function rowTime(entry: Dated, sort: SortKey): number | undefined {
	const at = latest(entry, sort);
	return Number.isFinite(at) ? at : undefined;
}

// Missing timestamps sort last; ties fall back to name A->Z for a stable order.
function compare(sort: SortKey, a: SearchableEntry, b: SearchableEntry): number {
	if (sort === "name-asc") return byName(a, b);
	if (sort === "name-desc") return byName(b, a);
	const av = latest(a, sort);
	const bv = latest(b, sort);
	return av !== bv ? bv - av : byName(a, b);
}

/**
 * The `#`-prefixed token the caret is sitting in, lowercased and without its `#`, or null
 * when the query does not end in one. Drives the search bar's tag suggestions: only the
 * LAST token counts, because that is the one still being typed.
 */
export function trailingTagFragment(q: string): string | null {
	if (/\s$/.test(q)) return null;
	const last = q.split(/\s+/).at(-1) ?? "";
	if (!last.startsWith("#")) return null;
	return last.replace(/^#+/, "").toLowerCase();
}

/**
 * Replace the trailing `#fragment` with `#tag` and leave a trailing space, so picking a
 * suggestion lands the user ready to type the next term rather than inside the one they
 * just completed.
 */
export function completeTagFragment(q: string, tag: string): string {
	// Split KEEPING the separators, so the rest of the query survives verbatim rather
	// than being re-joined with whitespace the user didn't type.
	const parts = q.split(/(\s+)/);
	let last = -1;
	for (let i = parts.length - 1; i >= 0; i--) {
		if ((parts[i] ?? "").trim().length > 0) {
			last = i;
			break;
		}
	}
	if (last === -1) return `#${tag} `;
	parts[last] = `#${tag}`;
	return `${parts.join("")} `;
}

/**
 * Filter by archive side + type + every query token, then sort; `matchedIds` float to
 * the top. Pure.
 *
 * `#tag` tokens filter on tags and nothing else, so `#work github` means "tagged work
 * AND matching github" rather than searching for the literal text "#work". Tag matching
 * is by PREFIX: `#wo` matches `work` while the user is still typing, the way the text
 * side already matches on substring, and the search bar's suggestions make the exact
 * form one tap away.
 */
export function filterAndSortEntries<T extends SearchableEntry>(
	items: T[],
	search: VaultSearch,
	matchedIds?: ReadonlySet<string>,
): T[] {
	const { text, tags } = parseQuery(search.q);
	const anchor = search.samePassword;
	const group = anchor === undefined ? undefined : items.find((i) => i.id === anchor)?.reuseGroup;
	const filtered = items.filter((item) => {
		// The archive side is a hard gate, ahead of the query: searching the live vault must
		// never surface an archived entry, however well it matches.
		if ((item.archived ?? false) !== search.archived) return false;
		if (search.type !== "all" && item.type !== search.type) return false;
		if (search.attachments && !item.hasFiles) return false;
		// The same tests the Overview counts with, so a card lists exactly what it counted.
		if (search.health === "atRisk" && !isAtRisk(item)) return false;
		if (search.health === "strong" && item.health !== "strong") return false;
		// The login itself stays listed, so a group its password change broke up isn't an empty list.
		if (
			anchor !== undefined &&
			item.id !== anchor &&
			(group === undefined || item.reuseGroup !== group)
		)
			return false;
		// Every tag token must match some tag, as with text tokens: two of them narrow.
		const keys = item.tagKeys;
		if (tags.length > 0 && !tags.every((t) => keys?.some((k) => k.startsWith(t)))) return false;
		return text.every((tok) => item.searchText.includes(tok));
	});
	const tiers = new Map(filtered.map((item) => [item.id, matchTier(item, text)]));
	const tier = (i: SearchableEntry) => tiers.get(i.id) ?? 0;
	const matched = (i: SearchableEntry) => (matchedIds?.has(i.id) ? 0 : 1);
	return filtered.sort(
		(a, b) => tier(a) - tier(b) || matched(a) - matched(b) || compare(search.sort, a, b),
	);
}

/** How well an item matches, 0 best: the weakest tier any word is found in. 0 with no words. */
function matchTier(item: SearchableEntry, words: string[]): number {
	const tiers = item.searchTiers;
	if (!tiers || words.length === 0) return 0;
	return Math.max(
		...words.map((word) => {
			const at = tiers.findIndex((t) => t.includes(word));
			return at === -1 ? tiers.length : at;
		}),
	);
}
