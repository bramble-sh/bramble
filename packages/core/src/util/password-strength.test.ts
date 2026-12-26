import { describe, expect, it } from "vitest";
import { loadPasswordScorer, passwordIsWeak, passwordTooShort } from "./password-strength";

const STRONG = "kX7#pQz!2vLm9wRt";
const score = await loadPasswordScorer();

describe("the password scorer", () => {
	it("puts a dictionary password at the bottom and a random one at the top", () => {
		expect(score("password1")).toBeLessThan(3);
		expect(score(STRONG)).toBe(4);
	});

	it("scores only the first 100 characters", () => {
		const filler = "a".repeat(100);
		expect(score(filler + STRONG)).toBe(score(filler));
	});
});

describe("password policy", () => {
	it("refuses only what is under the length floor", () => {
		expect(passwordTooShort("seven77")).toBe(true);
		expect(passwordTooShort("password")).toBe(false);
		expect(passwordTooShort("")).toBe(false);
	});

	it("calls a password that clears the floor but scores low weak", () => {
		const weak = "password1";
		expect(passwordIsWeak(weak, score(weak))).toBe(true);
	});

	it("doesn't call strong, too-short, or not-yet-scored passwords weak", () => {
		expect(passwordIsWeak(STRONG, score(STRONG))).toBe(false);
		expect(passwordIsWeak("abc", 0)).toBe(false);
		expect(passwordIsWeak("password1", null)).toBe(false);
	});
});
