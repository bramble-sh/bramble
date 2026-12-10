import { describe, expect, it } from "vitest";
import { passwordIsWeak, passwordStrength, passwordTooShort } from "./password-strength";

const STRONG = "kX7#pQz!2vLm9wRt";

describe("passwordStrength", () => {
	it("puts a dictionary password at the bottom and a random one at the top", async () => {
		expect(await passwordStrength("password1")).toBeLessThan(3);
		expect(await passwordStrength(STRONG)).toBe(4);
	});

	it("scores only the first 100 characters", async () => {
		const filler = "a".repeat(100);
		expect(await passwordStrength(filler + STRONG)).toBe(await passwordStrength(filler));
	});
});

describe("password policy", () => {
	it("refuses only what is under the length floor", () => {
		expect(passwordTooShort("seven77")).toBe(true);
		expect(passwordTooShort("password")).toBe(false);
		expect(passwordTooShort("")).toBe(false);
	});

	it("calls a password that clears the floor but scores low weak", async () => {
		const weak = "password1";
		expect(passwordIsWeak(weak, await passwordStrength(weak))).toBe(true);
	});

	it("doesn't call strong, too-short, or not-yet-scored passwords weak", async () => {
		expect(passwordIsWeak(STRONG, await passwordStrength(STRONG))).toBe(false);
		expect(passwordIsWeak("abc", 0)).toBe(false);
		expect(passwordIsWeak("password1", null)).toBe(false);
	});
});
