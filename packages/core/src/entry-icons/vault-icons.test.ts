import { describe, expect, it } from "vitest";
import canvasIcons from "./canvas-icons.fixture.json";
import { searchVaultIcons, vaultIcons } from "./vault-icons";

const red = { type: "image/png", data: canvasIcons["chromium-png-opaque-32"].data };
const blue = { type: "image/webp", data: canvasIcons["firefox-webp-opaque"].data };
const green = { type: "image/png", data: canvasIcons["chromium-png-clear-32"].data };
const entry = (id: string, name: string, icon?: unknown) => ({ id, name, icon });

describe("vaultIcons", () => {
	it("lists each image once, with every entry that uses it, as the user's own", () => {
		const icons = vaultIcons([
			entry("1", "Router", { source: "user", ...red }),
			entry("2", "Plain note"),
			entry("3", "Access point", { source: "fetched", ...red }),
		]);
		expect(icons).toEqual([
			{ id: "1", icon: { source: "user", ...red }, names: ["Access point", "Router"] },
		]);
	});

	it("puts the most used first, then goes by name", () => {
		const icons = vaultIcons([
			entry("1", "Zoo", { source: "fetched", ...red }),
			entry("2", "bakery", { source: "fetched", ...green }),
			entry("3", "Server B", { source: "user", ...blue }),
			entry("4", "Server A", { source: "user", ...blue }),
		]);
		expect(icons.map((i) => i.names)).toEqual([["Server A", "Server B"], ["bakery"], ["Zoo"]]);
	});

	it("leaves out built-in picks and anything that wouldn't draw", () => {
		expect(
			vaultIcons([
				entry("1", "GitHub", { source: "builtin", key: "github.com" }),
				entry("2", "Not a PNG", { source: "user", type: "image/png", data: "AAAA" }),
				entry("3", "Junk", "icon"),
			]),
		).toEqual([]);
	});

	it("leaves a blank name out of an icon's names", () => {
		const icons = vaultIcons([
			entry("1", " ", { source: "user", ...red }),
			entry("2", "Router", { source: "user", ...red }),
		]);
		expect(icons.map((i) => i.names)).toEqual([["Router"]]);
	});
});

describe("searchVaultIcons", () => {
	const icons = vaultIcons([
		entry("1", "Access point", { source: "user", ...red }),
		entry("2", "Router", { source: "user", ...red }),
		entry("3", "Bank", { source: "user", ...blue }),
	]);

	it("finds an icon by any entry that uses it, the names that match first", () => {
		expect(searchVaultIcons(icons, " ROUT ").map((i) => i.names)).toEqual([
			["Router", "Access point"],
		]);
	});

	it("lists them all for an empty query, and none for a name nothing has", () => {
		expect(searchVaultIcons(icons, " ")).toEqual(icons);
		expect(searchVaultIcons(icons, "nothing")).toEqual([]);
	});
});
