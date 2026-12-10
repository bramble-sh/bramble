import { describe, expect, it } from "vitest";
import { asParseFailure, ParseCrashed } from "./parse-failure";

describe("asParseFailure", () => {
	it("passes a parser's own refusal on as it is", () => {
		const refusal = new Error("That isn't an Enpass export.");
		expect(asParseFailure(refusal)).toBe(refusal);
	});

	it("turns what a runtime threw into a crash", () => {
		for (const err of [
			new RangeError("Map maximum size exceeded"),
			new TypeError("Cannot read properties of undefined"),
			new SyntaxError("Unexpected token"),
			new DOMException("The encoded data was not valid.", "EncodingError"),
			"a string",
			undefined,
		]) {
			expect(asParseFailure(err)).toBeInstanceOf(ParseCrashed);
		}
	});
});
