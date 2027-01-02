// Projects decrypted entries into the autofill IndexEntry shape. Only logins and
// cards reach the index; notes and SSH keys are never autofilled. Lives here (not
// in useVault) because both useVault (on load) and the entry-mutations module (on
// every persist) project the same way and must not drift.

import type {
	HostMatchRule,
	IdentityIndexEntry,
	IndexEntry,
	LoginIndexUri,
} from "../adapters/autofill";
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
import { isReservedRpId, UNLOCK_RP_ID } from "./reserved-rp";
import { explicitUriMatch, isAppUri, type UriMatchable, type UriMatchType } from "./uri-match";

export { isAppUri };

// `<scheme>://<certificate hash>@<app>`, the hash on Google's android:// links and Bramble's own. By
// hand: Chromium's URL finds no host in an android: address.
const APP_URI = /^[^:]+:\/\/(?:([^@/?#]*)@)?([^@/?#:]+)/;

/**
 * The app identifier in an app URI (`androidapp://com.example` -> `com.example`),
 * or null. Not used for matching; a login's details show it for a linked app.
 * See docs/autofill.md.
 */
export function appIdFromUri(url: string): string | null {
	return (isAppUri(url) && url.trim().match(APP_URI)?.[2]) || null;
}

/** The Android package a login is linked to, or null for a website or another platform's app. */
export function androidPackageOf(url: string): string | null {
	return /^\s*android(app)?:/i.test(url) ? appIdFromUri(url) : null;
}

/** The signing certificate's hash an `android://<hash>@<package>` link names, or "" for none. */
export function appCertFromUri(url: string): string {
	return (androidPackageOf(url) && url.trim().match(APP_URI)?.[1]) || "";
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

function toHostMatchRule(match: UriMatchType | undefined): HostMatchRule | null {
	if (match === undefined) return null;
	if (match === "exact" || match === "startsWith" || match === "regex") return "extensionOnly";
	return match;
}

export function loginUriProjection(entry: Pick<UriMatchable, "urls" | "urlMatches">): {
	hostnames: string[];
	ports?: string[];
	hostRules?: (HostMatchRule | null)[];
	uris: LoginIndexUri[];
} {
	const hostnames: string[] = [];
	const ports: string[] = [];
	const hostRules: (HostMatchRule | null)[] = [];
	const uris: LoginIndexUri[] = [];
	for (const url of entry.urls) {
		const match = explicitUriMatch(url, entry.urlMatches);
		uris.push(match === undefined ? { url } : { url, match });
		const hostname = extractHostname(url);
		if (!hostname) continue;
		hostnames.push(hostname);
		ports.push(urlPort(url));
		hostRules.push(toHostMatchRule(match));
	}
	return {
		hostnames,
		...(ports.some((p) => p !== "") ? { ports } : {}),
		...(hostRules.some((r) => r !== null) ? { hostRules } : {}),
		uris,
	};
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
	const { hostnames, ports, hostRules, uris } = loginUriProjection(entry);
	return {
		type: "login",
		id: entry.id,
		hostnames,
		ports,
		hostRules,
		uris,
		name: entry.name,
		username: fillUsername(entry),
		password: entry.password,
		totp: entry.totp,
		customFields: autofillCustomFields(entry.customFields),
		autofillEnabled: entry.autofillEnabled,
		autoSubmit: entry.autoSubmit,
		subdomainMatch: entry.subdomainMatch,
		lastUsedAt: entry.lastUsedAt,
		passkeys: servedPasskeys(entry),
	};
}

/** Not an unlock key, but for one under the newer rpID: only the Mac serves it (buildProviderMirror),
 * and findPasskeys answers no page with it. */
function servedPasskeys(entry: LoginEntry): LoginEntry["passkeys"] {
	const served = entry.passkeys?.filter((p) => p.rpId === UNLOCK_RP_ID || !isReservedRpId(p.rpId));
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
