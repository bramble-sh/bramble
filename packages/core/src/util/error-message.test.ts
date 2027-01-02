import { expect, it } from "vitest";
import { errorMessage } from "./error-message";

it("reads an Error's message, a plain string, and an object that carries a message", () => {
	expect(errorMessage(new Error("disk full"))).toBe("disk full");
	expect(errorMessage("request failed: dns error")).toBe("request failed: dns error");
	expect(errorMessage({ code: "cancelled", message: "Touch ID was cancelled" })).toBe(
		"Touch ID was cancelled",
	);
});

// Callers take a missing message as "no error", so there always has to be one.
it.each([
	["an Error with no message", new Error("")],
	["an empty string", ""],
	["undefined", undefined],
	["null", null],
	["an object with no message", { code: 5 }],
])("still says something for %s", (_, e) => {
	expect(errorMessage(e)).toMatch(/\S/);
});
