// Projects decrypted entries into the autofill IndexEntry shape. Only logins and
// cards reach the index; notes and SSH keys are never autofilled. Lives here (not
// in useVault) because both useVault (on load) and the entry-mutations module (on
// every persist) project the same way and must not drift.

import type { IdentityIndexEntry, IndexEntry, LoginIndexUri } from "../adapters/autofill";
import type {
	CardEntry,
	CustomField,
	Entry,
	EntryData,
	IdentityEntryData,
	LoginEntry,
} from "../hooks/useVault";
import { withScheme } from "../util/url";
import { fieldKind, fillUsername } from "./custom-fields";
import { isReservedRpId } from "./reserved-rp";
import { explicitUriMatch, isAppUri, type UriMatchable, type UriMatchType } from "./uri-match";

export { isAppUri };

/**
 * The app identifier in an app URI (`androidapp://com.example` -> `com.example`),
 * or null. Not used for matching; exposed so the UI can offer to link an
 * imported app entry to a website. See docs/autofill.md.
 */
export function appIdFromUri(url: string): string | null {
	if (!isAppUri(url)) return null;
	// android:// carries the signing-cert hash as the userinfo part; the package
	// is the host either way.
	const host = new URL(url).hostname;
	return host.length > 0 ? host : null;
}

/**
 * Hostname of a web URL, reading one stored without a scheme as https; the raw
 * string if even that fails. Empty for app URIs, so they stay out of the web
 * match index.
 */
export function extractHostname(url: string): string {
	if (isAppUri(url)) return "";
	try {
		return new URL(withScheme(url)).hostname;
	} catch {
		return url;
	}
}

/**
 * A login's web hostnames plus, lined up with them, the port each URL names ("" for none;
 * `URL` already reads 80 on http and 443 on https as none). `ports` is left out when no URL
 * names one.
 */
export function loginHosts(urls: readonly string[]): { hostnames: string[]; ports?: string[] } {
	const hostnames: string[] = [];
	const ports: string[] = [];
	for (const url of urls) {
		const hostname = extractHostname(url);
		if (hostname.length === 0) continue;
		hostnames.push(hostname);
		ports.push(urlPort(url));
	}
	return ports.some((p) => p !== "") ? { hostnames, ports } : { hostnames };
}

/**
 * A login on a port is one service among several on that host, and only `exact` pins the
 * port (#145). Only for a single website, since `exact` would narrow any others too. A mode
 * already chosen is kept.
 */
export function pinPortedLogin<T extends EntryData>(entry: T): T {
	if (entry.type !== "login" || entry.subdomainMatch !== undefined) return entry;
	const { hostnames, ports } = loginHosts(entry.urls);
	if (hostnames.length !== 1 || !ports) return entry;
	const urlMatches = entry.urlMatches;
	if (urlMatches && entry.urls.some((url) => !isAppUri(url) && Object.hasOwn(urlMatches, url))) {
		return entry;
	}
	return { ...entry, subdomainMatch: "exact" };
}

function urlPort(url: string): string {
	try {
		return new URL(withScheme(url)).port;
	} catch {
		return "";
	}
}

const HOST_ONLY_UNSAFE_MATCHES: ReadonlySet<UriMatchType> = new Set([
	"never",
	"exact",
	"startsWith",
	"regex",
]);

export function loginUriProjection(entry: Pick<UriMatchable, "urls" | "urlMatches">): {
	hostnames: string[];
	ports?: string[];
	uris: LoginIndexUri[];
} {
	const resolved = entry.urls.map((url) => ({
		url,
		match: explicitUriMatch(url, entry.urlMatches),
	}));
	const uris: LoginIndexUri[] = resolved.map(({ url, match }) =>
		match === undefined ? { url } : { url, match },
	);
	const hostOnlyUrls = resolved
		.filter(({ match }) => match === undefined || !HOST_ONLY_UNSAFE_MATCHES.has(match))
		.map(({ url }) => url);
	const { hostnames, ports } = loginHosts(hostOnlyUrls);
	return { hostnames, ports, uris };
}

function projectedSubdomainMatch(
	entry: Pick<LoginEntry, "subdomainMatch">,
	uris: readonly LoginIndexUri[],
): LoginEntry["subdomainMatch"] {
	if (entry.subdomainMatch !== undefined) return entry.subdomainMatch;
	const hostOnly = uris.filter(
		({ url, match }) =>
			extractHostname(url).length > 0 &&
			(match === undefined || !HOST_ONLY_UNSAFE_MATCHES.has(match)),
	);
	return hostOnly.length > 0 && hostOnly.every(({ match }) => match === "host")
		? "exact"
		: undefined;
}

/** The custom fields a fill matches to page inputs by name: never recovery codes, and not the
 *  Login ID, which fills the username box. Shared with the extension background's projection. */
export function autofillCustomFields(fields: readonly CustomField[] | undefined) {
	if (!fields) return undefined;
	const out = fields
		.filter((f) => f.value && fieldKind(f) !== "codes" && fieldKind(f) !== "login-id")
		.map((f) => ({ key: f.key, value: f.value }));
	return out.length > 0 ? out : undefined;
}

function loginIndexEntry(entry: LoginEntry): IndexEntry {
	const { hostnames, ports, uris } = loginUriProjection(entry);
	return {
		type: "login",
		id: entry.id,
		hostnames,
		ports,
		uris,
		name: entry.name,
		username: fillUsername(entry),
		password: entry.password,
		totp: entry.totp,
		customFields: autofillCustomFields(entry.customFields),
		autofillEnabled: entry.autofillEnabled,
		autoSubmit: entry.autoSubmit,
		subdomainMatch: projectedSubdomainMatch(entry, uris),
		lastUsedAt: entry.lastUsedAt,
		passkeys: servedPasskeys(entry),
	};
}

function servedPasskeys(entry: LoginEntry): LoginEntry["passkeys"] {
	const served = entry.passkeys?.filter((p) => !isReservedRpId(p.rpId));
	return served?.length ? served : undefined;
}

function cardIndexEntry(entry: CardEntry): IndexEntry {
	return {
		type: "card",
		id: entry.id,
		name: entry.name,
		brand: entry.brand,
		cardholderName: entry.cardholderName,
		number: entry.number,
		expMonth: entry.expMonth,
		expYear: entry.expYear,
		cvv: entry.cvv,
		customFields: autofillCustomFields(entry.customFields),
	};
}

/** An identity as autofill holds it: what a form may ask for, never its notes or custom fields.
 *  Shared with the extension background, which projects entries it decrypts itself. */
export function identityIndexEntry(entry: IdentityEntryData & { id: string }): IdentityIndexEntry {
	const out: IdentityIndexEntry = { type: "identity", id: entry.id, name: entry.name };
	if (entry.person) out.person = entry.person;
	if (entry.email) out.email = entry.email;
	if (entry.phone) out.phone = entry.phone;
	if (entry.company) out.company = entry.company;
	if (entry.address) out.address = entry.address;
	if (entry.birthday) out.birthday = entry.birthday;
	return out;
}

/**
 * Project logins, cards and identities into the autofill index (notes/ssh keys excluded).
 *
 * Archived entries are dropped here, which is what takes them out of autofill on every
 * surface fed by this index: the extension popup, the iOS credential provider (and the
 * QuickType + passkey identities it registers with the OS), and desktop. The extension
 * background and the Android autofill service each build their own index from the vault
 * file, so they carry the same rule separately; see their notes.
 */
export function toAutofillIndex(entries: Entry[]): IndexEntry[] {
	const out: IndexEntry[] = [];
	for (const entry of entries) {
		if (entry.archivedAt !== undefined) continue;
		if (entry.type === "login") out.push(loginIndexEntry(entry));
		else if (entry.type === "card") out.push(cardIndexEntry(entry));
		else if (entry.type === "identity") out.push(identityIndexEntry(entry));
		else if (entry.type === "unlock-key")
			out.push({ type: "unlock-key", id: entry.id, passkey: entry.passkey });
	}
	return out;
}
