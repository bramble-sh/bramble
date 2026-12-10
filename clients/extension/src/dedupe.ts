import type { IndexEntry, LoginIndexEntry, SubdomainMatchMode } from "@core/adapters/autofill";
import { etld1 } from "./etld1";

/** eTLD+1 of a hostname; falls back to the raw input for IPs / unknown TLDs. */
export function registrableDomain(hostname: string): string {
	return etld1(hostname) ?? hostname;
}

const DEFAULT_PORTS: Readonly<Record<string, string>> = { "http:": "80", "https:": "443" };

/** The port a page is served on: the one its URL names, else its scheme's default. */
export function effectivePort(url: URL): string {
	return url.port || DEFAULT_PORTS[url.protocol] || "";
}

/** Just the fields the hostname policy reads; any LoginIndexEntry satisfies it. */
export interface HostnameMatchable {
	hostnames: string[];
	ports?: string[];
	subdomainMatch?: SubdomainMatchMode;
}

/**
 * Whether a login entry matches a page host under its subdomainMatch policy (default eTLD+1).
 * Under "exact", a saved URL that names a port matches only a page served on that port (see
 * effectivePort); an unknown `pagePort` matches none of those.
 */
export function hostnameMatches(
	entry: HostnameMatchable,
	pageHostname: string,
	pagePort?: string,
): boolean {
	const pageHost = pageHostname.toLowerCase();
	const policy = entry.subdomainMatch ?? "etld1";
	// Compute the page side once for this entry's hostnames. Unknown stored policies
	// follow the same eTLD+1 fallback as hostnameMatchesEntry's default branch.
	const pageDomain =
		policy === "exact" || policy === "subdomain" ? pageHost : registrableDomain(pageHost);
	for (const [i, raw] of entry.hostnames.entries()) {
		if (!hostnameMatchesEntry(raw, policy, pageHost, pageDomain)) continue;
		const port = policy === "exact" ? (entry.ports?.[i] ?? "") : "";
		if (port === "" || port === pagePort) return true;
	}
	return false;
}

/** Single-hostname check with the page side precomputed (see hostnameMatches). */
function hostnameMatchesEntry(
	entryHostname: string,
	policy: SubdomainMatchMode,
	pageHost: string,
	pageDomain: string,
): boolean {
	const entryHost = entryHostname.toLowerCase();
	switch (policy) {
		case "exact":
			return entryHost === pageHost;
		case "subdomain":
			return pageHost === entryHost || pageHost.endsWith(`.${entryHost}`);
		default:
			return registrableDomain(entryHost) === pageDomain;
	}
}

const stripWww = (host: string) => (host.startsWith("www.") ? host.slice(4) : host);
const labels = (host: string) => host.split(".").length;

/**
 * How closely a login's saved hosts fit the page, lower first, for ordering the logins a page
 * is offered (#183): the page's own host (0), then its parent domains, nearest first (1, 2,
 * ...), then hosts under it (100+), then siblings that only share its registrable domain. A
 * leading "www." counts as the bare host. Only orders; hostnameMatches decides what is offered.
 */
export function hostSpecificity(hostnames: readonly string[], pageHostname: string): number {
	const page = stripWww(pageHostname.toLowerCase());
	let best = Number.POSITIVE_INFINITY;
	for (const raw of hostnames) {
		const host = stripWww(raw.toLowerCase());
		let score = 1000;
		if (host === page) score = 0;
		else if (page.endsWith(`.${host}`)) score = labels(page) - labels(host);
		else if (host.endsWith(`.${page}`)) score = 100 + labels(host) - labels(page);
		best = Math.min(best, score);
	}
	return best;
}

/** Result of matching a captured credential against the index: identical, new, or update-an-existing.
 *  `others` are the site's logins for other accounts, which the save card can still update. */
export type DedupeOutcome =
	| { kind: "exact" }
	| { kind: "save"; others?: LoginIndexEntry[] }
	| { kind: "update"; candidates: LoginIndexEntry[] };

/** Classify a captured credential vs the vault index. Null index (locked) degrades to save. */
export function dedupeCapture(
	index: Map<string, IndexEntry> | null,
	hostname: string,
	username: string,
	password: string,
	port?: string,
): DedupeOutcome {
	if (!index) return { kind: "save" };
	const candidates: LoginIndexEntry[] = [];
	for (const entry of index.values()) {
		if (entry.type !== "login") continue;
		if (!hostnameMatches(entry, hostname, port)) continue;
		if (sameUsername(entry.username, username) && entry.password === password) {
			return { kind: "exact" };
		}
		candidates.push(entry);
	}
	if (candidates.length === 0) return { kind: "save" };
	const sameUser = (e: LoginIndexEntry) => sameUsername(e.username, username);
	// Same-username matches float to the top, then the closest host.
	candidates.sort(
		(a, b) =>
			Number(!sameUser(a)) - Number(!sameUser(b)) ||
			hostSpecificity(a.hostnames, hostname) - hostSpecificity(b.hostnames, hostname),
	);
	// Only a login saved for this very host is offered as an update. Any host under the site can
	// capture a login, and its card follows the tab to the site's other hosts, so one saved for
	// another host is left to the save card's menu, where picking it is a deliberate choice.
	const here = candidates.filter((c) => hostSpecificity(c.hostnames, hostname) === 0);
	// A password-change page names no account, so every login is a candidate. A username does:
	// its own logins are updates (#334).
	if (!username.trim()) {
		return here.length > 0
			? { kind: "update", candidates: here }
			: { kind: "save", others: candidates };
	}
	const mine = here.filter(sameUser);
	if (mine.length > 0) return { kind: "update", candidates: mine };
	// The site's only login, saved without a username or with this password, is this account
	// renamed or named at last. Among several, that may be another account's: the user picks.
	const only = candidates.length === 1 && here.length === 1 ? here[0]! : null;
	if (only && (!only.username.trim() || only.password === password)) {
		return { kind: "update", candidates: here };
	}
	return { kind: "save", others: candidates };
}

function sameUsername(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}
