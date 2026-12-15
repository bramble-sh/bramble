import { describe, expect, it } from "vitest";
import { hkdfSubkey, openAesGcm, sealAesGcm } from "./aead";
import { bytesToHex } from "./bytes";

const enc = (s: string) => new TextEncoder().encode(s);
const key = new Uint8Array(32).fill(7);

describe("hkdfSubkey", () => {
	it("matches a vector computed outside the repo", async () => {
		// HKDF-SHA256, empty salt, info "bramble/sync/kk-psk/v1", over bytes 0x00..0x1f.
		const ikm = new Uint8Array(32).map((_, i) => i);
		expect(bytesToHex(await hkdfSubkey(ikm, "bramble/sync/kk-psk/v1"))).toBe(
			"df38229d4bcfe4722a389cd13d2b0bb51b423aa1997f951e7391b8c68294ed25",
		);
	});

	it("gives each use its own key", async () => {
		expect(await hkdfSubkey(key, "a")).not.toEqual(await hkdfSubkey(key, "b"));
	});
});

describe("sealAesGcm / openAesGcm", () => {
	it("round-trips, with a fresh IV each time", async () => {
		const a = await sealAesGcm(key, enc("secret"));
		const b = await sealAesGcm(key, enc("secret"));
		expect(a.slice(0, 12)).not.toEqual(b.slice(0, 12));
		expect(a).toHaveLength(12 + 6 + 16);
		expect(new TextDecoder().decode(await openAesGcm(key, a))).toBe("secret");
	});

	it("refuses another key", async () => {
		const sealed = await sealAesGcm(key, enc("secret"));
		await expect(openAesGcm(new Uint8Array(32).fill(8), sealed)).rejects.toThrow();
	});

	it("binds the additional data", async () => {
		const sealed = await sealAesGcm(key, enc("secret"), enc("vault-a"));
		expect(new TextDecoder().decode(await openAesGcm(key, sealed, enc("vault-a")))).toBe("secret");
		await expect(openAesGcm(key, sealed, enc("vault-b"))).rejects.toThrow();
		await expect(openAesGcm(key, sealed)).rejects.toThrow();
	});

	it("refuses a changed byte", async () => {
		const sealed = await sealAesGcm(key, enc("secret"));
		sealed[sealed.length - 1]! ^= 1;
		await expect(openAesGcm(key, sealed)).rejects.toThrow();
	});
});
