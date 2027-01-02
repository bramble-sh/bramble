import type { PendingAssociation } from "../adapters/shell";
import type { Entry, EntryData, LoginEntry } from "../hooks/useVault";
import { appCertFromUri, appIdFromUri, extractHostname } from "./autofill-index";
import { explicitUriMatch } from "./uri-match";

const NON_HOST_OFFERABLE_MATCHES = new Set(["exact", "startsWith", "regex", "never"]);

export interface AssociationUpdate {
	entryId: string;
	data: EntryData;
	added: string[];
	entryName: string;
	/** The friendly name to surface in the toast; falls back to the url. */
	label: string;
}

function targetKey(url: string): string {
	const s = url.trim().toLowerCase();
	const app = appIdFromUri(s);
	if (app) return `app:${app.toLowerCase()}`;
	const host = extractHostname(s).toLowerCase();
	return host ? `web:${host}` : `raw:${s}`;
}

interface Target {
	key: string;
	cert: string;
}

const targetOf = (url: string): Target => ({ key: targetKey(url), cert: appCertFromUri(url) });

/** Two builds of one app are two targets, but a link that names no certificate stands for them all. */
function sameTarget(a: Target, b: Target): boolean {
	return a.key === b.key && (a.cert === "" || b.cert === "" || a.cert === b.cert);
}

export function planAssociationUpdates(
	entries: Entry[],
	activeVaultId: string | null | undefined,
	pending: PendingAssociation[],
): AssociationUpdate[] {
	if (pending.length === 0) return [];
	const scope = activeVaultId ?? "";
	const byId = new Map(entries.map((e) => [e.id, e]));
	const acc = new Map<string, { added: string[]; seen: Target[]; exactSeen: Set<string> }>();
	const labels = new Map<string, string>();
	for (const assoc of pending) {
		if (assoc.vaultId !== scope || !assoc.url) continue;
		const entry = byId.get(assoc.entryId);
		if (entry?.type !== "login" || entry.archivedAt !== undefined) continue;
		let plan = acc.get(assoc.entryId);
		if (!plan) {
			const hostOfferableUrls = entry.urls.filter((url) => {
				const rule = explicitUriMatch(url, entry.urlMatches);
				return rule === undefined || !NON_HOST_OFFERABLE_MATCHES.has(rule);
			});
			plan = {
				added: [],
				seen: hostOfferableUrls.map(targetOf),
				exactSeen: new Set(entry.urls.map((url) => url.trim().toLowerCase())),
			};
			acc.set(assoc.entryId, plan);
		}
		const normalizedUrl = assoc.url.trim().toLowerCase();
		if (plan.exactSeen.has(normalizedUrl)) continue;
		const target = targetOf(assoc.url);
		if (plan.seen.some((t) => sameTarget(t, target))) continue;
		plan.exactSeen.add(normalizedUrl);
		plan.seen.push(target);
		plan.added.push(assoc.url);
		labels.set(target.key, assoc.label ?? assoc.url);
	}
	const out: AssociationUpdate[] = [];
	for (const [entryId, { added }] of acc) {
		if (added.length === 0) continue;
		const entry = byId.get(entryId) as LoginEntry;
		const { id: _id, ...data } = entry;
		const label = added.map((url) => labels.get(targetKey(url)) ?? url).join(", ");
		out.push({
			entryId,
			data: { ...data, urls: [...entry.urls, ...added] },
			added,
			entryName: entry.name,
			label,
		});
	}
	return out;
}
