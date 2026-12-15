import { describe, expect, it } from "vitest";
import {
	builtinIcon,
	builtinIconStyle,
	cardSite,
	loginSite,
	packIcon,
	packName,
	searchPack,
} from "./builtin";
import pack from "./pack/index.json";

const key = (host: string) => builtinIcon(host)?.key ?? null;

describe("builtinIcon", () => {
	it("finds a site by its own domain", () => {
		expect(key("github.com")).toBe("github.com");
	});

	it("walks up from a subdomain", () => {
		expect(key("accounts.google.com")).toBe("google.com");
		expect(key("www.github.com")).toBe("github.com");
	});

	it("ignores case and a trailing dot", () => {
		expect(key("WWW.GitHub.com.")).toBe("github.com");
	});

	it("follows an alias, at any level", () => {
		expect(key("x.com")).toBe("twitter.com");
		expect(key("mobile.x.com")).toBe("twitter.com");
		expect(key("signin.account.gov.uk")).toBe("www.gov.uk");
	});

	it("never matches through a public suffix", () => {
		expect(key("camden.gov.uk")).toBeNull();
		expect(key("someone.github.io")).toBeNull();
		expect(key("google.com.example.net")).toBeNull();
	});

	it("has nothing for hosts that aren't sites in the pack", () => {
		for (const host of [
			"",
			"localhost",
			"192.168.1.10",
			"nas.local",
			"com",
			"__proto__",
			"constructor.com",
		]) {
			expect(key(host)).toBeNull();
		}
	});

	it("gives a dark tile only where the pack made one", () => {
		expect(builtinIcon("github.com")?.dark).toBeTypeOf("number");
		expect(builtinIcon("google.com")?.dark).toBeUndefined();
	});
});

describe("loginSite", () => {
	it("reads the host of the first web address", () => {
		expect(loginSite({ urls: ["github.com/login", "https://gitlab.com"] })).toBe("github.com");
	});

	it("skips values that aren't web addresses", () => {
		expect(
			loginSite({
				urls: [
					"",
					"not a url ::",
					"android://hash@com.paypal.android.p2pmobile/",
					"https://a.example.org/x",
				],
			}),
		).toBe("a.example.org");
	});

	it("falls back to the first passkey's relying party", () => {
		expect(loginSite({ urls: [], passkeys: [{ rpId: "example.com" }] })).toBe("example.com");
	});

	it("has none for a login with neither", () => {
		expect(loginSite({ urls: [] })).toBeUndefined();
		expect(loginSite({})).toBeUndefined();
	});
});

describe("cardSite", () => {
	it("has an icon in the pack for every network it names", () => {
		const brands = ["Visa", "Mastercard", "Amex", "Discover", "JCB", "Diners Club", "UnionPay"];
		const named = [...brands, "Interac", "girocard"].map((brand) =>
			cardSite({ brand, number: "" }),
		);
		expect(named.every((site) => site && builtinIcon(site)?.key === site)).toBe(true);
	});

	it("reads an import's free-text brand", () => {
		expect(cardSite({ brand: "American Express", number: "" })).toBe("americanexpress.com");
	});

	it("goes by the number when the brand names no network", () => {
		expect(cardSite({ number: "4242 4242 4242 4242" })).toBe("visa.com");
		expect(cardSite({ brand: "Other", number: "5555555555554444" })).toBe("mastercard.com");
	});

	it("has none for a card from a network it doesn't know", () => {
		expect(cardSite({ brand: "Other", number: "135410014004955" })).toBeUndefined();
		expect(cardSite({ number: "" })).toBeUndefined();
	});
});

describe("builtinIconStyle", () => {
	const [main] = pack.sheets as { cols: number; rows: number }[];
	const across = (n: number) =>
		Number((((n * (pack.size + pack.gap) - pack.gap) / pack.size) * 100).toFixed(4));

	it("places the first tile at the sheet's corner", () => {
		const style = builtinIconStyle({ key: "a", at: 0 }) as Record<string, string>;
		expect(style["--si-pos"]).toBe("0% 0%");
		expect(style["--si-size"]).toBe(`${across(main!.cols)}% ${across(main!.rows)}%`);
		expect(style["--si-dark-img"]).toBeUndefined();
	});

	it("places the last column's tile at the right edge", () => {
		const style = builtinIconStyle({ key: "a", at: main!.cols - 1 }) as Record<string, string>;
		expect(style["--si-pos"]).toBe("100% 0%");
	});

	it("adds the dark sheet's tile when there is one", () => {
		const style = builtinIconStyle({ key: "a", at: 0, dark: 0 }) as Record<string, string>;
		expect(style["--si-dark-pos"]).toBe("0% 0%");
	});
});

describe("picking from the pack by hand", () => {
	it("looks a key up exactly, without walking up or following aliases", () => {
		expect(packIcon("github.com")?.key).toBe("github.com");
		expect(packIcon("gist.github.com")).toBeNull();
		expect(packIcon("x.com")).toBeNull();
		expect(packIcon("newer-build.example")).toBeNull();
	});

	it("finds icons by domain or name, those that start with it first", () => {
		const hits = searchPack("git", 10);
		expect(hits[0]).toBe("github.com");
		expect(hits).toContain("digitalocean.com");
		expect(hits.indexOf("gitlab.com")).toBeLessThan(hits.indexOf("digitalocean.com"));
		expect(searchPack("GOV.UK", 5)).toContain("www.gov.uk");
	});

	it("stops at the limit, and lists every icon for an empty search", () => {
		expect(searchPack("o", 3)).toHaveLength(3);
		const all = searchPack("  ");
		expect(all).toHaveLength(Object.keys(pack.icons).length);
		expect(all).toEqual([...all].sort((a, b) => a.localeCompare(b)));
	});

	it("names an icon, or calls it by its domain", () => {
		expect(packName("twitter.com")).toBe("Twitter");
		expect(packName("github.com")).toBe("github.com");
	});
});

describe("the pack", () => {
	it("only aliases to icons it has", () => {
		for (const to of Object.values(pack.aliases)) expect(pack.icons).toHaveProperty([to]);
	});

	it("never ships an X icon", () => {
		expect(pack.icons).not.toHaveProperty(["x.com"]);
	});
});
