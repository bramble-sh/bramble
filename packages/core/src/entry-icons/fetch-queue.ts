// Which entries this device still has to fetch an icon for. A save adds the entry's id, whether
// the app saved it or the extension's background did from a page; the open vault then works
// through the list (useIconFetch). The ids are random, so the list says nothing about sites.
// See docs/entry-icons.md, "Fetching icons from the site".

import type { StorageAdapter } from "../adapters/storage";
import { builtinIcon, loginSite } from "./builtin";
import { type FetchedIcon, fetchableHost } from "./fetch";
import { entryIcon, isUserIcon } from "./saved";

/** Device-scoped and off by default: fetching reaches each site the user saves a login for. */
export const PREF_ICON_FETCH = "pref.iconFetchEnabled";
const QUEUE_KEY = "iconFetch.queue";
const QUEUE_MAX = 1000;
/** A vault that isn't opened for this long doesn't get the icons it was waiting for. */
const QUEUE_DAYS = 30;

type Meta = Pick<StorageAdapter, "getMeta" | "setMeta">;
interface Queued {
	id: string;
	at: number;
}

/** What a save needs to know about an entry to decide on its icon. */
export interface IconFetchSubject {
	type: string;
	urls?: readonly string[];
	passkeys?: readonly { rpId: string }[];
	icon?: unknown;
}

/** The site to fetch `entry`'s icon from, when it wants one: a login for a public site the pack
 *  doesn't cover, whose icon isn't the user's own. */
export function iconFetchSite(entry: IconFetchSubject): string | null {
	if (entry.type !== "login" || isUserIcon(entryIcon(entry.icon))) return null;
	const site = loginSite(entry);
	return site && !builtinIcon(site) ? fetchableHost(site) : null;
}

/** Whether saving `after` over `before` (none for a new entry) should fetch its icon: it has none
 *  yet, or it is now for another site. */
export function savedWantsIcon(after: IconFetchSubject, before?: IconFetchSubject): boolean {
	const site = iconFetchSite(after);
	if (!site) return false;
	return !after.icon || !before || loginSite(before) !== loginSite(after);
}

const listeners = new Set<() => void>();

/** Called when this page adds to the list. A save from another page (the extension's background)
 *  shows up as a vault change instead. */
export function onIconQueue(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

async function read(meta: Meta): Promise<Queued[]> {
	const raw = await meta.getMeta<unknown>(QUEUE_KEY);
	const since = Date.now() - QUEUE_DAYS * 24 * 60 * 60 * 1000;
	return Array.isArray(raw)
		? raw.filter(
				(q): q is Queued => typeof q?.id === "string" && typeof q.at === "number" && q.at >= since,
			)
		: [];
}

/** Add entries to the list, when fetching is on. Returns how many were added. */
export async function queueIconFetch(meta: Meta, ids: readonly string[]): Promise<number> {
	if (ids.length === 0 || (await meta.getMeta<boolean>(PREF_ICON_FETCH)) !== true) return 0;
	const list = await read(meta);
	const held = new Set(list.map((q) => q.id));
	const added = [...new Set(ids)].filter((id) => !held.has(id));
	const at = Date.now();
	await meta.setMeta(QUEUE_KEY, [...list, ...added.map((id) => ({ id, at }))].slice(-QUEUE_MAX));
	for (const listener of listeners) listener();
	return added.length;
}

/** The ids waiting, oldest first. */
export async function queuedIconFetches(meta: Meta): Promise<string[]> {
	return (await read(meta)).map((q) => q.id);
}

/** Take entries off the list, fetched or not: each is tried once. */
export async function dropIconFetches(meta: Meta, ids: readonly string[]): Promise<void> {
	const done = new Set(ids);
	await meta.setMeta(
		QUEUE_KEY,
		(await read(meta)).filter((q) => !done.has(q.id)),
	);
}

/** Empty the list, as when fetching is turned off. */
export async function clearIconFetches(meta: Meta): Promise<void> {
	await meta.setMeta(QUEUE_KEY, []);
}

/** A fetch's outcome for one entry, and the site it was for: an entry that has since moved to
 *  another site is left alone. A null icon removes an automatic one. */
export interface IconResult {
	id: string;
	site: string;
	icon: FetchedIcon | null;
}

/** How many results go into one vault write: each write seals the whole vault. */
const SAVE_EVERY = 10;

/**
 * Work through the list for the open vault: fetch each site once, save the results a few at a
 * time, and take each entry off the list once saved. An entry this vault doesn't hold stays, for
 * its own vault. Stops at the next step once `run.cancelled` is set (locked, switched, turned off).
 */
export async function runIconFetches(
	meta: Meta,
	run: { cancelled: boolean },
	deps: {
		entries(): readonly (IconFetchSubject & { id: string })[];
		fetch(site: string): Promise<FetchedIcon | null>;
		save(results: IconResult[]): Promise<void>;
	},
): Promise<void> {
	const bySite = new Map<string, FetchedIcon | null>();
	let batch: IconResult[] = [];
	const flush = async () => {
		if (batch.length === 0) return;
		await deps.save(batch);
		await dropIconFetches(
			meta,
			batch.map((r) => r.id),
		);
		batch = [];
	};
	for (const id of await queuedIconFetches(meta)) {
		if (run.cancelled) return;
		const entry = deps.entries().find((e) => e.id === id);
		if (!entry) continue;
		const site = iconFetchSite(entry);
		if (!site) {
			await dropIconFetches(meta, [id]);
			continue;
		}
		if (!bySite.has(site)) bySite.set(site, await deps.fetch(site));
		if (run.cancelled) return;
		batch.push({ id, site, icon: bySite.get(site) ?? null });
		if (batch.length >= SAVE_EVERY) await flush();
	}
	await flush();
}
