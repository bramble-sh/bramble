/** @vitest-environment happy-dom */
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearOverrides, setOverride } from "../../dev-flags";
import canvasIcons from "../../entry-icons/canvas-icons.fixture.json";
import { EntryTile } from "./EntryTile";

beforeEach(() => setOverride("entryIcons", true));
afterEach(() => {
	cleanup();
	clearOverrides();
});

const PNG = canvasIcons["chromium-png-opaque-32"].data;
const WEBP = canvasIcons["firefox-webp-clear"].data;
const upload = { source: "user", type: "image/png", data: PNG };
const fetched = { source: "fetched", type: "image/webp", data: WEBP };

/** What the tile draws: an image, a pack icon (by its key), or the letter tile. */
function drawn(props: { site?: string; icon?: unknown }) {
	const { container } = render(
		<EntryTile name="Code" {...props}>
			C
		</EntryTile>,
	);
	const tile = container.firstElementChild as HTMLElement;
	if (tile.tagName === "IMG") return `image ${tile.getAttribute("src")}`;
	if (tile.classList.contains("site-icon")) {
		return `pack ${tile.style.getPropertyValue("--si-pos")}`;
	}
	return `letter ${tile.textContent}`;
}

const pack = (site: string) => drawn({ site });

describe("EntryTile", () => {
	it("draws the user's upload over the site's pack icon", () => {
		expect(drawn({ site: "github.com", icon: upload })).toBe(`image data:image/png;base64,${PNG}`);
	});

	it("draws a built-in pick over the site's own pack icon", () => {
		expect(drawn({ site: "github.com", icon: { source: "builtin", key: "gitlab.com" } })).toBe(
			pack("gitlab.com"),
		);
		expect(pack("gitlab.com")).not.toBe(pack("github.com"));
	});

	it("draws the pack icon over one saved automatically", () => {
		expect(drawn({ site: "github.com", icon: fetched })).toBe(pack("github.com"));
	});

	it("draws an automatic icon where the pack has none", () => {
		expect(drawn({ site: "intranet.example", icon: fetched })).toBe(
			`image data:image/webp;base64,${WEBP}`,
		);
	});

	it("falls through a pick this build's pack doesn't have", () => {
		const newer = { source: "builtin", key: "newer-build.example" };
		expect(drawn({ site: "github.com", icon: newer })).toBe(pack("github.com"));
		expect(drawn({ icon: newer })).toBe("letter C");
	});

	it("draws the letter tile for an icon it can't trust", () => {
		expect(drawn({ icon: { source: "user", type: "text/html", data: "AAAA" } })).toBe("letter C");
	});

	it("draws nothing from bytes that aren't an icon-sized image", () => {
		// Valid base64, but not a PNG: written around the upload, say with developer tools.
		const forged = { source: "user", type: "image/png", data: "AAAA" };
		expect(drawn({ site: "github.com", icon: forged })).toBe(pack("github.com"));
		expect(drawn({ icon: forged })).toBe("letter C");
	});
});

// The entryIcons flag ships off (docs/entry-icons.md): every tile is the coloured letter, whatever
// the entry holds.
describe("EntryTile with the entryIcons flag off", () => {
	beforeEach(() => setOverride("entryIcons", false));

	it("draws the letter tile for a site in the pack, an upload and a built-in pick", () => {
		expect(drawn({ site: "github.com" })).toBe("letter C");
		expect(drawn({ site: "github.com", icon: upload })).toBe("letter C");
		expect(drawn({ icon: { source: "builtin", key: "gitlab.com" } })).toBe("letter C");
		expect(drawn({ site: "intranet.example", icon: fetched })).toBe("letter C");
	});
});
