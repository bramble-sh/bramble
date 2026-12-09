import { describe, expect, it } from "vitest";
import { nextFreeColor, parseVaultColor, VAULT_COLORS, vaultColorClass } from "./vault-colors";

describe("parseVaultColor", () => {
	it("accepts every colour key", () => {
		for (const c of VAULT_COLORS) expect(parseVaultColor(c)).toBe(c);
	});

	it("reads anything else as no colour", () => {
		for (const raw of ["pink", "", 3, null, undefined, { c: "sky" }]) {
			expect(parseVaultColor(raw)).toBeUndefined();
		}
	});
});

describe("nextFreeColor", () => {
	it("takes the first colour no other vault uses", () => {
		expect(nextFreeColor(["berry", "leaf"])).toBe("sky");
	});

	it("ignores vaults without a colour and unknown values", () => {
		expect(nextFreeColor([undefined, "pink", "berry"])).toBe("leaf");
	});

	it("starts over once every colour is taken", () => {
		expect(nextFreeColor([...VAULT_COLORS])).toBe("berry");
	});

	it("never hands out black and white, which is only ever chosen", () => {
		const colours = VAULT_COLORS.filter((c) => c !== "mono");
		expect(nextFreeColor(colours)).toBe("berry");
		const handed: string[] = [];
		for (let i = 0; i < VAULT_COLORS.length * 2; i++) handed.push(nextFreeColor(handed));
		expect(handed).not.toContain("mono");
	});
});

describe("vaultColorClass", () => {
	it("gives each colour its own classes", () => {
		const texts = new Set(VAULT_COLORS.map((c) => vaultColorClass(c).text));
		expect(texts.size).toBe(VAULT_COLORS.length);
	});

	it("falls back to Bramble's own tint for no colour", () => {
		expect(vaultColorClass(undefined).text).toBe("tinted tint-none text-tint-ink");
		expect(vaultColorClass("pink").text).toBe("tinted tint-none text-tint-ink");
	});
});
