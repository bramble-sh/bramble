import type { EntryData } from "../../../../hooks/useVault";
import { type ImportResult, type PlacedAttachment, tallyByType } from "../../../../import";
import { type ImportSplit, splitAlreadyImported } from "../../../../vault/entry-identity";

/**
 * Setup's split of an export, against the empty vaults it makes. Each of the export's vaults
 * becomes a vault of its own, so a copy is only a copy within one: the same login in Personal and
 * in Work goes into both. An item in none of them goes with the first, as `plannedVaults` puts it.
 */
export function splitEachVault(result: ImportResult): ImportSplit {
	const groups = result.vaults?.map((v) => [...v.items]) ?? [];
	const grouped = new Set(groups.flat());
	const stray = result.imported.filter((e) => !grouped.has(e));
	if (groups[0]) groups[0].push(...stray);
	else groups.push(stray);
	const parts = groups.map((items) => splitAlreadyImported([], items));
	const fresh = new Set(parts.flatMap((p) => p.fresh));
	return {
		fresh: result.imported.filter((e) => fresh.has(e)),
		duplicates: parts.reduce((n, p) => n + p.duplicates, 0),
		likelyDuplicates: parts.flatMap((p) => p.likelyDuplicates),
		passwordDiffers: parts.reduce((n, p) => n + p.passwordDiffers, 0),
		sameAs: new Map(parts.flatMap((p) => [...p.sameAs])),
		resembles: new Map(parts.flatMap((p) => [...p.resembles])),
	};
}

/** The import as the user left it: without the export's vaults they left out, by their place in
 * `result.vaults`. A file for an entry the vault already holds stays: no vault left it out. */
export function keptVaults(
	result: ImportResult,
	attachments: PlacedAttachment[],
	left: ReadonlySet<number>,
): { result: ImportResult; attachments: PlacedAttachment[] } {
	if (!result.vaults || left.size === 0) return { result, attachments };
	const out = new Set(result.vaults.flatMap((v, i) => (left.has(i) ? v.items : [])));
	const imported = result.imported.filter((e) => !out.has(e));
	return {
		result: { ...result, imported, byType: tallyByType(imported) },
		attachments: attachments.filter((a) => !("item" in a.onto) || !out.has(a.onto.item)),
	};
}

/** A vault setup makes from an import: the export's name for it, if it had one, and what goes in. */
export interface PlannedVault {
	name?: string;
	items: EntryData[];
	attachments: PlacedAttachment[];
}

/**
 * The vaults setup makes from what the user kept: one for each of the export's vaults, one for an
 * export without vaults of its own, and none when nothing is kept. A tag the parser gave every
 * item to name its vault comes off, since the vault's own name says it now.
 */
export function plannedVaults(
	result: ImportResult,
	attachments: PlacedAttachment[],
): PlannedVault[] {
	if (result.imported.length === 0) return [];
	const kept = new Set(result.imported);
	const groups = (result.vaults ?? [])
		.map((v) => ({ ...v, items: v.items.filter((e) => kept.has(e)) }))
		.filter((v) => v.items.length > 0);
	if (groups.length === 0) return [{ items: result.imported, attachments }];
	// Every item is in one of the export's vaults; one that somehow isn't goes in the first.
	const grouped = new Set(groups.flatMap((v) => v.items));
	const stray = result.imported.filter((e) => !grouped.has(e));
	return groups.map((v, i) => {
		const mine = i === 0 ? [...v.items, ...stray] : v.items;
		const as = new Map(mine.map((e) => [e, v.tag ? withoutTag(e, v.tag) : e]));
		return {
			name: v.name,
			items: [...as.values()],
			attachments: attachments.flatMap((a) => {
				const item = "item" in a.onto ? as.get(a.onto.item) : undefined;
				return item ? [{ ...a, onto: { item } }] : [];
			}),
		};
	});
}

function withoutTag(entry: EntryData, tag: string): EntryData {
	if (!entry.tags?.includes(tag)) return entry;
	const tags = entry.tags.filter((t) => t !== tag);
	const { tags: _, ...rest } = entry;
	return (tags.length > 0 ? { ...rest, tags } : rest) as EntryData;
}
