import { describe, expect, it } from "vitest";
import {
	decodeEnrollmentBundle,
	decodePairingCode,
	type EnrollmentBundle,
	encodeEnrollmentBundle,
	encodePairingCode,
	INVITE_TTL_MS,
	type PairingCode,
	pairingCodeExpired,
	randomKeyB64,
} from "./enrollment";

const code: PairingCode = {
	v: 1,
	groupKey: "Z3JvdXA=",
	inviterPub: "aW52aXRlcg==",
	psk: "cHNr",
	relay: "ws://localhost:7400",
};

describe("randomKeyB64", () => {
	it("returns distinct 32-byte base64 keys", () => {
		const a = randomKeyB64();
		const b = randomKeyB64();
		expect(a).not.toBe(b);
		expect(atob(a).length).toBe(32);
	});
});

describe("pairing code", () => {
	it("round-trips", () => {
		expect(decodePairingCode(encodePairingCode(code))).toEqual(code);
	});

	it("is prefixed and tolerates surrounding whitespace", () => {
		const encoded = encodePairingCode(code);
		expect(encoded.startsWith("bramble-pair-1.")).toBe(true);
		expect(decodePairingCode(`  ${encoded}\n`)).toEqual(code);
	});

	it("rejects a wrong prefix", () => {
		expect(() => decodePairingCode("nope.abc")).toThrow();
	});

	it("rejects a malformed body", () => {
		expect(() => decodePairingCode("bramble-pair-1.@@@")).toThrow();
	});

	it("does not carry a VEK field", () => {
		expect(Object.keys(code)).not.toContain("vek");
	});

	// Issue #283: a vault's codes shared their first 191 characters, so a new one looked like the
	// last on screen and the user pasted the old one on purpose. The body opens with `{"psk":"`,
	// whose base64 is the same 10 characters every time and often 11 or 12 (the 12th matches 1 time
	// in 64), so the bound leaves room for those and still fails far short of the old 191.
	it("starts differently every time, so a new code can't pass for the last one", () => {
		const a = encodePairingCode({ ...code, psk: randomKeyB64() });
		const b = encodePairingCode({ ...code, psk: randomKeyB64() });
		let same = 0;
		while (a[same] === b[same]) same++;
		expect(same).toBeLessThan("bramble-pair-1.".length + 24);
	});

	it("reads a code laid out by an older build", () => {
		const { v, groupKey, inviterPub, psk, relay } = code;
		const older = `bramble-pair-1.${btoa(JSON.stringify({ v, groupKey, inviterPub, psk, relay }))}`;
		expect(decodePairingCode(older)).toEqual(code);
	});

	it("says a code that was cut off is incomplete", () => {
		const full = encodePairingCode({ ...code, psk: randomKeyB64() });
		for (const cut of [full.slice(0, 40), full.slice(0, 41), full.slice(0, -5)]) {
			expect(() => decodePairingCode(cut)).toThrow(
				"That code is incomplete. Copy the whole code from your other device.",
			);
		}
	});

	it("says when the text isn't a pairing code at all", () => {
		expect(() => decodePairingCode("hello")).toThrow("That isn't a Bramble pairing code.");
		const notOurs = `bramble-pair-1.${btoa(JSON.stringify({ v: 1 }))}`;
		expect(() => decodePairingCode(notOurs)).toThrow("That isn't a Bramble pairing code.");
	});
});

// The invite window (GHSA-x4f5-4wq4-c6c8). `exp` is additive: it must not break a code produced
// by, or handed to, a build that predates it — hence no `v` bump and no prefix change.
describe("pairing code expiry", () => {
	const NOW = 1_800_000_000_000;
	const live: PairingCode = { ...code, exp: NOW + INVITE_TTL_MS };

	it("round-trips exp", () => {
		expect(decodePairingCode(encodePairingCode(live))).toEqual(live);
	});

	it("still parses a code with no exp (an older inviter)", () => {
		const parsed = decodePairingCode(encodePairingCode(code));
		expect(parsed.exp).toBeUndefined();
		expect(pairingCodeExpired(parsed, NOW)).toBe(false); // nothing to enforce; never expires here
	});

	it("tolerates unknown future fields rather than throwing", () => {
		// zod strips unknown keys, which is what lets a NEWER code be read by an older build. If
		// this ever became strict, every future additive field would be a hard compat break.
		const forward = JSON.stringify({ ...live, somethingNew: "x", nested: { a: 1 } });
		const encoded = `bramble-pair-1.${btoa(forward)}`;
		expect(decodePairingCode(encoded)).toEqual(live);
	});

	it("is live inside the window and expired past it", () => {
		expect(pairingCodeExpired(live, NOW)).toBe(false);
		expect(pairingCodeExpired(live, NOW + INVITE_TTL_MS - 1)).toBe(false);
		expect(pairingCodeExpired(live, NOW + INVITE_TTL_MS + 10 * 60_000)).toBe(true);
	});

	it("gives a joiner whose clock runs fast a grace period", () => {
		// The inviter's LOCAL timer is the enforcement; this check only picks the error message, so
		// it must not refuse a code the inviter is still honouring just because clocks disagree.
		const justPast = NOW + INVITE_TTL_MS + 1_000;
		expect(pairingCodeExpired(live, justPast)).toBe(false);
		expect(pairingCodeExpired(live, justPast, 0)).toBe(true); // ...but the window itself is real
	});

	it("rejects a non-positive or fractional exp", () => {
		expect(() =>
			decodePairingCode(`bramble-pair-1.${btoa(JSON.stringify({ ...code, exp: -1 }))}`),
		).toThrow();
		expect(() =>
			decodePairingCode(`bramble-pair-1.${btoa(JSON.stringify({ ...code, exp: 1.5 }))}`),
		).toThrow();
	});
});

describe("enrollment bundle", () => {
	const bundle: EnrollmentBundle = {
		vek: "dmVr",
		roster: {
			devices: [
				{
					id: "d1",
					publicKey: "pk",
					label: "Laptop",
					addedAt: 1,
					hlc: { wall: 1, counter: 0, node: "d1" },
				},
			],
			revoked: [],
		},
		entries: {
			entries: [
				{
					id: "e1",
					wrappedDek: "w",
					dekIv: "d",
					ciphertext: "c",
					iv: "i",
					hlc: { wall: 2, counter: 0, node: "d1" },
				},
			],
			tombstones: [],
		},
	};

	it("never carries a local-only entry to the joining device", () => {
		const first = bundle.entries.entries[0]!;
		const withLocal: EnrollmentBundle = {
			...bundle,
			entries: { ...bundle.entries, entries: [first, { ...first, id: "u", localOnly: true }] },
		};
		const sent = decodeEnrollmentBundle(encodeEnrollmentBundle(withLocal));
		expect(sent.entries.entries.map((e) => e.id)).toEqual(["e1"]);
	});

	it("round-trips vek + roster + entries", () => {
		expect(decodeEnrollmentBundle(encodeEnrollmentBundle(bundle))).toEqual(bundle);
	});

	// The desktop's shell finds the key there, and swaps it for a stand-in (held_key.rs).
	it("begins with the key", () => {
		const { vek, ...rest } = bundle;
		expect(encodeEnrollmentBundle({ ...rest, vek })).toMatch(/^\{"vek":"dmVr",/);
	});

	it("rejects a malformed bundle", () => {
		expect(() => decodeEnrollmentBundle(JSON.stringify({ vek: "v" }))).toThrow();
	});

	// The vault's name is a synced setting, so a joining device gets it from the bundle's entries
	// payload with no field of its own (app/hooks/useVaultName.ts).
	it("carries the vault's synced settings, its name among them, to the joiner", () => {
		const named: EnrollmentBundle = {
			...bundle,
			entries: {
				...bundle.entries,
				settings: { "vault.name": { hlc: { wall: 3, counter: 0, node: "d1" }, value: "Family" } },
			},
		};
		const received = decodeEnrollmentBundle(encodeEnrollmentBundle(named));
		expect(received.entries.settings?.["vault.name"]?.value).toBe("Family");
	});
});
