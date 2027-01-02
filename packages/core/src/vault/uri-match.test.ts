import { describe, expect, it } from "vitest";
import type { SubdomainMatchMode } from "../adapters/autofill";
import { loginHosts } from "./autofill-index";
import {
	matchesLegacyUri,
	matchesLogin,
	matchesUri,
	pruneUrlMatches,
	REGEX_PAGE_URL_MAX_LENGTH,
	REGEX_PATTERN_MAX_LENGTH,
	URI_MATCH_TYPES,
	type UriMatchType,
	validateRegex,
} from "./uri-match";
import vectors from "./uri-match.vectors.json";

const STUB_PUBLIC_SUFFIXES = ["com", "net", "org", "com.br", "co.uk"];
const STUB_DEFAULT_PORTS: Readonly<Record<string, string>> = { "http:": "80", "https:": "443" };
const LEGACY_POLICIES: readonly SubdomainMatchMode[] = ["etld1", "exact", "subdomain"];

function stubRegistrableDomain(hostname: string): string | null {
	const labels = hostname.split(".");
	for (let start = 0; start < labels.length; start++) {
		if (!STUB_PUBLIC_SUFFIXES.includes(labels.slice(start).join("."))) continue;
		return start === 0 ? null : labels.slice(start - 1).join(".");
	}
	return null;
}

const options = { registrableDomain: stubRegistrableDomain };

interface VectorRow {
	saved: string;
	match: string | null;
	pageUrl: string;
	legacy?: string;
	expected: boolean;
}

const vectorRows: VectorRow[] = vectors;

function vectorMatches(row: VectorRow): boolean {
	if (row.legacy !== undefined) {
		return matchesLegacyUri(row.saved, row.legacy as SubdomainMatchMode, row.pageUrl, options);
	}
	return matchesUri(row.saved, row.match as UriMatchType, row.pageUrl, options);
}

function legacyOracle(savedUrl: string, policy: SubdomainMatchMode, pageUrl: string): boolean {
	const { hostnames, ports } = loginHosts([savedUrl]);
	const page = new URL(pageUrl);
	const pageHost = page.hostname.toLowerCase();
	const pagePort = page.port || STUB_DEFAULT_PORTS[page.protocol] || "";
	for (const [index, hostname] of hostnames.entries()) {
		const entryHost = hostname.toLowerCase();
		const hostMatches =
			policy === "exact"
				? entryHost === pageHost
				: policy === "subdomain"
					? pageHost === entryHost || pageHost.endsWith(`.${entryHost}`)
					: (stubRegistrableDomain(entryHost) ?? entryHost) ===
						(stubRegistrableDomain(pageHost) ?? pageHost);
		if (!hostMatches) continue;
		const port = policy === "exact" ? (ports?.[index] ?? "") : "";
		if (port === "" || port === pagePort) return true;
	}
	return false;
}

describe("baseDomain", () => {
	it("matches a page on another subdomain of the saved registrable domain", () => {
		expect(
			matchesUri(
				"https://www.99freelas.com.br/",
				"baseDomain",
				"https://app.99freelas.com.br/login",
				options,
			),
		).toBe(true);
	});

	it.each([
		"https://outro.com.br",
		"https://99freelas.com",
		"https://99freelas.com.br.exemplo.com",
	])("does not match %s", (pageUrl) => {
		expect(matchesUri("https://www.99freelas.com.br/", "baseDomain", pageUrl, options)).toBe(false);
	});

	it("reads a saved URI stored without a scheme", () => {
		expect(
			matchesUri("www.99freelas.com.br", "baseDomain", "https://app.99freelas.com.br/", options),
		).toBe(true);
	});

	it("asks the injected lookup for both sides", () => {
		const asked: string[] = [];
		const recording = {
			registrableDomain: (hostname: string) => {
				asked.push(hostname);
				return stubRegistrableDomain(hostname);
			},
		};
		expect(
			matchesUri(
				"https://www.99freelas.com.br/",
				"baseDomain",
				"https://app.99freelas.com.br/",
				recording,
			),
		).toBe(true);
		expect(asked).toEqual(["www.99freelas.com.br", "app.99freelas.com.br"]);
	});

	it("falls back to the hostname when the lookup throws", () => {
		const throwing = {
			registrableDomain: (): string | null => {
				throw new Error("no public suffix list here");
			},
		};
		expect(
			matchesUri("https://nas.invalidtld/", "baseDomain", "https://nas.invalidtld/login", throwing),
		).toBe(true);
		expect(
			matchesUri("https://a.invalidtld/", "baseDomain", "https://b.invalidtld/", throwing),
		).toBe(false);
	});
});

describe("host", () => {
	it("matches the same hostname and port on another scheme", () => {
		expect(
			matchesUri("https://sub.domain.com:4000", "host", "http://sub.domain.com:4000/page", options),
		).toBe(true);
	});

	it("does not match another port", () => {
		expect(
			matchesUri(
				"https://sub.domain.com:4000",
				"host",
				"https://sub.domain.com:5000/page",
				options,
			),
		).toBe(false);
	});

	it("does not match the parent domain", () => {
		expect(matchesUri("https://sub.domain.com:4000", "host", "https://domain.com", options)).toBe(
			false,
		);
	});

	it("normalises a default port away", () => {
		expect(matchesUri("https://example.com:443", "host", "https://example.com/", options)).toBe(
			true,
		);
		expect(matchesUri("http://example.com:80", "host", "http://example.com/", options)).toBe(true);
	});

	it("needs the port on both sides when one names a non-default one", () => {
		expect(matchesUri("https://example.com", "host", "https://example.com:8443/", options)).toBe(
			false,
		);
		expect(matchesUri("https://example.com:4000", "host", "https://example.com/", options)).toBe(
			false,
		);
	});
});

describe("startsWith", () => {
	it("matches a page under the saved prefix", () => {
		expect(
			matchesUri(
				"https://sub.domain.com/path/",
				"startsWith",
				"https://sub.domain.com/path/page.html",
				options,
			),
		).toBe(true);
	});

	it("does not match a page outside it", () => {
		expect(
			matchesUri(
				"https://sub.domain.com/path/",
				"startsWith",
				"https://sub.domain.com/outro",
				options,
			),
		).toBe(false);
	});

	it("compares parsed URLs within the same origin", () => {
		expect(
			matchesUri(
				"https://sub.domain.com/path/",
				"startsWith",
				"https://SUB.DOMAIN.COM/path/page.html",
				options,
			),
		).toBe(true);
		expect(
			matchesUri(
				"sub.domain.com/path/",
				"startsWith",
				"https://sub.domain.com/path/page.html",
				options,
			),
		).toBe(true);
		expect(
			matchesUri(
				"https://example.com",
				"startsWith",
				"https://example.com.evil.net/login",
				options,
			),
		).toBe(false);
		expect(
			matchesUri("https://example.com", "startsWith", "https://example.com/login", options),
		).toBe(true);
	});
});

describe("subdomain", () => {
	it("matches the saved host and its subdomains, never its parent", () => {
		expect(
			matchesUri("https://example.com/", "subdomain", "https://example.com/login", options),
		).toBe(true);
		expect(
			matchesUri("https://example.com/", "subdomain", "https://sub.example.com/login", options),
		).toBe(true);
		expect(
			matchesUri("https://sub.example.com/", "subdomain", "https://example.com/login", options),
		).toBe(false);
		expect(
			matchesUri("https://example.com/", "subdomain", "https://example.com.evil.net/", options),
		).toBe(false);
	});
});

describe("exact", () => {
	it("matches the identical URL", () => {
		expect(
			matchesUri(
				"https://www.google.com/page.html",
				"exact",
				"https://www.google.com/page.html",
				options,
			),
		).toBe(true);
	});

	it("does not match a URL with a query string", () => {
		expect(
			matchesUri(
				"https://www.google.com/page.html",
				"exact",
				"https://www.google.com/page.html?query=123",
				options,
			),
		).toBe(false);
	});

	it("normalizes parsed URLs including trailing slash and host casing", () => {
		expect(matchesUri("https://www.google.com", "exact", "https://www.google.com/", options)).toBe(
			true,
		);
		expect(
			matchesUri(
				"https://www.google.com/page.html",
				"exact",
				"https://WWW.GOOGLE.COM/page.html",
				options,
			),
		).toBe(true);
		expect(
			matchesUri(
				"https://www.google.com:443/page.html",
				"exact",
				"https://www.google.com/page.html",
				options,
			),
		).toBe(true);
	});

	it("is not the legacy hostname policy named exact", () => {
		const saved = "https://sub.domain.com/";
		const pageUrl = "https://sub.domain.com/login";
		expect(matchesUri(saved, "exact", pageUrl, options)).toBe(false);
		expect(matchesLegacyUri(saved, "exact", pageUrl, options)).toBe(true);
	});
});

describe("never", () => {
	it("never matches", () => {
		expect(matchesUri("https://example.com/", "never", "https://example.com/", options)).toBe(
			false,
		);
	});

	it("vetoes the host even when another URI on the same entry matches", () => {
		const entry = {
			urls: ["https://example.com/", "https://admin.example.com/"],
			urlMatches: { "https://admin.example.com/": "never" as const },
		};
		expect(matchesLogin(entry, "https://admin.example.com/login", options)).toBe(false);
		expect(matchesLogin(entry, "https://example.com/login", options)).toBe(true);
		expect(matchesLogin(entry, "https://app.example.com/login", options)).toBe(true);
	});

	it("does not veto another host on the same entry", () => {
		const entry = {
			urls: ["https://a.example.com/", "https://b.other.com/"],
			urlMatches: { "https://a.example.com/": "never" as const },
		};
		expect(matchesLogin(entry, "https://b.other.com/login", options)).toBe(true);
		expect(matchesLogin(entry, "https://a.example.com/login", options)).toBe(false);
	});

	it("is the only rule on an entry that never matches", () => {
		const entry = {
			urls: ["https://a.example.com/"],
			urlMatches: { "https://a.example.com/": "never" as const },
		};
		expect(matchesLogin(entry, "https://a.example.com/", options)).toBe(false);
	});

	it("scopes a ported never veto to that port", () => {
		const entry = {
			urls: ["http://nas.local:5000/", "http://nas.local:9000/"],
			urlMatches: { "http://nas.local:5000/": "never" as const },
		};
		expect(matchesLogin(entry, "http://nas.local:5000/login", options)).toBe(false);
		expect(matchesLogin(entry, "http://nas.local:9000/login", options)).toBe(true);
	});

	it("vetoes every port when the never URL names no port", () => {
		const entry = {
			urls: ["https://admin.example.com/", "https://example.com/"],
			urlMatches: { "https://admin.example.com/": "never" as const },
		};
		expect(matchesLogin(entry, "https://admin.example.com/login", options)).toBe(false);
		expect(matchesLogin(entry, "https://admin.example.com:8443/login", options)).toBe(false);
	});
});

describe("regex", () => {
	it("tests the whole page URL, unanchored and case-insensitive", () => {
		expect(matchesUri("example\\.com", "regex", "https://EXAMPLE.COM/login", options)).toBe(true);
		expect(matchesUri("example\\.com", "regex", "https://evil.com/?x=example.com", options)).toBe(
			true,
		);
	});

	it("honours the anchors the pattern writes", () => {
		expect(
			matchesUri(
				"^https://app\\.example\\.com/",
				"regex",
				"https://app.example.com.evil.com/",
				options,
			),
		).toBe(false);
	});

	it("does not match a stored pattern that does not compile, and does not throw", () => {
		expect(matchesUri("(", "regex", "https://example.com/", options)).toBe(false);
		expect(matchesUri("[a", "regex", "https://example.com/", options)).toBe(false);
	});

	it("does not match a stored pattern with a nested quantifier", () => {
		expect(matchesUri("(a+)+", "regex", "https://example.com/aaaa", options)).toBe(false);
	});

	it("does not match a page URL longer than the cap", () => {
		const overCap = `https://example.com/${"a".repeat(REGEX_PAGE_URL_MAX_LENGTH)}`;
		expect(overCap.length).toBeGreaterThan(REGEX_PAGE_URL_MAX_LENGTH);
		expect(matchesUri("a", "regex", overCap, options)).toBe(false);
	});

	it("matches a page URL exactly at the cap", () => {
		expect(REGEX_PAGE_URL_MAX_LENGTH).toBe(512);
		const atCap = "a".repeat(REGEX_PAGE_URL_MAX_LENGTH);
		expect(matchesUri("a", "regex", atCap, options)).toBe(true);
	});
});

describe("edge cases", () => {
	it("keeps an IP address matching itself", () => {
		expect(
			matchesUri("http://192.168.1.10:8080/", "baseDomain", "http://192.168.1.10:9000/", options),
		).toBe(true);
		expect(
			matchesUri("http://192.168.1.10:8080", "host", "http://192.168.1.10:8080/login", options),
		).toBe(true);
		expect(
			matchesUri("http://192.168.1.10:8080", "host", "http://192.168.1.10:9000/login", options),
		).toBe(false);
		expect(matchesUri("http://192.168.1.10/", "baseDomain", "http://192.168.1.11/", options)).toBe(
			false,
		);
	});

	it("keeps localhost matching itself", () => {
		expect(
			matchesUri("http://localhost:3000/", "baseDomain", "http://localhost:8080/login", options),
		).toBe(true);
		expect(matchesUri("http://localhost:3000", "host", "http://localhost:3000/", options)).toBe(
			true,
		);
		expect(matchesUri("http://localhost:3000", "host", "http://localhost:3001/", options)).toBe(
			false,
		);
		expect(
			matchesUri("http://localhost:3000/", "baseDomain", "http://otherhost:3000/", options),
		).toBe(false);
	});

	it("reads a saved URI stored without a scheme", () => {
		expect(
			matchesUri("sub.domain.com:4000", "host", "http://sub.domain.com:4000/page", options),
		).toBe(true);
		expect(
			matchesUri(
				"www.99freelas.com.br",
				"baseDomain",
				"https://app.99freelas.com.br/login",
				options,
			),
		).toBe(true);
		expect(
			matchesUri(
				"sub.domain.com/path/",
				"startsWith",
				"https://sub.domain.com/path/page.html",
				options,
			),
		).toBe(true);
		expect(matchesUri("nas.local:80", "host", "http://nas.local/", options)).toBe(true);
		expect(matchesUri("nas.local:80", "host", "https://nas.local/", options)).toBe(false);
	});

	it("never matches an invalid saved URL", () => {
		expect(matchesUri("not a url", "baseDomain", "https://example.com/", options)).toBe(false);
		expect(matchesUri("not a url", "host", "https://example.com/", options)).toBe(false);
		expect(matchesUri("https://example.com/", "baseDomain", "not a url", options)).toBe(false);
		expect(matchesUri("https://example.com/", "host", "not a url", options)).toBe(false);
	});

	it("never matches a stored invalid regex", () => {
		expect(matchesUri("(", "regex", "https://example.com/", options)).toBe(false);
		expect(matchesUri("[a-", "regex", "https://example.com/", options)).toBe(false);
		expect(matchesUri("a**", "regex", "https://example.com/", options)).toBe(false);
	});

	it("never matches an empty saved URI or an empty page URL", () => {
		for (const match of URI_MATCH_TYPES) {
			expect(matchesUri("", match, "https://example.com/", options)).toBe(false);
			expect(matchesUri("https://example.com/", match, "", options)).toBe(false);
			expect(matchesUri("", match, "", options)).toBe(false);
		}
	});
});

describe("validateRegex", () => {
	it("accepts a plain pattern", () => {
		expect(validateRegex("^https://example\\.com/")).toBeNull();
		expect(validateRegex("https?://(www\\.)?example\\.com")).toBeNull();
		expect(validateRegex("^https://[a-z0-9-]+\\.example\\.com/(login|auth)")).toBeNull();
		expect(validateRegex("^https?://(www\\.|app\\.)?example\\.com/[\\w-]+$")).toBeNull();
		expect(validateRegex("^https?://(www\\.)?example\\.com/a?/b?/[\\w-]+$")).toBeNull();
		expect(validateRegex("^https?://example\\.com/login/?$")).toBeNull();
	});

	it.each([
		"(?:a)+",
		"(?:abc)?",
		"(?:example)",
		"(?<name>example)",
		"(?=https)",
		"(?!evil)",
		"(?<=/)",
		"(?<!x)",
	])("reads the group prefix of %s as syntax, not as a quantifier", (pattern) => {
		expect(validateRegex(pattern)).toBeNull();
	});

	it("rejects a pattern that does not compile", () => {
		expect(validateRegex("(")).toBe("syntax");
		expect(validateRegex("[a")).toBe("syntax");
		expect(validateRegex("a**")).toBe("syntax");
	});

	it("rejects an empty pattern, which would match every page", () => {
		expect(validateRegex("")).toBe("empty");
	});

	it.each([
		"(a+)+",
		"(a*)*",
		"(a+)*",
		"(a*)+",
		"(\\w+\\s?)+",
		"(a{2,3})+",
		"(a{2}){3}",
		"((a+))+",
		"(?:(?:a+))+",
		"(?:a+)+",
		"(?<name>a+)+",
		"(?=a+)+",
		"([a-z]+)*",
		"(a+)?",
	])("rejects the nested quantifier %s", (pattern) => {
		expect(validateRegex(pattern)).toBe("nested-quantifier");
	});

	it.each(["(a|aa)+", "(a|a)+", "(?:com|net)+"])(
		"rejects the repeated alternation %s",
		(pattern) => {
			expect(validateRegex(pattern)).toBe("repeated-alternation");
		},
	);

	it("allows optional alternation groups", () => {
		expect(validateRegex("^https://(www\\.|app\\.)?example\\.com")).toBeNull();
		expect(
			matchesUri(
				"^https://(www\\.|app\\.)?example\\.com",
				"regex",
				"https://app.example.com/login",
				options,
			),
		).toBe(true);
	});

	it("reads a quantifier inside a character class as a literal", () => {
		expect(validateRegex("^https://example\\.com/[+*?]+$")).toBeNull();
	});

	it("reads an escaped quantifier as a literal", () => {
		expect(validateRegex("^https://example\\.com/\\++$")).toBeNull();
	});

	it("reads a brace that is not a quantifier as a literal", () => {
		expect(validateRegex("^https://example\\.com/\\{2\\}$")).toBeNull();
		expect(validateRegex("a{,3}")).toBeNull();
	});

	it("rejects patterns longer than REGEX_PATTERN_MAX_LENGTH", () => {
		expect(validateRegex("a".repeat(REGEX_PATTERN_MAX_LENGTH))).toBeNull();
		expect(validateRegex("a".repeat(REGEX_PATTERN_MAX_LENGTH + 1))).toBe("syntax");
	});

	it.each(["^(a+)\\1+b$", "^(?=(a+))\\1+b$", "(?<g>a)\\k<g>", "(a)\\1"])(
		"rejects backreference pattern %s",
		(pattern) => {
			expect(validateRegex(pattern)).toBe("syntax");
		},
	);

	it.each([
		"a?".repeat(35) + "a".repeat(35),
		"\\w*1\\w*1?1?1?1?1?1?1?1?!",
		"\\w*1\\w{0,100}1\\w{0,100}!",
		"a{0,10}b{0,10}!",
		"[a-z]+\\.[a-z]{2,4}",
		"^https://[a-z0-9-]+\\.example\\.com/[a-z]{1,20}$",
		"a?b?c?d?e?",
		"a?aa?aa?aa?aa?",
		"a{0,1}aa{0,1}aa{0,1}aa{0,1}aa{0,1}a",
		"^https://[a-z0-9-]+\\.example\\.com/[a-z]+$",
		".*.*.*.*.*.*b$",
		"a+a+a+a+a+b$",
		".*.*b$",
		"a+a+b$",
		"a{1,}b{1,}c{1,}d$",
		`${"[a-z]{0,20}".repeat(5)}!`,
		"a{101}",
	])("rejects ReDoS quantifier bypass %s", (pattern) => {
		expect(validateRegex(pattern)).toBe("nested-quantifier");
		expect(matchesUri(pattern, "regex", `https://example.com/${"a".repeat(40)}`, options)).toBe(
			false,
		);
	});

	// Each choice multiplies the ways through a pattern, and every way pays for what follows it.
	it.each([
		"(1|1)".repeat(30) + "!",
		"(1|(1|1))".repeat(10) + "!",
		`\\w*${"(1|1)".repeat(4)}\\w{100}!`,
		"\\w*1?\\w1?\\w1?\\w1?\\w\\w{100}!",
		"\\w*(1|1)(abcdefghij){51}!",
	])("rejects choices that multiply: %s", (pattern) => {
		expect(validateRegex(pattern)).not.toBeNull();
		expect(matchesUri(pattern, "regex", `https://example.com/${"1".repeat(480)}`, options)).toBe(
			false,
		);
	});

	it.each([
		"^https?://(www\\.|app\\.)?example\\.(com|org|net)/",
		"^https://(www|app|admin|login|auth)\\.example\\.com/.*",
		["a", "b", "c", "d", "e"].map((h) => `^https://${h}\\.example\\.com/login`).join("|"),
	])("still accepts a list of names: %s", (pattern) => {
		expect(validateRegex(pattern)).toBeNull();
	});
});

describe("legacy subdomainMatch policies", () => {
	it.each([
		{
			policy: "etld1" as const,
			saved: "https://www.99freelas.com.br/",
			pageUrl: "https://app.99freelas.com.br/login",
			expected: true,
		},
		{
			policy: "etld1" as const,
			saved: "https://www.99freelas.com.br/",
			pageUrl: "https://outro.com.br",
			expected: false,
		},
		{
			policy: "etld1" as const,
			saved: "https://www.99freelas.com.br/",
			pageUrl: "https://99freelas.com",
			expected: false,
		},
		{
			policy: "etld1" as const,
			saved: "https://www.99freelas.com.br/",
			pageUrl: "https://99freelas.com.br.exemplo.com",
			expected: false,
		},
		{
			policy: "etld1" as const,
			saved: "http://nas.local:5000/",
			pageUrl: "http://nas.local:9000/",
			expected: true,
		},
		{
			policy: "exact" as const,
			saved: "https://sub.domain.com/",
			pageUrl: "https://sub.domain.com/login",
			expected: true,
		},
		{
			policy: "exact" as const,
			saved: "https://sub.domain.com/",
			pageUrl: "https://app.sub.domain.com/",
			expected: false,
		},
		{
			policy: "exact" as const,
			saved: "http://nas.local:5000/",
			pageUrl: "http://nas.local:5000/",
			expected: true,
		},
		{
			policy: "exact" as const,
			saved: "http://nas.local:5000/",
			pageUrl: "http://nas.local:9000/",
			expected: false,
		},
		{
			policy: "exact" as const,
			saved: "http://nas.local/",
			pageUrl: "http://nas.local:9000/",
			expected: true,
		},
		{
			policy: "exact" as const,
			saved: "https://nas.local:443/",
			pageUrl: "http://nas.local:8080/",
			expected: true,
		},
		{
			policy: "subdomain" as const,
			saved: "https://domain.com/",
			pageUrl: "https://app.domain.com/",
			expected: true,
		},
		{
			policy: "subdomain" as const,
			saved: "https://domain.com/",
			pageUrl: "https://domain.com/",
			expected: true,
		},
		{
			policy: "subdomain" as const,
			saved: "https://domain.com/",
			pageUrl: "https://notdomain.com/",
			expected: false,
		},
		{
			policy: "subdomain" as const,
			saved: "https://domain.com/",
			pageUrl: "https://domain.com.evil.com/",
			expected: false,
		},
	])("$policy: $saved against $pageUrl", ({ policy, saved, pageUrl, expected }) => {
		expect(matchesLegacyUri(saved, policy, pageUrl, options)).toBe(expected);
	});

	it("treats an absent policy as etld1", () => {
		expect(
			matchesLegacyUri(
				"https://www.99freelas.com.br/",
				undefined,
				"https://app.99freelas.com.br/login",
				options,
			),
		).toBe(true);
		expect(
			matchesLegacyUri("https://www.99freelas.com.br/", undefined, "https://outro.com.br", options),
		).toBe(false);
	});

	it.each(LEGACY_POLICIES)("agrees with the index projection under %s", (policy) => {
		const savedUrls = [
			"https://www.99freelas.com.br/",
			"https://sub.domain.com:4000",
			"http://nas.local:5000/",
			"http://nas.local/",
			"https://nas.local:443/",
			"nas.local:5000",
			"example.com",
			"http://192.168.1.10:8080",
			"androidapp://com.example.app",
			"not a url",
			"",
		];
		const pageUrls = [
			"https://app.99freelas.com.br/login",
			"https://sub.domain.com:4000/page",
			"http://nas.local:9000/",
			"http://nas.local/",
			"http://192.168.1.10:8080/",
			"https://example.com/",
		];
		for (const savedUrl of savedUrls) {
			for (const pageUrl of pageUrls) {
				expect(matchesLegacyUri(savedUrl, policy, pageUrl, options)).toBe(
					legacyOracle(savedUrl, policy, pageUrl),
				);
			}
		}
	});
});

describe("matchesLogin", () => {
	it("lets an explicit rule win over the legacy policy", () => {
		const entry = {
			urls: ["https://app.example.com/"],
			urlMatches: { "https://app.example.com/": "exact" as const },
			subdomainMatch: "etld1" as const,
		};
		expect(matchesLogin(entry, "https://app.example.com/", options)).toBe(true);
		expect(matchesLogin(entry, "https://other.example.com/", options)).toBe(false);
	});

	it("falls back to the legacy policy when the URI has no rule", () => {
		const entry = {
			urls: ["https://app.example.com/"],
			urlMatches: { "https://other.example.com/": "never" as const },
			subdomainMatch: "exact" as const,
		};
		expect(matchesLogin(entry, "https://app.example.com/login", options)).toBe(true);
		expect(matchesLogin(entry, "https://sub.app.example.com/", options)).toBe(false);
	});

	it("falls back to base domain when the entry carries neither", () => {
		const entry = { urls: ["https://www.99freelas.com.br/"] };
		expect(matchesLogin(entry, "https://app.99freelas.com.br/login", options)).toBe(true);
		expect(matchesLogin(entry, "https://outro.com.br", options)).toBe(false);
	});

	it("ignores a rule for a URL the entry no longer has", () => {
		const entry = {
			urls: ["https://app.example.com/"],
			urlMatches: { "https://gone.example.com/": "never" as const },
		};
		expect(matchesLogin(entry, "https://app.example.com/login", options)).toBe(true);
	});

	it("ignores a stored rule this build does not know", () => {
		const urlMatches = JSON.parse('{"https://app.example.com/":"somethingElse"}') as Record<
			string,
			UriMatchType
		>;
		const entry = {
			urls: ["https://app.example.com/"],
			urlMatches,
			subdomainMatch: "etld1" as const,
		};
		expect(matchesLogin(entry, "https://other.example.com/", options)).toBe(true);
	});

	it("matches when any URI matches", () => {
		const entry = { urls: ["https://a.example.com/", "https://b.other.com/"] };
		expect(matchesLogin(entry, "https://b.other.com/login", options)).toBe(true);
		expect(matchesLogin(entry, "https://c.unrelated.com/login", options)).toBe(false);
	});

	it("is false for an entry with no URLs", () => {
		expect(matchesLogin({ urls: [] }, "https://example.com/", options)).toBe(false);
	});
});

describe("pruneUrlMatches", () => {
	it("drops a rule for a URL the entry no longer has", () => {
		expect(
			pruneUrlMatches({ "https://a.example.com/": "host", "https://b.example.com/": "never" }, [
				"https://a.example.com/",
			]),
		).toEqual({ "https://a.example.com/": "host" });
	});

	it("keeps every rule when every URL is still there", () => {
		expect(
			pruneUrlMatches({ "https://a.example.com/": "host", "https://b.example.com/": "never" }, [
				"https://a.example.com/",
				"https://b.example.com/",
			]),
		).toEqual({ "https://a.example.com/": "host", "https://b.example.com/": "never" });
	});

	it("is undefined when nothing is left to keep", () => {
		expect(pruneUrlMatches({ "https://a.example.com/": "host" }, [])).toBeUndefined();
		expect(pruneUrlMatches(undefined, ["https://a.example.com/"])).toBeUndefined();
	});

	it("handles prototype property names safely as literal keys", () => {
		const protoKey = "__proto__";
		const raw = JSON.parse('{"__proto__":"never","toString":"exact"}') as Record<
			string,
			UriMatchType
		>;
		const pruned = pruneUrlMatches(raw, [protoKey, "toString"]);
		expect(pruned).toBeDefined();
		expect(Object.getPrototypeOf(pruned)).toBeNull();
		expect(Object.hasOwn(pruned as object, protoKey)).toBe(true);
		expect(pruned?.[protoKey]).toBe("never");
		expect(pruned?.toString).toBe("exact");
	});
});

describe("never throws", () => {
	const inputs = [
		"",
		" ",
		"not a url",
		"http://",
		"https://[",
		"://",
		"javascript:alert(1)",
		"mailto:someone@example.com",
		"androidapp://com.example.app",
		"192.168.1.10",
		"localhost",
		"https://example.com:99999",
		"https://example.com/%",
		"[",
		"(a+)+",
		"\\",
		"https://user:pass@example.com/path?q=1#f",
	];

	it.each(URI_MATCH_TYPES)("returns a boolean for every input under %s", (match) => {
		for (const saved of inputs) {
			for (const page of inputs) {
				expect(typeof matchesUri(saved, match, page, options)).toBe("boolean");
			}
		}
	});

	it.each(LEGACY_POLICIES)("returns a boolean for every input under legacy %s", (policy) => {
		for (const saved of inputs) {
			for (const page of inputs) {
				expect(typeof matchesLegacyUri(saved, policy, page, options)).toBe("boolean");
			}
		}
	});

	it("returns a boolean for every input through matchesLogin", () => {
		for (const saved of inputs) {
			for (const page of inputs) {
				expect(typeof matchesLogin({ urls: [saved] }, page, options)).toBe("boolean");
			}
		}
	});
});

describe("uri-match.vectors.json", () => {
	it("names a rule this build knows on every row", () => {
		for (const row of vectorRows) {
			if (row.legacy === undefined) {
				expect(URI_MATCH_TYPES).toContain(row.match);
			} else {
				expect(LEGACY_POLICIES).toContain(row.legacy);
				expect(row.match).toBeNull();
			}
		}
	});

	it.each(vectorRows)("$saved | $match | $legacy | $pageUrl", (row) => {
		expect(vectorMatches(row)).toBe(row.expected);
	});
});
