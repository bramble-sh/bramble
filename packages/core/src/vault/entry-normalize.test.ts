import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPLE_EPOCH_OFFSET_MS } from "../util/epoch-shift";
import { entryDataSchema, entryShapeIssues, normalizeEntryData } from "./entry-normalize";

describe("normalizeEntryData — legacy migrations", () => {
	it("defaults a typeless entry to login (pre-typed-entries vaults)", () => {
		const result = normalizeEntryData({
			name: "Old entry",
			username: "alice",
			password: "x",
			urls: ["https://example.com"],
		});
		expect(result.type).toBe("login");
	});

	it("collapses legacy `url: string` into `urls: [url]`", () => {
		const result = normalizeEntryData({
			type: "login",
			name: "Legacy single-url",
			username: "alice",
			password: "x",
			url: "https://example.com",
		});
		if (result.type !== "login") throw new Error("expected login");
		expect(result.urls).toEqual(["https://example.com"]);
		// The legacy field should be dropped so re-saves don't keep both
		// `url` and `urls` around.
		expect((result as unknown as Record<string, unknown>).url).toBeUndefined();
	});

	it("collapses empty legacy `url` into an empty `urls` array", () => {
		const result = normalizeEntryData({
			type: "login",
			name: "Legacy blank-url",
			username: "alice",
			password: "x",
			url: "",
		});
		if (result.type !== "login") throw new Error("expected login");
		expect(result.urls).toEqual([]);
	});

	it("collapses missing `url` (and no `urls`) into an empty `urls` array", () => {
		const result = normalizeEntryData({
			type: "login",
			name: "No url field at all",
			username: "alice",
			password: "x",
		});
		if (result.type !== "login") throw new Error("expected login");
		expect(result.urls).toEqual([]);
	});

	it("leaves modern multi-URL entries untouched", () => {
		const result = normalizeEntryData({
			type: "login",
			name: "Modern",
			username: "alice",
			password: "x",
			urls: ["https://example.com", "https://example.org"],
		});
		if (result.type !== "login") throw new Error("expected login");
		expect(result.urls).toEqual(["https://example.com", "https://example.org"]);
	});

	it("doesn't apply the url→urls migration to non-login types", () => {
		const result = normalizeEntryData({
			type: "card",
			name: "Visa",
			cardholderName: "Alice",
			number: "4111",
			expMonth: "12",
			expYear: "2030",
			cvv: "123",
			// A stray `url` on a card shouldn't get promoted into `urls`.
			url: "https://example.com",
		});
		expect(result.type).toBe("card");
		expect((result as unknown as Record<string, unknown>).urls).toBeUndefined();
	});
});

describe("normalizeEntryData: dates counted from 2001", () => {
	const created = Date.UTC(2012, 4, 5);
	const updated = Date.UTC(2024, 1, 6);
	const shifted = (ms: number) => ms + APPLE_EPOCH_OFFSET_MS;
	const login = (dates: { createdAt: number; updatedAt: number }) => ({
		type: "login",
		name: "Bank",
		username: "doug",
		password: "x",
		urls: [],
		...dates,
		passkeys: [
			{
				credentialId: "aWQ=",
				rpId: "bank.example",
				userHandle: "aA==",
				alg: -7,
				publicKeyCose: "",
				privateKey: "",
				signCount: 0,
				createdAt: dates.createdAt,
			},
		],
	});

	it("repairs an entry imported with 1Password's shifted dates", () => {
		const result = normalizeEntryData(
			login({ createdAt: shifted(created), updatedAt: shifted(updated) }),
		);
		if (result.type !== "login") throw new Error("expected login");
		expect(result.createdAt).toBe(created);
		expect(result.updatedAt).toBe(updated);
		expect(result.passkeys?.[0]?.createdAt).toBe(created);
	});

	it("leaves real dates alone", () => {
		const raw = login({ createdAt: created, updatedAt: updated });
		expect(normalizeEntryData(raw)).toEqual(raw);
	});
});

// Builds before this stamped an undated entry's first edit, or its move to another vault, as the
// day it was created.
describe("normalizeEntryData: created after it was used", () => {
	const note = (dates: { createdAt?: number; lastUsedAt?: number }) => ({
		type: "note",
		name: "Wifi",
		content: "x",
		...dates,
	});

	it("takes the last use as the latest it can have been created", () => {
		expect(normalizeEntryData(note({ createdAt: 900, lastUsedAt: 200 })).createdAt).toBe(200);
	});

	it("leaves a date the last use doesn't rule out", () => {
		expect(normalizeEntryData(note({ createdAt: 200, lastUsedAt: 900 })).createdAt).toBe(200);
		expect(normalizeEntryData(note({ createdAt: 900 })).createdAt).toBe(900);
	});

	it("doesn't date an entry that has no created date", () => {
		expect(normalizeEntryData(note({ lastUsedAt: 200 })).createdAt).toBeUndefined();
	});
});

describe("normalizeEntryData — Zod tripwire", () => {
	let consoleError: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		consoleError.mockRestore();
	});

	it("returns the entry unchanged when the shape is valid", () => {
		normalizeEntryData({
			type: "login",
			name: "Valid",
			username: "alice",
			password: "x",
			urls: ["https://example.com"],
		});
		expect(consoleError).not.toHaveBeenCalled();
	});

	// A type a newer build made is expected, not a write bug: it stays quiet and stays whole.
	it("stays quiet about a type this build doesn't know, and keeps it whole", () => {
		const identity = {
			type: "identity",
			name: "P",
			person: { first: "A" },
			birthday: "1990-08-23",
		};
		expect(normalizeEntryData({ ...identity })).toEqual(identity);
		expect(consoleError).not.toHaveBeenCalled();
	});

	it("logs a shape-only warning when the entry is malformed", () => {
		normalizeEntryData({
			type: "login",
			name: "Missing required password",
			username: "alice",
			urls: ["https://example.com"],
		});
		expect(consoleError).toHaveBeenCalledTimes(1);
		const msg = String(consoleError.mock.calls[0]?.[0] ?? "");
		expect(msg).toContain("unexpected shape");
		expect(msg).toContain("type=login");
		// Critical: never log the values, only the field names.
		expect(msg).not.toContain("alice");
		expect(msg).not.toContain("Missing required password");
	});

	it("returns the candidate even when validation fails (forward-compat)", () => {
		// Unknown future fields shouldn't drop the entry; the user keeps
		// their data and a re-save under the current schema later
		// (re-)applies its rules.
		const result = normalizeEntryData({
			type: "login",
			name: "Future",
			username: "alice",
			password: "x",
			urls: ["https://example.com"],
			brandNewFieldFromVersion3: true,
		} as Record<string, unknown>);
		if (result.type !== "login") throw new Error("expected login");
		expect(result.username).toBe("alice");
		expect((result as unknown as Record<string, unknown>).brandNewFieldFromVersion3).toBe(true);
	});
});

describe("entryDataSchema (discriminated union)", () => {
	it("accepts each of the four entry types", () => {
		for (const candidate of [
			{
				type: "login",
				name: "x",
				username: "u",
				password: "p",
				urls: [],
			},
			{
				type: "card",
				name: "x",
				cardholderName: "Alice",
				number: "4111",
				expMonth: "12",
				expYear: "2030",
				cvv: "123",
			},
			{ type: "note", name: "x" },
			{ type: "ssh-key", name: "x", publicKey: "...", privateKey: "..." },
		]) {
			expect(entryDataSchema.safeParse(candidate).success).toBe(true);
		}
	});

	it("rejects an unknown discriminator", () => {
		const result = entryDataSchema.safeParse({ type: "wallet", name: "x" });
		expect(result.success).toBe(false);
	});
});

describe("passkey PRF fields", () => {
	const loginWithPasskey = (passkey: Record<string, unknown>) => ({
		type: "login",
		name: "Site",
		username: "ada",
		password: "",
		urls: ["https://example.com"],
		passkeys: [
			{
				credentialId: "Q0lE",
				rpId: "example.com",
				userHandle: "dXNlcg==",
				alg: -7,
				publicKeyCose: "UEs=",
				privateKey: "U0s=",
				signCount: 0,
				createdAt: 1,
				...passkey,
			},
		],
	});

	// An older build must not strip the secrets when it re-saves a login (docs/passkey-prf.md).
	it("keeps a passkey's PRF secrets, extension data and keys it doesn't know", () => {
		const raw = loginWithPasskey({
			prf: { credWithUV: "QQ==", credWithoutUV: "Qg==" },
			fido2Extensions: { largeBlob: { uncompressedSize: 3, data: "AAAA" } },
			futureKey: 1,
		});
		expect(entryDataSchema.safeParse(raw).success).toBe(true);
		const out = normalizeEntryData(raw);
		if (out.type !== "login") throw new Error("expected login");
		expect(out.passkeys?.[0]).toEqual(raw.passkeys[0]);
	});

	it("rejects a passkey whose PRF secrets or extension data are malformed", () => {
		expect(entryDataSchema.safeParse(loginWithPasskey({ prf: { credWithUV: 1 } })).success).toBe(
			false,
		);
		// The halves become an HMAC key and must survive a credential-exchange export (Apple
		// rejects a whole transfer over one bad one): standard base64, 1 byte to 1 KiB.
		const huge = btoa("x".repeat(1025));
		for (const bad of ["not base64!", "", huge]) {
			expect(
				entryDataSchema.safeParse(
					loginWithPasskey({ prf: { credWithUV: bad, credWithoutUV: "Qg==" } }),
				).success,
			).toBe(false);
		}
		expect(
			entryDataSchema.safeParse(
				loginWithPasskey({
					fido2Extensions: { largeBlob: { uncompressedSize: "3", data: "AAAA" } },
				}),
			).success,
		).toBe(false);
		expect(entryDataSchema.safeParse(loginWithPasskey({ fido2Extensions: "junk" })).success).toBe(
			false,
		);
	});
});

describe("entryDataSchema: SSH key fields", () => {
	const key = { type: "ssh-key", name: "K", publicKey: "", privateKey: "k" };
	it("takes hosts as a list of text and agentDisabled as true", () => {
		expect(
			entryDataSchema.safeParse({ ...key, hosts: ["github.com"], agentDisabled: true }).success,
		).toBe(true);
	});
	it("refuses hosts that aren't a list of text", () => {
		expect(entryDataSchema.safeParse({ ...key, hosts: "github.com" }).success).toBe(false);
		expect(entryDataSchema.safeParse({ ...key, hosts: [1] }).success).toBe(false);
	});
});

describe("identity entries", () => {
	const full = {
		type: "identity",
		name: "Personal",
		person: { title: "Dr", first: "Ada", middle: "K", last: "Lovelace" },
		email: "ada@example.com",
		phone: "+44 20 7946 0000",
		company: "Analytical Engines",
		address: {
			street: "12 St James's Square\nFlat 2",
			city: "London",
			region: "Greater London",
			postalCode: "SW1Y 4JH",
			country: "GB",
		},
		birthday: "1815-12-10",
	};

	it("validates every field", () => {
		expect(entryDataSchema.safeParse(full).success).toBe(true);
		expect(entryDataSchema.safeParse({ type: "identity", name: "Empty" }).success).toBe(true);
	});

	it("keeps a subfield a later build adds to the address or the name", () => {
		const later = {
			...full,
			address: { ...full.address, district: "St James's" },
			person: { ...full.person, suffix: "Jr" },
		};
		expect(entryDataSchema.safeParse(later).success).toBe(true);
		expect(normalizeEntryData({ ...later })).toEqual(later);
	});
});

describe("an entry's icon", () => {
	const note = (icon: unknown) => ({ type: "note", name: "N", icon });

	it("takes any kind of icon, so one a newer build saves still imports", () => {
		expect(entryShapeIssues(note({ source: "builtin", key: "github.com" }))).toEqual([]);
		expect(entryShapeIssues(note({ source: "drawn", type: "image/avif", data: "AAAA" }))).toEqual(
			[],
		);
		expect(normalizeEntryData(note({ source: "drawn" }))).toMatchObject({
			icon: { source: "drawn" },
		});
	});

	it("refuses one that isn't an object at all", () => {
		expect(entryShapeIssues(note("github.com"))).toEqual(["icon"]);
		expect(entryShapeIssues(note([]))).toEqual(["icon"]);
	});
});

describe("a login's remembered strength", () => {
	const login = (strength: unknown) => ({
		type: "login",
		name: "L",
		urls: [],
		username: "u",
		password: "p",
		strength,
	});

	it("takes a score from 0 to 4 with its password's fingerprint", () => {
		expect(entryShapeIssues(login({ score: 4, fingerprint: "f" }))).toEqual([]);
		expect(entryShapeIssues(login({ score: 5, fingerprint: "f" }))).toEqual(["strength.score"]);
		expect(entryShapeIssues(login({ score: 1 }))).toEqual(["strength.fingerprint"]);
	});
});

describe("a login's per-URI match detection", () => {
	let consoleError: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		consoleError.mockRestore();
	});

	const login = (urlMatches: unknown) => ({
		type: "login",
		name: "Site",
		urls: ["https://example.com", "https://other.example"],
		username: "u",
		password: "p",
		urlMatches,
	});

	it("takes a match type per URL and keeps it through a read and a write", () => {
		const raw = login({ "https://example.com": "exact", "https://other.example": "regex" });
		expect(entryDataSchema.safeParse(raw).success).toBe(true);
		expect(entryShapeIssues(raw)).toEqual([]);
		const written = JSON.parse(JSON.stringify(normalizeEntryData(raw)));
		expect(normalizeEntryData(written)).toEqual(raw);
		expect(consoleError).not.toHaveBeenCalled();
	});

	it("takes a match type this build doesn't know, so the entry still imports and still writes", () => {
		const raw = login({ "https://example.com": "somethingElse" });
		expect(entryDataSchema.safeParse(raw).success).toBe(true);
		expect(entryShapeIssues(raw)).toEqual([]);
		expect(normalizeEntryData(raw)).toEqual(raw);
		expect(consoleError).not.toHaveBeenCalled();
	});

	it("takes a null match map, so an entry written that way still imports and still writes", () => {
		const raw = login(null);
		expect(entryDataSchema.safeParse(raw).success).toBe(true);
		expect(entryShapeIssues(raw)).toEqual([]);
		const written = JSON.parse(JSON.stringify(normalizeEntryData(raw)));
		expect(normalizeEntryData(written)).toEqual(raw);
		expect(consoleError).not.toHaveBeenCalled();
	});

	it("refuses a match map that is neither an object nor null", () => {
		expect(entryShapeIssues(login("exact"))).toEqual(["urlMatches"]);
		expect(entryShapeIssues(login([]))).toEqual(["urlMatches"]);
		expect(entryShapeIssues(login(1))).toEqual(["urlMatches"]);
		expect(entryShapeIssues(login(true))).toEqual(["urlMatches"]);
	});

	it("leaves an entry that carries none alone", () => {
		const raw = {
			type: "login",
			name: "Site",
			urls: ["https://example.com"],
			username: "u",
			password: "p",
		};
		const written = JSON.parse(JSON.stringify(normalizeEntryData(raw)));
		const read = normalizeEntryData(written);
		expect(read).toEqual(raw);
		expect(Object.hasOwn(read, "urlMatches")).toBe(false);
		expect(consoleError).not.toHaveBeenCalled();
	});
});
