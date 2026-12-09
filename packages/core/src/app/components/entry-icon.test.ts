import { describe, expect, it } from "vitest";
import { entryIconStyle } from "./entry-icon";

describe("entryIconStyle", () => {
	it("gives a name the same colour every time, whatever its case or spacing", () => {
		expect(entryIconStyle("GitHub")).toEqual(entryIconStyle(" github "));
	});

	it("spreads names across the 64 colours", () => {
		const seen = new Set(
			Array.from({ length: 400 }, (_, i) => JSON.stringify(entryIconStyle(`site ${i}`))),
		);
		expect(seen.size).toBeGreaterThan(48);
	});
});
