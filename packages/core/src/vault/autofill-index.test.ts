import { describe, expect, it } from "vitest";
import type { LoginIndexEntry } from "../adapters/autofill";
import type { Entry } from "../hooks/useVault";
import { loginHosts, loginUriProjection, toAutofillIndex } from "./autofill-index";
import type { UriMatchType } from "./uri-match";

describe("loginHosts", () => {
	it("lines each URL's port up with its hostname", () => {
		expect(
			loginHosts([
				"http://nas.local:5000/webman",
				"androidapp://com.synology.dsfile",
				"",
				"https://nas.local",
				"http://[fe80::1]:8080/",
			]),
		).toEqual({
			hostnames: ["nas.local", "nas.local", "[fe80::1]"],
			ports: ["5000", "", "8080"],
		});
	});

	it("leaves ports out when no URL names one", () => {
		expect(loginHosts(["https://example.com/login", "example.org"])).toEqual({
			hostnames: ["example.com", "example.org"],
		});
	});

	it("reads a bare host with a port as https", () => {
		expect(loginHosts(["example.com:1234", "localhost:8080/admin", "192.168.1.10:5000"])).toEqual({
			hostnames: ["example.com", "localhost", "192.168.1.10"],
			ports: ["1234", "8080", "5000"],
		});
	});

	it("reads a scheme's own default port as none", () => {
		expect(loginHosts(["https://nas.local:443", "http://nas.local:80"])).toEqual({
			hostnames: ["nas.local", "nas.local"],
		});
		expect(loginHosts(["http://nas.local:443"]).ports).toEqual(["443"]);
	});
});

describe("toAutofillIndex", () => {
	it("projects an identity without its custom fields or notes, and skips an archived one", () => {
		const identity = {
			type: "identity",
			id: "i1",
			name: "Jane",
			person: { first: "Jane", last: "Doe" },
			email: "jane@example.com",
			address: { city: "Toronto", country: "CA" },
			birthday: "1990-08-15",
			notes: "private",
			customFields: [{ key: "Passport", value: "X123" }],
		} as unknown as Entry;
		const archived = { ...identity, id: "i2", archivedAt: 1 } as unknown as Entry;
		expect(toAutofillIndex([identity, archived])).toEqual([
			{
				type: "identity",
				id: "i1",
				name: "Jane",
				person: { first: "Jane", last: "Doe" },
				email: "jane@example.com",
				address: { city: "Toronto", country: "CA" },
				birthday: "1990-08-15",
			},
		]);
	});

	it("fills a login's Login ID as its username, and never fills recovery codes by name", () => {
		const login = {
			type: "login",
			id: "l1",
			name: "Example",
			urls: ["https://example.com"],
			username: "albert",
			password: "pw",
			customFields: [
				{ key: "Codes", value: "a1\nb2", hidden: true, type: "codes" },
				{ key: "Private mail", value: "a@example.org", type: "login-id" },
				{ key: "Account", value: "4471", type: "link" },
				{ key: "PIN", value: "1234", hidden: true },
			],
		} as unknown as Entry;
		expect(toAutofillIndex([login])[0]).toMatchObject({
			username: "a@example.org",
			customFields: [
				{ key: "Account", value: "4471" },
				{ key: "PIN", value: "1234" },
			],
		});
	});

	it("carries a login's ports into its index entry", () => {
		const login = {
			type: "login",
			id: "dsm",
			name: "DSM",
			urls: ["http://192.168.1.10:5000"],
			username: "admin",
			password: "pw",
			subdomainMatch: "exact",
		} as unknown as Entry;
		expect(toAutofillIndex([login])[0]).toMatchObject({
			hostnames: ["192.168.1.10"],
			ports: ["5000"],
			subdomainMatch: "exact",
		});
	});

	// The macOS suggestions rank a site's logins by it, the latest first.
	it("carries when a login was last used", () => {
		const login = {
			type: "login",
			id: "gh",
			name: "GitHub",
			urls: ["https://github.com"],
			username: "me",
			password: "pw",
			lastUsedAt: 1_700_000_000_000,
		} as unknown as Entry;
		expect(toAutofillIndex([login])[0]).toMatchObject({ lastUsedAt: 1_700_000_000_000 });
	});

	it("drops bramble.sh passkeys from the index but keeps the entry's others", () => {
		const pk = (credentialId: string, rpId: string) => ({
			credentialId,
			rpId,
			userHandle: "dXNlcg",
			alg: -7,
			publicKeyCose: "pk",
			privateKey: "sk",
			signCount: 0,
			createdAt: 0,
		});
		const both = {
			type: "login",
			id: "both",
			name: "Both",
			urls: ["https://example.com"],
			username: "u",
			password: "p",
			passkeys: [pk("unlock", "bramble.sh"), pk("site", "example.com")],
		} as unknown as Entry;
		const onlyUnlock = {
			type: "login",
			id: "only",
			name: "Vault",
			urls: [],
			username: "vault@local",
			password: "",
			passkeys: [pk("unlock2", "bramble.sh")],
		} as unknown as Entry;
		const [a, b] = toAutofillIndex([both, onlyUnlock]) as {
			passkeys?: { credentialId: string }[];
		}[];
		expect(a?.passkeys?.map((p) => p.credentialId)).toEqual(["site"]);
		expect(b?.passkeys).toBeUndefined();
	});

	it("projects an unlock-key entry as its own item, for the macOS AutoFill extension only", () => {
		const passkey = {
			credentialId: "Y2lk",
			rpId: "bramble.sh",
			userHandle: "dWg=",
			alg: -7,
			publicKeyCose: "pk",
			privateKey: "sk",
			signCount: 0,
			createdAt: 0,
		};
		const entry = { id: "u", type: "unlock-key", name: "bramble.sh", passkey } as unknown as Entry;
		expect(toAutofillIndex([entry])).toEqual([{ type: "unlock-key", id: "u", passkey }]);
	});
});

const loginEntry = (over: Record<string, unknown>): Entry =>
	({
		type: "login",
		id: "l1",
		name: "Example",
		username: "u",
		password: "p",
		urls: [],
		...over,
	}) as unknown as Entry;

const projected = (over: Record<string, unknown>): LoginIndexEntry =>
	toAutofillIndex([loginEntry(over)])[0] as LoginIndexEntry;

const RULE_CASES: { match: UriMatchType; hostnames: string[] }[] = [
	{ match: "exact", hostnames: [] },
	{ match: "startsWith", hostnames: [] },
	{ match: "regex", hostnames: [] },
	{ match: "never", hostnames: [] },
	{ match: "baseDomain", hostnames: ["example.com"] },
	{ match: "host", hostnames: ["example.com"] },
];

describe("per-URI match rules", () => {
	it("projects a login with no urlMatches exactly as loginHosts does", () => {
		const urls = [
			"http://nas.local:5000/webman",
			"androidapp://com.synology.dsfile",
			"https://example.com/login",
			"example.org",
		];
		const entry = projected({ urls });
		expect({ hostnames: entry.hostnames, ports: entry.ports }).toEqual(loginHosts(urls));
		expect(entry.hostnames).toEqual(["nas.local", "example.com", "example.org"]);
		expect(entry.ports).toEqual(["5000", "", ""]);
	});

	it("leaves a legacy subdomainMatch login's hostnames alone", () => {
		for (const subdomainMatch of ["etld1", "exact", "subdomain"] as const) {
			const entry = projected({ urls: ["http://nas.local:5000"], subdomainMatch });
			expect(entry).toMatchObject({
				hostnames: ["nas.local"],
				ports: ["5000"],
				subdomainMatch,
			});
		}
	});

	it.each(RULE_CASES)(
		"hands a host-only matcher a $match URI's hostnames",
		({ match, hostnames }) => {
			const url = "https://example.com/login";
			const entry = projected({ urls: [url], urlMatches: { [url]: match } });
			expect(entry.hostnames).toEqual(hostnames);
			expect(entry.uris).toStrictEqual([{ url, match }]);
		},
	);

	it("keeps a URI whose stored rule this build does not know", () => {
		const url = "https://example.com";
		const entry = projected({ urls: [url], urlMatches: { [url]: "hostname" } });
		expect(entry.hostnames).toEqual(["example.com"]);
		expect(entry.uris).toStrictEqual([{ url }]);
	});

	it("ignores a rule the entry inherits rather than stores", () => {
		const url = "https://example.com";
		const urlMatches = Object.create({ [url]: "never" }) as Record<string, UriMatchType>;
		const entry = projected({ urls: [url], urlMatches });
		expect(entry.hostnames).toEqual(["example.com"]);
		expect(entry.uris).toStrictEqual([{ url }]);
	});

	it("carries every saved URI, with a rule only where one is set", () => {
		const urls = [
			"https://example.com/login",
			"https://other.example",
			"androidapp://com.example.app",
			"",
		];
		const entry = projected({
			urls,
			urlMatches: { "https://other.example": "startsWith" },
		});
		expect(entry.uris).toStrictEqual([
			{ url: "https://example.com/login" },
			{ url: "https://other.example", match: "startsWith" },
			{ url: "androidapp://com.example.app" },
			{ url: "" },
		]);
		expect(entry.hostnames).toEqual(["example.com"]);
	});

	it("keeps each port lined up with the hostname that survived", () => {
		const entry = projected({
			urls: ["http://nas.local:5000", "https://example.com:8443"],
			urlMatches: { "http://nas.local:5000": "exact" },
		});
		expect(entry).toMatchObject({ hostnames: ["example.com"], ports: ["8443"] });
	});

	it("still projects a login whose every URI needs the page URL", () => {
		const over = {
			urls: ["https://example.com", "https://other.example"],
			urlMatches: {
				"https://example.com": "exact",
				"https://other.example": "regex",
			},
		};
		expect(() => toAutofillIndex([loginEntry(over)])).not.toThrow();
		const entry = projected(over);
		expect(entry.hostnames).toEqual([]);
		expect(entry.ports).toBeUndefined();
		expect(entry.uris).toStrictEqual([
			{ url: "https://example.com", match: "exact" },
			{ url: "https://other.example", match: "regex" },
		]);
	});

	it("projects subdomainMatch exact when every offerable host-only URL is explicitly host", () => {
		const single = projected({
			urls: ["https://admin.example.com:8443"],
			urlMatches: { "https://admin.example.com:8443": "host" },
		});
		expect(single.subdomainMatch).toBe("exact");

		const withFullPageAndApp = projected({
			urls: [
				"https://admin.example.com",
				"https://other.example.com/login",
				"androidapp://com.example.app",
			],
			urlMatches: {
				"https://admin.example.com": "host",
				"https://other.example.com/login": "exact",
			},
		});
		expect(withFullPageAndApp.subdomainMatch).toBe("exact");

		const mixedWithDefault = projected({
			urls: ["https://admin.example.com", "https://example.org"],
			urlMatches: { "https://admin.example.com": "host" },
		});
		expect(mixedWithDefault.subdomainMatch).toBeUndefined();
	});
});

describe("loginUriProjection", () => {
	it("gives the extension background the shape the popup pushes", () => {
		expect(
			loginUriProjection({
				urls: ["https://example.com/a", "http://nas.local:5000"],
				urlMatches: { "https://example.com/a": "exact" },
			}),
		).toStrictEqual({
			hostnames: ["nas.local"],
			ports: ["5000"],
			uris: [{ url: "https://example.com/a", match: "exact" }, { url: "http://nas.local:5000" }],
		});
	});
});
