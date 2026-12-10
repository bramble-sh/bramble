import { describe, expect, it } from "vitest";
import { base64ToBytes } from "../util/bytes";
import {
	dammDigit,
	formatShortCode,
	mintShortCode,
	parseShortCode,
	SHORT_CODE_ROOM_LABEL,
	type ShortCode,
	ShortCodeError,
	shortCodeNoisePsk,
	shortCodeRoomKey,
	shortCodeSalt,
} from "./short-code";
import { DEFAULT_RELAY } from "./transport/relay-url";

const TYPO = "That code has a typo. Check it against your other device.";

const digitsOf = (code: ShortCode) => formatShortCode(code).split(" @ ")[0]!.replaceAll("-", "");

describe("short code", () => {
	it("computes Damm's published check digit", () => {
		expect(dammDigit("572")).toBe("4");
	});

	it("round-trips a code on the default relay", () => {
		const code = mintShortCode(DEFAULT_RELAY);
		const text = formatShortCode(code);
		expect(text).toMatch(/^\d{4}-\d{4}-\d{4}-\d{4}$/);
		expect(code.relayUrl).toBeNull();
		expect(parseShortCode(text)).toEqual(code);
	});

	it("carries a self-hosted relay as its bare host", () => {
		const code = mintShortCode("wss://relay.example.org");
		const text = formatShortCode(code);
		expect(text.endsWith(" @ relay.example.org")).toBe(true);
		expect(parseShortCode(text)).toEqual({ ...code, relayUrl: "wss://relay.example.org" });
	});

	it("carries a relay that isn't plain wss as its full URL", () => {
		const code = mintShortCode("ws://127.0.0.1:7777");
		const text = formatShortCode(code);
		expect(text.endsWith(" @ ws://127.0.0.1:7777")).toBe(true);
		expect(parseShortCode(text)).toEqual(code);
	});

	it("reads loosely typed codes", () => {
		const code = mintShortCode("wss://relay.example.org");
		const digits = digitsOf(code);
		const spaced = digits.replace(/(\d{4})(?=\d)/g, "$1 ");
		for (const text of [
			`${spaced} @ relay.example.org`,
			`${digits} @ relay.example.org`,
			`  ${spaced} @ RELAY.Example.org  `,
			`${digits} @ wss://relay.example.org/`,
		]) {
			expect(parseShortCode(text), text).toEqual(code);
		}
	});

	it("reads the default relay written out as no relay", () => {
		const code = mintShortCode(DEFAULT_RELAY);
		expect(parseShortCode(`${formatShortCode(code)} @ ${DEFAULT_RELAY}`)).toEqual(code);
	});

	it("catches every single wrong digit and every swap of neighbours", () => {
		for (let n = 0; n < 50; n++) {
			const digits = digitsOf(mintShortCode(DEFAULT_RELAY));
			for (let i = 0; i < 16; i++) {
				for (let d = 0; d < 10; d++) {
					if (String(d) === digits[i]) continue;
					const wrong = digits.slice(0, i) + d + digits.slice(i + 1);
					expect(() => parseShortCode(wrong), wrong).toThrow(new ShortCodeError(TYPO));
				}
				if (i < 15 && digits[i] !== digits[i + 1]) {
					const swapped = digits.slice(0, i) + digits[i + 1] + digits[i] + digits.slice(i + 2);
					expect(() => parseShortCode(swapped), swapped).toThrow(new ShortCodeError(TYPO));
				}
			}
		}
	});

	it("says how long a code is when digits are missing", () => {
		const digits = digitsOf(mintShortCode(DEFAULT_RELAY));
		expect(() => parseShortCode(digits.slice(1))).toThrow(
			new ShortCodeError("A short code has 16 digits."),
		);
	});

	it("refuses a relay that can't be one", () => {
		const text = formatShortCode(mintShortCode(DEFAULT_RELAY));
		expect(() => parseShortCode(`${text} @ not a url`)).toThrow(
			new ShortCodeError("That relay address after @ isn't valid."),
		);
	});

	it("leaves a full pairing code alone", () => {
		expect(parseShortCode("bramble-pair-1.eyJ2IjoxfQ==")).toBeNull();
	});

	it("short codes meet in the v2 room", () => {
		expect(SHORT_CODE_ROOM_LABEL).toBe("bramble/short-code/v2");
	});

	it("derives the room's public values from the room number alone", async () => {
		const a = { room: "4821", secret: "09375562184", relayUrl: null };
		const b = { room: "4821", secret: "11111111111", relayUrl: null };
		for (const derive of [shortCodeRoomKey, shortCodeNoisePsk, shortCodeSalt]) {
			expect(await derive(a.room)).toBe(await derive(b.room));
			expect(await derive("4821")).not.toBe(await derive("4822"));
		}
		expect(await shortCodeRoomKey("4821")).not.toBe(await shortCodeNoisePsk("4821"));
		expect(base64ToBytes(await shortCodeSalt("4821"))).toHaveLength(16);
	});

	it("mints every digit at every position", () => {
		const seen = Array.from({ length: 16 }, () => new Set<string>());
		for (let n = 0; n < 10_000; n++) {
			const digits = digitsOf(mintShortCode(DEFAULT_RELAY));
			for (let i = 0; i < 16; i++) seen[i]!.add(digits[i]!);
		}
		for (const s of seen) expect(s.size).toBe(10);
	});
});
