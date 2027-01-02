import type { SubdomainMatchMode } from "../adapters/autofill";
import { withScheme } from "../util/url";

export type UriMatchType =
	| "baseDomain"
	| "host"
	| "subdomain"
	| "exact"
	| "never"
	| "startsWith"
	| "regex";

export const URI_MATCH_TYPES: readonly UriMatchType[] = [
	"baseDomain",
	"host",
	"subdomain",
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

export const REGEX_PAGE_URL_MAX_LENGTH = 512;
export const REGEX_PATTERN_MAX_LENGTH = 512;

const REGEX_MAX_QUANTIFIERS = 10;
const REGEX_MAX_RANGE_QUANTIFIERS = 1;
const REGEX_MAX_OPTIONAL_QUANTIFIERS = 4;
const REGEX_MAX_FINITE_BOUND = 100;
/** Ways through the pattern times its length: what each start in the page address can cost. */
const REGEX_MAX_STEPS = 1000;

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
	/** How many ways its alternation can go. */
	alternatives: number;
	/** Atoms before it. */
	start: number;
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
				return exactMatches(savedUrl, pageUrl);
			case "startsWith":
				return startsWithMatches(savedUrl, pageUrl);
			case "regex":
				return regexMatches(savedUrl, pageUrl);
			case "host":
				return hostMatches(savedUrl, pageUrl);
			case "subdomain":
				return subdomainMatches(savedUrl, pageUrl);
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
		const page = parseUri(pageUrl);
		if (page) {
			for (const savedUrl of entry.urls) {
				if (explicitUriMatch(savedUrl, entry.urlMatches) !== "never") continue;
				const saved = parseUri(savedUrl);
				if (
					saved &&
					saved.hostname === page.hostname &&
					(saved.port === "" || saved.port === effectivePort(page))
				) {
					return false;
				}
			}
		}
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

function exactMatches(savedUrl: string, pageUrl: string): boolean {
	if (isAppUri(savedUrl) || isAppUri(pageUrl)) return false;
	try {
		return new URL(withScheme(savedUrl)).href === new URL(pageUrl).href;
	} catch {
		return savedUrl === pageUrl;
	}
}

function startsWithMatches(savedUrl: string, pageUrl: string): boolean {
	if (isAppUri(savedUrl) || isAppUri(pageUrl)) return false;
	try {
		const saved = new URL(withScheme(savedUrl));
		const page = new URL(pageUrl);
		return page.origin === saved.origin && page.href.startsWith(saved.href);
	} catch {
		return false;
	}
}

function hostMatches(savedUrl: string, pageUrl: string): boolean {
	const saved = parseUri(savedUrl);
	const page = parseUri(pageUrl);
	if (!saved || !page) return false;
	if (saved.hostname !== page.hostname) return false;
	return saved.port === "" ? page.port === "" : saved.port === effectivePort(page);
}

function subdomainMatches(savedUrl: string, pageUrl: string): boolean {
	const saved = parseUri(savedUrl);
	const page = parseUri(pageUrl);
	if (!saved || !page) return false;
	return page.hostname === saved.hostname || page.hostname.endsWith(`.${saved.hostname}`);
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
	let rangeQuantifiers = 0;
	let optionalQuantifiers = 0;
	let atomsSinceVariable = Number.POSITIVE_INFINITY;
	let atoms = 0;
	let paths = 1;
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
			if (escaped !== "b" && escaped !== "B") {
				atomsSinceVariable++;
				atoms++;
			}
			continue;
		}
		if (char === "[") {
			index = characterClassEnd(pattern, index);
			closed = null;
			afterQuantifier = false;
			atomsSinceVariable++;
			atoms++;
			continue;
		}
		if (char === "(") {
			open.push({ quantified: false, alternated: false, alternatives: 1, start: atoms });
			index = groupPrefixEnd(pattern, index);
			closed = null;
			afterQuantifier = false;
			continue;
		}
		if (char === ")") {
			closed = open.pop() ?? null;
			paths *= closed?.alternatives ?? 1;
			afterQuantifier = false;
			continue;
		}
		if (char === "|") {
			for (const group of open) group.alternated = true;
			const inner = open.at(-1);
			if (inner) inner.alternatives++;
			closed = null;
			afterQuantifier = false;
			atomsSinceVariable = Number.POSITIVE_INFINITY;
			continue;
		}
		const quantifier = readQuantifier(pattern, index);
		if (quantifier) {
			if (!afterQuantifier) {
				if (closed?.quantified) return "nested-quantifier";
				if (closed?.alternated && quantifier.repeatable) return "repeated-alternation";
				if (quantifier.overflow) return "nested-quantifier";
				totalQuantifiers++;
				if (totalQuantifiers > REGEX_MAX_QUANTIFIERS) return "nested-quantifier";
				if (quantifier.range) {
					rangeQuantifiers++;
					if (rangeQuantifiers > REGEX_MAX_RANGE_QUANTIFIERS) return "nested-quantifier";
				}
				atoms += (quantifier.fixed - 1) * (closed ? atoms - closed.start : 1);
				if (quantifier.optional) {
					paths *= 2;
					optionalQuantifiers++;
					if (optionalQuantifiers > REGEX_MAX_OPTIONAL_QUANTIFIERS) return "nested-quantifier";
				}
				if (quantifier.range || quantifier.optional) {
					if (atomsSinceVariable === 1) return "nested-quantifier";
					atomsSinceVariable = 0;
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
		if (char !== "^" && char !== "$") {
			atomsSinceVariable++;
			atoms++;
		}
	}
	if (paths * atoms > REGEX_MAX_STEPS) {
		return paths > 2 ** optionalQuantifiers ? "repeated-alternation" : "nested-quantifier";
	}
	return null;
}

function readQuantifier(
	pattern: string,
	index: number,
): {
	length: number;
	range: boolean;
	optional: boolean;
	/** How many times it always repeats, 1 when that varies. */
	fixed: number;
	repeatable: boolean;
	overflow: boolean;
} | null {
	const char = pattern[index];
	if (char === "+" || char === "*") {
		return { length: 1, range: true, optional: false, fixed: 1, repeatable: true, overflow: false };
	}
	if (char === "?") {
		return {
			length: 1,
			range: false,
			optional: true,
			fixed: 1,
			repeatable: false,
			overflow: false,
		};
	}
	if (char !== "{") return null;
	const match = BOUNDED_QUANTIFIER.exec(pattern.slice(index));
	if (!match) return null;
	const min = Number(match[1]);
	const maxRaw = match[2];
	if (maxRaw === undefined) {
		return {
			length: match[0].length,
			range: false,
			optional: false,
			fixed: min,
			repeatable: min > 1,
			overflow: min > REGEX_MAX_FINITE_BOUND,
		};
	}
	if (maxRaw === "") {
		return {
			length: match[0].length,
			range: true,
			optional: false,
			fixed: 1,
			repeatable: true,
			overflow: min > REGEX_MAX_FINITE_BOUND,
		};
	}
	const max = Number(maxRaw);
	return {
		length: match[0].length,
		range: max > min,
		optional: false,
		fixed: max > min ? 1 : max,
		repeatable: max > 1,
		overflow: max > REGEX_MAX_FINITE_BOUND,
	};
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
