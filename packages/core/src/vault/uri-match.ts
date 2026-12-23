import type { SubdomainMatchMode } from "../adapters/autofill";
import { withScheme } from "../util/url";

export type UriMatchType = "baseDomain" | "host" | "exact" | "never" | "startsWith" | "regex";

export const URI_MATCH_TYPES: readonly UriMatchType[] = [
	"baseDomain",
	"host",
	"exact",
	"never",
	"startsWith",
	"regex",
];

export type RegexRejectionReason =
	| "empty"
	| "syntax"
	| "nested-quantifier"
	| "repeated-alternation";

export const REGEX_PAGE_URL_MAX_LENGTH = 2048;
export const REGEX_PATTERN_MAX_LENGTH = 512;

const REGEX_MAX_QUANTIFIERS = 10;
const REGEX_MAX_UNBOUNDED_QUANTIFIERS = 2;
const REGEX_MAX_BOUNDED_SPREAD = 20;

export interface UriMatchOptions {
	registrableDomain: (hostname: string) => string | null;
}

export interface UriMatchable {
	urls: readonly string[];
	urlMatches?: Readonly<Record<string, UriMatchType>>;
	subdomainMatch?: SubdomainMatchMode;
}

interface ParsedUri {
	hostname: string;
	port: string;
	protocol: string;
}

interface GroupBody {
	quantified: boolean;
	alternated: boolean;
}

const APP_URI_SCHEMES: ReadonlySet<string> = new Set([
	"androidapp:",
	"android:",
	"iosapp:",
	"ios:",
	"appid:",
]);

const DEFAULT_PORTS: Readonly<Record<string, string>> = { "http:": "80", "https:": "443" };

const BOUNDED_QUANTIFIER = /^\{(\d+)(?:,(\d*))?\}/;

export function matchesUri(
	savedUrl: string,
	match: UriMatchType,
	pageUrl: string,
	options: UriMatchOptions,
): boolean {
	try {
		if (savedUrl === "" || pageUrl === "") return false;
		switch (match) {
			case "never":
				return false;
			case "exact":
				return savedUrl === pageUrl;
			case "startsWith":
				return pageUrl.startsWith(savedUrl);
			case "regex":
				return regexMatches(savedUrl, pageUrl);
			case "host":
				return hostMatches(savedUrl, pageUrl);
			case "baseDomain":
				return baseDomainMatches(savedUrl, pageUrl, options);
			default:
				return false;
		}
	} catch {
		return false;
	}
}

export function matchesLegacyUri(
	savedUrl: string,
	policy: SubdomainMatchMode | undefined,
	pageUrl: string,
	options: UriMatchOptions,
): boolean {
	try {
		const page = parseUri(pageUrl);
		if (!page) return false;
		const entryHost = legacyHostname(savedUrl).toLowerCase();
		if (entryHost === "") return false;
		if (policy === "exact") {
			if (entryHost !== page.hostname) return false;
			const savedPort = legacyPort(savedUrl);
			return savedPort === "" || savedPort === effectivePort(page);
		}
		if (policy === "subdomain") {
			return page.hostname === entryHost || page.hostname.endsWith(`.${entryHost}`);
		}
		return domainOf(entryHost, options) === domainOf(page.hostname, options);
	} catch {
		return false;
	}
}

export function matchesLogin(
	entry: UriMatchable,
	pageUrl: string,
	options: UriMatchOptions,
): boolean {
	try {
		for (const savedUrl of entry.urls) {
			const explicit = explicitUriMatch(savedUrl, entry.urlMatches);
			if (explicit !== undefined) {
				if (matchesUri(savedUrl, explicit, pageUrl, options)) return true;
			} else if (entry.subdomainMatch === undefined) {
				if (matchesUri(savedUrl, "baseDomain", pageUrl, options)) return true;
			} else if (matchesLegacyUri(savedUrl, entry.subdomainMatch, pageUrl, options)) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	}
}

export function validateRegex(pattern: string): RegexRejectionReason | null {
	if (typeof pattern !== "string" || pattern === "") return "empty";
	if (pattern.length > REGEX_PATTERN_MAX_LENGTH) return "syntax";
	if (!compileRegex(pattern)) return "syntax";
	return unsafeRepeatReason(pattern);
}

export function pruneUrlMatches(
	urlMatches: Readonly<Record<string, UriMatchType>> | undefined,
	urls: readonly string[],
): Record<string, UriMatchType> | undefined {
	if (!urlMatches || typeof urlMatches !== "object") return undefined;
	const kept = new Set(urls);
	const pruned: Record<string, UriMatchType> = Object.create(null);
	for (const [savedUrl, match] of Object.entries(urlMatches)) {
		if (kept.has(savedUrl)) pruned[savedUrl] = match;
	}
	return Object.keys(pruned).length > 0 ? pruned : undefined;
}

export function explicitUriMatch(
	savedUrl: string,
	urlMatches: Readonly<Record<string, UriMatchType>> | undefined,
): UriMatchType | undefined {
	if (!urlMatches || typeof urlMatches !== "object") return undefined;
	if (!Object.hasOwn(urlMatches, savedUrl)) return undefined;
	const stored: unknown = urlMatches[savedUrl];
	return isUriMatchType(stored) ? stored : undefined;
}

export function isUriMatchType(value: unknown): value is UriMatchType {
	return typeof value === "string" && URI_MATCH_TYPES.some((type) => type === value);
}

function parseUri(url: string): ParsedUri | null {
	if (isAppUri(url)) return null;
	try {
		const parsed = new URL(withScheme(url));
		if (parsed.hostname === "") return null;
		return {
			hostname: parsed.hostname.toLowerCase(),
			port: parsed.port,
			protocol: parsed.protocol,
		};
	} catch {
		return null;
	}
}

export function isAppUri(url: string): boolean {
	try {
		return APP_URI_SCHEMES.has(new URL(url).protocol.toLowerCase());
	} catch {
		return false;
	}
}

function legacyHostname(savedUrl: string): string {
	if (isAppUri(savedUrl)) return "";
	try {
		return new URL(withScheme(savedUrl)).hostname;
	} catch {
		return savedUrl;
	}
}

function legacyPort(savedUrl: string): string {
	try {
		return new URL(withScheme(savedUrl)).port;
	} catch {
		return "";
	}
}

function effectivePort(uri: ParsedUri): string {
	return uri.port || DEFAULT_PORTS[uri.protocol] || "";
}

function domainOf(hostname: string, options: UriMatchOptions): string {
	try {
		const domain = options.registrableDomain(hostname);
		return typeof domain === "string" && domain !== "" ? domain : hostname;
	} catch {
		return hostname;
	}
}

function hostMatches(savedUrl: string, pageUrl: string): boolean {
	const saved = parseUri(savedUrl);
	const page = parseUri(pageUrl);
	if (!saved || !page) return false;
	return saved.hostname === page.hostname && saved.port === page.port;
}

function baseDomainMatches(savedUrl: string, pageUrl: string, options: UriMatchOptions): boolean {
	const saved = parseUri(savedUrl);
	const page = parseUri(pageUrl);
	if (!saved || !page) return false;
	return domainOf(saved.hostname, options) === domainOf(page.hostname, options);
}

function regexMatches(pattern: string, pageUrl: string): boolean {
	if (pageUrl.length > REGEX_PAGE_URL_MAX_LENGTH) return false;
	if (validateRegex(pattern) !== null) return false;
	return compileRegex(pattern)?.test(pageUrl) ?? false;
}

function compileRegex(pattern: string): RegExp | null {
	try {
		return new RegExp(pattern, "i");
	} catch {
		return null;
	}
}

function unsafeRepeatReason(pattern: string): RegexRejectionReason | null {
	const open: GroupBody[] = [];
	let closed: GroupBody | null = null;
	let afterQuantifier = false;
	let totalQuantifiers = 0;
	let unboundedQuantifiers = 0;
	let atomsSinceUnbounded = Number.POSITIVE_INFINITY;
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index];
		if (char === "\\") {
			const escaped = pattern[index + 1];
			if (
				(escaped !== undefined && escaped >= "1" && escaped <= "9") ||
				(escaped === "k" && pattern[index + 2] === "<")
			) {
				return "syntax";
			}
			index++;
			closed = null;
			afterQuantifier = false;
			if (escaped !== "b" && escaped !== "B") atomsSinceUnbounded++;
			continue;
		}
		if (char === "[") {
			index = characterClassEnd(pattern, index);
			closed = null;
			afterQuantifier = false;
			atomsSinceUnbounded++;
			continue;
		}
		if (char === "(") {
			open.push({ quantified: false, alternated: false });
			index = groupPrefixEnd(pattern, index);
			closed = null;
			afterQuantifier = false;
			continue;
		}
		if (char === ")") {
			closed = open.pop() ?? null;
			afterQuantifier = false;
			continue;
		}
		if (char === "|") {
			for (const group of open) group.alternated = true;
			closed = null;
			afterQuantifier = false;
			atomsSinceUnbounded = Number.POSITIVE_INFINITY;
			continue;
		}
		const quantifier = readQuantifier(pattern, index);
		if (quantifier) {
			if (!afterQuantifier) {
				if (closed?.quantified) return "nested-quantifier";
				if (closed?.alternated) return "repeated-alternation";
				totalQuantifiers++;
				if (totalQuantifiers > REGEX_MAX_QUANTIFIERS) return "nested-quantifier";
				if (quantifier.unbounded) {
					unboundedQuantifiers++;
					if (unboundedQuantifiers > REGEX_MAX_UNBOUNDED_QUANTIFIERS) return "nested-quantifier";
					if (atomsSinceUnbounded === 1) return "nested-quantifier";
					atomsSinceUnbounded = 0;
				}
				for (const group of open) group.quantified = true;
			}
			closed = null;
			afterQuantifier = true;
			index += quantifier.length - 1;
			continue;
		}
		closed = null;
		afterQuantifier = false;
		if (char !== "^" && char !== "$") atomsSinceUnbounded++;
	}
	return null;
}

function readQuantifier(
	pattern: string,
	index: number,
): { length: number; unbounded: boolean } | null {
	const char = pattern[index];
	if (char === "+" || char === "*") return { length: 1, unbounded: true };
	if (char === "?") return { length: 1, unbounded: false };
	if (char !== "{") return null;
	const match = BOUNDED_QUANTIFIER.exec(pattern.slice(index));
	if (!match) return null;
	const min = Number(match[1]);
	const maxRaw = match[2];
	const unbounded =
		maxRaw === "" || (maxRaw !== undefined && Number(maxRaw) - min > REGEX_MAX_BOUNDED_SPREAD);
	return { length: match[0].length, unbounded };
}

function groupPrefixEnd(pattern: string, start: number): number {
	if (pattern[start + 1] !== "?") return start;
	if (pattern[start + 2] !== "<") return start + 2;
	const marker = pattern[start + 3];
	if (marker === "=" || marker === "!") return start + 3;
	const named = pattern.indexOf(">", start + 3);
	return named === -1 ? start + 2 : named;
}

function characterClassEnd(pattern: string, start: number): number {
	let index = start + 1;
	if (pattern[index] === "^") index++;
	if (pattern[index] === "]") return index;
	while (index < pattern.length) {
		if (pattern[index] === "\\") {
			index += 2;
			continue;
		}
		if (pattern[index] === "]") return index;
		index++;
	}
	return pattern.length - 1;
}
