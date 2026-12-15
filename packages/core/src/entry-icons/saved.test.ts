import { describe, expect, it } from "vitest";
import canvasIcons from "./canvas-icons.fixture.json";
import { entryIcon, ICON_MAX_BYTES, iconDataUrl, iconRank, isUserIcon } from "./saved";

describe("entryIcon", () => {
	it("keeps an image icon and a built-in pick", () => {
		const image = { source: "user", type: "image/png", data: "iVBORw==" };
		expect(entryIcon(image)).toEqual(image);
		expect(entryIcon({ source: "builtin", key: "github.com" })).toEqual({
			source: "builtin",
			key: "github.com",
		});
	});

	it("drops anything else it was handed", () => {
		expect(entryIcon({ source: "user", type: "image/png", data: "AAAA", extra: 1 })).toEqual({
			source: "user",
			type: "image/png",
			data: "AAAA",
		});
		expect(entryIcon({ source: "builtin", key: "github.com", data: "AAAA" })).toEqual({
			source: "builtin",
			key: "github.com",
		});
	});

	it("refuses what can't be drawn safely", () => {
		for (const value of [
			undefined,
			null,
			"github.com",
			[],
			{ source: "user", type: "image/svg+xml", data: "AAAA" },
			{ source: "user", type: "image/png", data: 'AA"AA' },
			{ source: "user", type: "image/png", data: "" },
			{ source: "user", type: "image/png" },
			{ source: "someone", type: "image/png", data: "AAAA" },
			{ source: "tab", type: "image/png", data: "AAAA" },
			{ source: "builtin", key: "GitHub.com" },
			{ source: "builtin", key: "github" },
			{ source: "builtin", key: "../sheet.webp" },
		]) {
			expect(entryIcon(value), JSON.stringify(value)).toBeNull();
		}
	});

	it("refuses an image bigger than an icon may be", () => {
		const fits = "A".repeat(Math.ceil(ICON_MAX_BYTES / 3) * 4);
		expect(entryIcon({ source: "fetched", type: "image/webp", data: fits })).not.toBeNull();
		expect(entryIcon({ source: "fetched", type: "image/webp", data: `${fits}AAAA` })).toBeNull();
	});
});

describe("whose icon it is", () => {
	it("counts an upload and a built-in pick as the user's, and nothing automatic", () => {
		expect(isUserIcon(entryIcon({ source: "user", type: "image/png", data: "AAAA" }))).toBe(true);
		expect(isUserIcon(entryIcon({ source: "builtin", key: "github.com" }))).toBe(true);
		expect(isUserIcon(entryIcon({ source: "fetched", type: "image/png", data: "AAAA" }))).toBe(
			false,
		);
		expect(isUserIcon(null)).toBe(false);
	});

	it("weighs a malformed icon as none", () => {
		expect(iconRank({ source: "user", type: "image/png", data: "AAAA" })).toBe(1);
		expect(iconRank({ source: "user", type: "text/html", data: "AAAA" })).toBe(0);
		expect(iconRank(undefined)).toBe(0);
	});
});

describe("iconDataUrl", () => {
	it("draws what passes, and nothing that doesn't", () => {
		const real = canvasIcons["chromium-png-opaque-32"];
		expect(iconDataUrl({ source: "user", type: "image/png", data: real.data })).toBe(
			`data:image/png;base64,${real.data}`,
		);
		expect(iconDataUrl({ source: "user", type: "image/png", data: "AAAA" })).toBeNull();
	});
});
