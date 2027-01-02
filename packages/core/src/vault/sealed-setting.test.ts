import { beforeEach, describe, expect, it } from "vitest";
import { fakeVaultCrypto } from "../test/fake-vault-crypto";
import { openSetting, sealSetting } from "./sealed-setting";

// Settings travel to devices and windows with other keys, and back.

describe("a sealed setting", () => {
	const crypto = fakeVaultCrypto();
	beforeEach(() => crypto.generateVek());

	it("opens for its own name", async () => {
		const stored = await sealSetting(crypto, "a", { on: true });
		expect(await openSetting(crypto, "a", stored)).toEqual({ on: true });
	});

	it("says nothing once it is copied to another name", async () => {
		const stored = await sealSetting(crypto, "a", { on: true });
		expect(await openSetting(crypto, "b", stored)).toBeUndefined();
	});

	it("says nothing under another key", async () => {
		const stored = await sealSetting(crypto, "a", { on: true });
		await crypto.rotateVek();
		expect(await openSetting(crypto, "a", stored)).toBeUndefined();
	});

	it("says nothing where it isn't sealed", async () => {
		for (const stored of [undefined, null, { on: true }, { v: 1, iv: "", ciphertext: "" }]) {
			expect(await openSetting(crypto, "a", stored)).toBeUndefined();
		}
	});
});
