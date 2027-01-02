import { i18n } from "@lingui/core";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { LoginEntryData, PasskeyCredential } from "../../hooks/useVault";
import { loginMode } from "./login";

// row() labels its copy actions through Lingui, which refuses to translate without an active
// locale. Empty catalog: each `msg` descriptor carries its source string as the fallback.
beforeAll(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
});

const passkey = (credentialId: string): PasskeyCredential => ({
	credentialId,
	rpId: "github.com",
	userHandle: "dXNlcg",
	userName: "octocat",
	alg: -7,
	publicKeyCose: "pk",
	privateKey: "sk",
	signCount: 0,
	createdAt: 0,
});

const base: LoginEntryData = {
	type: "login",
	name: "GitHub",
	urls: ["https://github.com"],
	username: "octocat",
	password: "pw",
	passkeys: [passkey("a"), passkey("b")],
};

describe("loginMode passkeys round-trip", () => {
	it("carries passkeys through toForm -> toEntry on an unrelated edit (no data loss)", () => {
		const form = loginMode.toForm(base);
		expect(form.passkeys).toHaveLength(2);
		form.password = "changed"; // edit something else, then save
		const entry = loginMode.toEntry(form) as LoginEntryData;
		expect(entry.password).toBe("changed");
		expect(entry.passkeys).toHaveLength(2);
	});

	it("drops a removed passkey, and omits the field when none remain", () => {
		const form = loginMode.toForm(base);
		form.passkeys = form.passkeys.filter((p: PasskeyCredential) => p.credentialId !== "a");
		expect((loginMode.toEntry(form) as LoginEntryData).passkeys).toEqual([passkey("b")]);
		form.passkeys = [];
		expect((loginMode.toEntry(form) as LoginEntryData).passkeys).toBeUndefined();
	});

	it("a login without passkeys stays undefined", () => {
		const form = loginMode.toForm({ ...base, passkeys: undefined });
		expect(form.passkeys).toEqual([]);
		expect((loginMode.toEntry(form) as LoginEntryData).passkeys).toBeUndefined();
	});
});

describe("loginMode row copy items", () => {
	// The row's copy menu offers username, password, and (when there is one) the current
	// verification code. `row()` is memoized on the entry list in VaultHomeRoute, so a code
	// resolved when the row was projected would still be served minutes later, long past its
	// 30-second step. Hence the thunk, and hence this test.
	// row() takes a stored Entry (the data plus its id), not the bare form data.
	const asEntry = (data: LoginEntryData) => ({ ...data, id: "e1" });
	const withTotp = (totp: string) => asEntry({ ...base, totp });
	const items = (entry: ReturnType<typeof asEntry>) => loginMode.row(entry).copyItems;
	const labels = (entry: ReturnType<typeof asEntry>) => items(entry).map((i) => i.label);
	const find = (entry: ReturnType<typeof asEntry>, label: string) =>
		items(entry).find((i) => i.label === label);

	it("offers the verification code when the entry has an authenticator key", () => {
		expect(labels(withTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"))).toContain("verification code");
	});

	it("omits it when there is no key at all", () => {
		expect(labels(asEntry(base))).toEqual(["username", "password"]);
		expect(labels(withTotp(""))).toEqual(["username", "password"]);
	});

	it("omits it when the key can't generate codes, rather than offering a broken action", () => {
		// The detail view shows an "invalid key" state for these; the menu just stays quiet.
		expect(labels(withTotp("not-a-secret!!"))).toEqual(["username", "password"]);
	});

	it("generates the code on use, not when the row is built", () => {
		const item = find(withTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"), "verification code");
		expect(typeof item?.value).toBe("function");
		const resolve = item?.value as () => string;
		expect(resolve()).toMatch(/^\d{6}$/);
	});

	it("follows the clock, so a stale row still copies the current code", () => {
		const item = find(withTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"), "verification code");
		const resolve = item?.value as () => string;
		const spy = vi.spyOn(Date, "now");
		try {
			spy.mockReturnValue(59_000); // RFC 6238 vector time, SHA-1/6 digits
			const first = resolve();
			spy.mockReturnValue(1_111_111_109_000);
			const later = resolve();
			expect(first).not.toBe(later); // a captured string could not have changed
		} finally {
			spy.mockRestore();
		}
	});

	it("still offers username and password without a key", () => {
		expect(items(asEntry(base)).map((i) => i.value)).toEqual(["octocat", "pw"]);
	});
});

describe("loginMode row open-website link", () => {
	const launch = (urls: string[]) => loginMode.row({ ...base, urls, id: "e1" }).launchUrl;

	it("opens the first website that is a web address", () => {
		expect(launch(["androidapp://com.github.android", "github.com"])).toBe("https://github.com/");
	});

	it("offers none for an app-only, regex-only, or website-less login", () => {
		expect(launch(["androidapp://com.github.android"])).toBeUndefined();
		expect(launch([])).toBeUndefined();
		expect(
			loginMode.row({
				...base,
				id: "e1",
				urls: ["^https://example\\.com/login"],
				urlMatches: { "^https://example\\.com/login": "regex" },
			}).launchUrl,
		).toBeUndefined();
		expect(
			loginMode.row({
				...base,
				id: "e1",
				urls: ["^https://example\\.com/login", "https://example.com"],
				urlMatches: { "^https://example\\.com/login": "regex" },
			}).launchUrl,
		).toBe("https://example.com/");
	});
});

// #213: a login started from a page (the toolbar's Add, or the dropdown's New login) is named
// after the site, so saving one more for it takes only the username and password.
describe("loginMode new form seeded from a page", () => {
	it("names the login after the site's host", () => {
		const form = loginMode.emptyForm({ defaultUrl: "https://www.github.com" });
		expect(form.name).toBe("github.com");
		expect(form.urls).toEqual([{ value: "https://www.github.com" }]);
	});

	it("keeps a non-default port out of the name", () => {
		expect(loginMode.emptyForm({ defaultUrl: "http://router.lan:8080" }).name).toBe("router.lan");
	});

	it("starts unnamed without a page", () => {
		expect(loginMode.emptyForm({}).name).toBe("");
		expect(loginMode.emptyForm({ defaultUrl: "" }).name).toBe("");
	});
});

describe("loginMode urlMatches round-trip", () => {
	it("preserves explicit urlMatches and omits default rows", () => {
		const entry: LoginEntryData = {
			...base,
			urls: ["https://a.example", "https://b.example/login", "https://c.example"],
			urlMatches: {
				"https://b.example/login": "exact",
				"https://c.example": "never",
			},
		};
		const form = loginMode.toForm(entry);
		expect(form.urls).toEqual([
			{ value: "https://a.example" },
			{ value: "https://b.example/login", match: "exact" },
			{ value: "https://c.example", match: "never" },
		]);
		const out = loginMode.toEntry(form) as LoginEntryData;
		expect(out.urls).toEqual(["https://a.example", "https://b.example/login", "https://c.example"]);
		expect(out.urlMatches).toEqual({
			"https://b.example/login": "exact",
			"https://c.example": "never",
		});
	});

	it("prunes stale urlMatches when a URL is removed, edited, or blanked", () => {
		const entry: LoginEntryData = {
			...base,
			urls: ["https://a.example", "https://b.example"],
			urlMatches: {
				"https://a.example": "host",
				"https://b.example": "exact",
			},
		};
		const form = loginMode.toForm(entry);
		form.urls = [{ value: "  https://renamed.example  ", match: "host" }, { value: "   " }];
		const out = loginMode.toEntry(form) as LoginEntryData;
		expect(out.urls).toEqual(["https://renamed.example"]);
		expect(out.urlMatches).toEqual({ "https://renamed.example": "host" });
	});

	it("omits urlMatches when every URL uses Default", () => {
		const form = loginMode.toForm({
			...base,
			urls: ["https://a.example"],
			urlMatches: { "https://a.example": "host" },
		});
		form.urls[0].match = undefined;
		expect((loginMode.toEntry(form) as LoginEntryData).urlMatches).toBeUndefined();
	});

	it("ignores prototype keys on urlMatches in toForm", () => {
		const form = loginMode.toForm({
			...base,
			urls: ["toString", "constructor"],
			urlMatches: { "https://other.example": "host" },
		});
		expect(form.urls).toEqual([{ value: "toString" }, { value: "constructor" }]);
	});

	it("preserves legacy subdomainMatch and clears it when reset to etld1", () => {
		const legacyForm = loginMode.toForm({ ...base, subdomainMatch: "exact" });
		expect(legacyForm.subdomainMatch).toBe("exact");
		expect((loginMode.toEntry(legacyForm) as LoginEntryData).subdomainMatch).toBe("exact");

		legacyForm.subdomainMatch = "etld1";
		expect((loginMode.toEntry(legacyForm) as LoginEntryData).subdomainMatch).toBeUndefined();

		const freshForm = loginMode.toForm(base);
		expect(freshForm.subdomainMatch).toBeUndefined();
		expect((loginMode.toEntry(freshForm) as LoginEntryData).subdomainMatch).toBeUndefined();
	});
});
