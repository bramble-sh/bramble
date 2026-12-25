import { beforeAll, describe, expect, it } from "vitest";
import { isLogin } from "../hooks/useVault";
import {
	base64ToBase64Url,
	base64ToBytes,
	base64UrlToBase64,
	base64UrlToBytes,
	bytesToBase64,
	bytesToBase64Url,
} from "../util/bytes";
import { APPLE_EPOCH_OFFSET_MS } from "../util/epoch-shift";
import { parseCxf } from "./from-cxf";
import { testParserContext } from "./test-crypto";

/** A real P-256 key, so the COSE derivation under test runs against a genuine PKCS#8 blob. */
let keyB64Url = "";
/** The bare scalar inside it, which is the form the vault actually stores. */
let scalarB64 = "";

beforeAll(async () => {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	]);
	const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
	keyB64Url = bytesToBase64Url(pkcs8);
	const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
	scalarB64 = bytesToBase64(base64UrlToBytes(jwk.d ?? ""));
});

const payload = (...credentials: unknown[]) =>
	JSON.stringify({
		version: { major: 1, minor: 0 },
		exporterRpId: "com.apple.Passwords",
		exporterDisplayName: "Passwords",
		timestamp: 1_760_000,
		accounts: [
			{
				id: "YWNjdA",
				username: "ada",
				email: "ada@example.com",
				collections: [],
				items: [
					{
						id: "aXRlbQ",
						title: "GitHub",
						creationAt: 1_700_000_000,
						modifiedAt: 1_750_000_500,
						scope: { urls: ["https://github.com"], androidApps: [] },
						credentials,
					},
				],
			},
		],
	});

const basicAuth = {
	type: "basic-auth",
	username: { fieldType: "string", value: "octocat" },
	password: { fieldType: "concealed-string", value: "pw" },
};

const first = async (...credentials: unknown[]) => {
	const res = await parseCxf(payload(...credentials), testParserContext);
	return { res, entry: res.imported[0] };
};

describe("parseCxf: logins", () => {
	it("maps basic-auth, scope urls and timestamps back to a login", async () => {
		const { entry } = await first(basicAuth);
		expect(entry).toMatchObject({
			type: "login",
			name: "GitHub",
			username: "octocat",
			password: "pw",
			urls: ["https://github.com"],
			createdAt: 1_700_000_000_000,
			updatedAt: 1_750_000_500_000,
		});
	});

	it("pulls back dates an exporter counted from 2001 (1Password on iOS)", async () => {
		const shifted = JSON.parse(
			payload(basicAuth, {
				type: "passkey",
				credentialId: "-_--",
				rpId: "github.com",
				userHandle: "-_--",
				key: keyB64Url,
			}),
		);
		const item = shifted.accounts[0].items[0];
		item.creationAt = 1_336_232_400 + APPLE_EPOCH_OFFSET_MS / 1000;
		item.modifiedAt = 1_707_299_700 + APPLE_EPOCH_OFFSET_MS / 1000;
		const res = await parseCxf(JSON.stringify(shifted), testParserContext);
		const entry = res.imported[0];
		if (!entry || !isLogin(entry)) throw new Error("expected a login");
		expect(entry.createdAt).toBe(1_336_232_400_000);
		expect(entry.updatedAt).toBe(1_707_299_700_000);
		expect(entry.passkeys?.[0]?.createdAt).toBe(1_336_232_400_000);
	});

	it("matches a login on a port exactly (#145)", async () => {
		const ported = payload(basicAuth).replace("https://github.com", "http://nas.local:5000");
		const res = await parseCxf(ported, testParserContext);
		expect(res.imported[0]).toMatchObject({
			urls: ["http://nas.local:5000"],
			subdomainMatch: "exact",
		});
	});

	it("matches a bare host with a port exactly too", async () => {
		const bare = payload(basicAuth).replace("https://github.com", "nas.local:5000");
		const res = await parseCxf(bare, testParserContext);
		expect(res.imported[0]).toMatchObject({
			urls: ["nas.local:5000"],
			subdomainMatch: "exact",
		});
	});

	it("rebuilds an otpauth uri from the structured TOTP fields", async () => {
		const { entry } = await first(basicAuth, {
			type: "totp",
			secret: "JBSWY3DPEHPK3PXP",
			period: 60,
			digits: 8,
			algorithm: "sha256",
			issuer: "GitHub",
			username: "octocat",
		});
		if (!entry || !isLogin(entry)) throw new Error("expected a login");
		expect(entry.totp).toContain("secret=JBSWY3DPEHPK3PXP");
		expect(entry.totp).toContain("digits=8");
		expect(entry.totp).toContain("period=60");
		expect(entry.totp).toContain("algorithm=SHA256");
	});

	it("keeps an unreadable TOTP secret as a custom field and warns", async () => {
		const { res, entry } = await first(basicAuth, { type: "totp", secret: "not base32 !!" });
		if (!entry || !isLogin(entry)) throw new Error("expected a login");
		expect(entry.totp).toBeUndefined();
		expect(entry.customFields).toContainEqual({
			key: "TOTP",
			value: "not base32 !!",
			hidden: true,
		});
		expect(res.warnings[0]).toMatch(/one-time-code/);
	});
});

describe("parseCxf: passkeys", () => {
	it("unpacks the PKCS#8 to the raw scalar the signer needs, and rebuilds the public key", async () => {
		const { entry } = await first({
			type: "passkey",
			credentialId: "-_--",
			rpId: "github.com",
			username: "octocat",
			userDisplayName: "Octo Cat",
			userHandle: "-_--",
			key: keyB64Url,
		});
		if (!entry || !isLogin(entry)) throw new Error("expected a login");
		const [pk] = entry.passkeys ?? [];
		expect(pk?.credentialId).toBe(base64UrlToBase64("-_--"));
		// NOT the PKCS#8 blob: core-rust signs with the bare scalar, so storing the DER would
		// import cleanly and then fail every assertion.
		expect(pk?.privateKey).toBe(scalarB64);
		expect(base64ToBytes(pk?.privateKey ?? "")).toHaveLength(32);
		expect(pk?.rpId).toBe("github.com");
		expect(pk?.alg).toBe(-7);
		expect(pk?.signCount).toBe(0);
		// COSE_Key EC2/P-256: map(5), kty 2, alg -7, crv 1, then the two 32-byte coordinates.
		const cose = base64ToBase64Url(pk?.publicKeyCose ?? "");
		expect(cose).not.toBe("");
		expect([...atob(pk?.publicKeyCose ?? "")].map((c) => c.charCodeAt(0)).slice(0, 7)).toEqual([
			0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01,
		]);
	});

	it("gives a passkey item with no scope its rpId as the website", async () => {
		const unscoped = JSON.parse(
			payload({
				type: "passkey",
				credentialId: "-_--",
				rpId: "github.com",
				username: "octocat",
				userHandle: "-_--",
				key: keyB64Url,
			}),
		);
		delete unscoped.accounts[0].items[0].scope;
		const res = await parseCxf(JSON.stringify(unscoped), testParserContext);
		expect(res.imported[0]).toMatchObject({ urls: ["https://github.com"] });
	});

	// The caps every file importer applies, before anything is decoded.
	it("skips a passkey with an invalid relying-party id or oversized ids, and says why", async () => {
		const base = {
			type: "passkey",
			credentialId: "-_--",
			rpId: "github.com",
			userHandle: "-_--",
			key: keyB64Url,
		};
		const huge = bytesToBase64Url(new Uint8Array(2000));
		for (const bad of [
			{ rpId: "" },
			{ rpId: "not a host" },
			{ credentialId: huge },
			{ userHandle: huge },
		]) {
			const { res, entry } = await first(basicAuth, { ...base, ...bad });
			if (!entry || !isLogin(entry)) throw new Error("expected a login");
			expect(entry.passkeys).toBeUndefined();
			expect(res.warnings.join(" ")).toMatch(/passkey on "GitHub"/);
		}
	});

	it("skips a passkey whose key we can't read, keeping the rest of the item", async () => {
		const { res, entry } = await first(basicAuth, {
			type: "passkey",
			credentialId: "-_--",
			rpId: "github.com",
			userHandle: "-_--",
			key: bytesToBase64Url(new Uint8Array([1, 2, 3])),
		});
		if (!entry || !isLogin(entry)) throw new Error("expected a login");
		expect(entry.username).toBe("octocat");
		expect(entry.passkeys).toBeUndefined();
		expect(res.warnings[0]).toMatch(/passkey/);
	});
});

describe("parseCxf: passkey extensions", () => {
	const UV = new Uint8Array(32).fill(0xaa);
	const NO_UV = new Uint8Array(32).fill(0xbb);
	const passkeyWith = async (fido2Extensions: unknown) => {
		const { res, entry } = await first({
			type: "passkey",
			credentialId: "-_--",
			rpId: "github.com",
			username: "octocat",
			userHandle: "-_--",
			key: keyB64Url,
			fido2Extensions,
		});
		if (!entry || !isLogin(entry)) throw new Error("expected a login");
		return { res, pk: entry.passkeys?.[0] };
	};

	it("keeps a passkey's PRF secrets from hmacCredentials", async () => {
		const { res, pk } = await passkeyWith({
			hmacCredentials: {
				algorithm: "hmac-sha256",
				credWithUV: bytesToBase64Url(UV),
				credWithoutUV: bytesToBase64Url(NO_UV),
			},
		});
		expect(pk?.prf).toEqual({ credWithUV: bytesToBase64(UV), credWithoutUV: bytesToBase64(NO_UV) });
		expect(pk?.fido2Extensions).toBeUndefined();
		expect(res.warnings).toEqual([]);
	});

	it("fills a missing credWithoutUV so the passkey can be exported again", async () => {
		const { pk } = await passkeyWith({ hmacCredentials: { credWithUV: bytesToBase64Url(UV) } });
		expect(pk?.prf?.credWithUV).toBe(bytesToBase64(UV));
		expect(base64ToBytes(pk?.prf?.credWithoutUV ?? "")).toHaveLength(32);
	});

	it("leaves out a PRF secret with an unknown algorithm and says so", async () => {
		const { res, pk } = await passkeyWith({
			hmacCredentials: {
				algorithm: "hmac-sha512",
				credWithUV: bytesToBase64Url(UV),
				credWithoutUV: bytesToBase64Url(NO_UV),
			},
		});
		expect(pk).toBeDefined();
		expect(pk?.prf).toBeUndefined();
		expect(res.warnings).toEqual([expect.stringMatching(/had a PRF secret Bramble can't use/)]);
	});

	it("keeps other fido2Extensions members verbatim", async () => {
		const { pk } = await passkeyWith({
			largeBlob: { uncompressedSize: 3, data: "AAAA" },
			credBlob: "AQ",
		});
		expect(pk?.fido2Extensions).toEqual({
			largeBlob: { uncompressedSize: 3, data: "AAAA" },
			credBlob: "AQ",
		});
		expect(pk?.prf).toBeUndefined();
	});

	// The vault refuses a malformed large blob (Apple's decoder fails a whole transfer on one), so
	// it costs that member and nothing else.
	it("leaves out a malformed largeBlob, keeping the passkey and other members, and says so", async () => {
		const { res, pk } = await passkeyWith({
			largeBlob: { uncompressedSize: "3", data: "AAAA" },
			credBlob: "AQ",
		});
		expect(pk?.fido2Extensions).toEqual({ credBlob: "AQ" });
		expect(res.warnings).toEqual([expect.stringMatching(/large blob Bramble can't use/)]);
	});

	it("imports the passkey when fido2Extensions is junk", async () => {
		const { pk } = await passkeyWith("junk");
		expect(pk).toBeDefined();
		expect(pk?.prf).toBeUndefined();
		expect(pk?.fido2Extensions).toBeUndefined();
	});
});

describe("parseCxf: other credential types", () => {
	it("splits a card's year-month expiry back into month and year", async () => {
		const { entry } = await first({
			type: "credit-card",
			number: { fieldType: "concealed-string", value: "4111111111111111" },
			fullName: { fieldType: "string", value: "Ada Lovelace" },
			verificationNumber: { fieldType: "concealed-string", value: "123" },
			expiryDate: { fieldType: "year-month", value: "2030-04" },
		});
		expect(entry).toMatchObject({
			type: "card",
			number: "4111111111111111",
			cardholderName: "Ada Lovelace",
			cvv: "123",
			expMonth: "4",
			expYear: "2030",
			// No cardType on the wire, so the brand is derived from the number.
			brand: "Visa",
		});
	});

	it("wraps a CXF ssh key's PKCS#8 DER back into PEM", async () => {
		const der = bytesToBase64Url(new Uint8Array([0x30, 0x81, 0x87, 0x02, 0x01, 0x00]));
		const { entry } = await first({ type: "ssh-key", keyType: "ssh-ed25519", privateKey: der });
		expect(entry).toMatchObject({ type: "ssh-key", keyType: "ssh-ed25519" });
		const pem = entry && "privateKey" in entry ? entry.privateKey : "";
		expect(pem).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
		expect(pem).toContain(base64UrlToBase64(der));
	});

	it("salvages a credential type we don't model into custom fields, and says so", async () => {
		const { res, entry } = await first({ type: "wifi", ssid: "Home", networkSecurityType: "wpa2" });
		expect(entry).toMatchObject({ type: "note", name: "GitHub" });
		expect(entry?.customFields).toEqual([
			{ key: "ssid", value: "Home" },
			{ key: "networkSecurityType", value: "wpa2" },
		]);
		expect(res.warnings[0]).toMatch(/wifi/);
	});

	it("keeps an identity document's details under their names, its number hidden", async () => {
		const field = (value: string, fieldType = "string") => ({ fieldType, value });
		const { res, entry } = await first({
			type: "passport",
			passportNumber: field("X123"),
			issuingCountry: field("GB", "country-code"),
			fullName: field("Ada Lovelace"),
			expiryDate: field("2030-01-01", "date"),
		});
		expect(entry).toMatchObject({ type: "note", name: "GitHub" });
		expect(entry?.customFields).toEqual([
			{ key: "Passport number", value: "X123", hidden: true },
			{ key: "Issuing country", value: "GB" },
			{ key: "Full name", value: "Ada Lovelace" },
			{ key: "Expires", value: "2030-01-01" },
		]);
		expect(res.warnings[0]).toMatch(/passport/);
	});

	it("salvages a modelled type that arrived malformed rather than dropping the item", async () => {
		// No `secret`, so it fails the TOTP schema and falls through to the salvage path.
		const { res, entry } = await first({ type: "totp", issuer: "GitHub" });
		expect(entry?.customFields).toEqual([{ key: "issuer", value: "GitHub" }]);
		expect(res.warnings[0]).toMatch(/totp/);
	});

	it("folds several notes into one entry and joins them", async () => {
		const note = (value: string) => ({ type: "note", content: { fieldType: "string", value } });
		const { entry } = await first(note("first"), note("second"));
		expect(entry).toMatchObject({ type: "note", notes: "first\n\nsecond" });
	});
});

describe("parseCxf: robustness", () => {
	it("skips an item with nothing in it", async () => {
		const res = await parseCxf(payload(), testParserContext);
		expect(res.imported).toHaveLength(0);
		expect(res.skipped).toBe(1);
	});

	it("throws on input that isn't CXF at all", async () => {
		await expect(parseCxf("not json", testParserContext)).rejects.toThrow(/credential exchange/);
		await expect(parseCxf('{"hello":"world"}', testParserContext)).rejects.toThrow(
			/credential exchange/,
		);
	});

	it("accepts bytes as well as text, so a CXF file drops into the same path", async () => {
		const bytes = new TextEncoder().encode(payload(basicAuth));
		const res = await parseCxf(bytes, testParserContext);
		expect(res.imported).toHaveLength(1);
	});
});

// docs/identities.md, "Importing and exporting". CXF's person-name and address credentials, each
// field an EditableField as the spec writes it.
describe("parseCxf: identities", () => {
	const personName = {
		type: "person-name",
		title: { fieldType: "string", value: "Dr" },
		given: { fieldType: "string", value: "Ada" },
		given2: { fieldType: "string", value: "King" },
		surnamePrefix: { fieldType: "string", value: "de" },
		surname: { fieldType: "string", value: "Lovelace" },
		generation: { fieldType: "string", value: "II" },
	};
	const address = {
		type: "address",
		streetAddress: { fieldType: "string", value: "12 St James's Square\nFlat 2" },
		postalCode: { fieldType: "string", value: "SW1Y 4JH" },
		city: { fieldType: "string", value: "London" },
		territory: { fieldType: "subdivision-code", value: "Greater London" },
		country: { fieldType: "country-code", value: "GB" },
		tel: { fieldType: "string", value: "+44 20 7946 0000" },
	};

	it("make an identity from a name and an address", async () => {
		const res = await parseCxf(payload(personName, address), {
			...testParserContext,
			identities: true,
		});
		expect(res.imported[0]).toMatchObject({
			type: "identity",
			name: "GitHub",
			person: { title: "Dr", first: "Ada", middle: "King", last: "de Lovelace" },
			phone: "+44 20 7946 0000",
			address: {
				street: "12 St James's Square\nFlat 2",
				city: "London",
				region: "Greater London",
				postalCode: "SW1Y 4JH",
				country: "GB",
			},
		});
		expect(res.imported[0]?.customFields).toEqual([{ key: "Suffix", value: "II" }]);
		expect(res.warnings).toEqual([]);
	});

	it("keep a driving licence beside them on the identity, its number hidden", async () => {
		const licence = {
			type: "drivers-license",
			licenseNumber: { fieldType: "string", value: "LOVEL815" },
			licenseClass: { fieldType: "string", value: "B" },
		};
		const res = await parseCxf(payload(personName, address, licence), {
			...testParserContext,
			identities: true,
		});
		expect(res.imported[0]).toMatchObject({ type: "identity", person: { first: "Ada" } });
		expect(res.imported[0]?.customFields).toEqual([
			{ key: "Suffix", value: "II" },
			{ key: "License number", value: "LOVEL815", hidden: true },
			{ key: "License class", value: "B" },
		]);
	});

	/** The first entry, with the identities flag on. */
	const on = async (...credentials: unknown[]) => ({
		entry: (await parseCxf(payload(...credentials), { ...testParserContext, identities: true }))
			.imported[0],
	});

	it("stay details of an entry that signs in, pays or connects, which keeps its credential", async () => {
		const card = {
			type: "credit-card",
			number: { fieldType: "concealed-string", value: "4111111111111111" },
		};
		const ssh = { type: "ssh-key", keyType: "ssh-ed25519", privateKey: "AAAA" };
		for (const [credential, kept] of [
			[basicAuth, { type: "login", password: basicAuth.password.value }],
			[card, { type: "card", number: "4111111111111111" }],
			[ssh, { type: "ssh-key" }],
		] as const) {
			for (const read of [on, first]) {
				const { entry } = await read(personName, address, credential);
				expect(entry).toMatchObject(kept);
				expect(entry?.customFields).toContainEqual({ key: "Last name", value: "Lovelace" });
				expect(entry?.customFields).toContainEqual({ key: "City", value: "London" });
			}
		}
	});

	it("keep a second name or address as custom fields", async () => {
		const { entry } = await on(
			personName,
			address,
			{ ...personName, surname: { fieldType: "string", value: "Byron" } },
			{ ...address, city: { fieldType: "string", value: "Ockham" } },
		);
		expect(entry).toMatchObject({
			type: "identity",
			person: { last: "de Lovelace" },
			address: { city: "London" },
		});
		expect(entry?.customFields).toContainEqual({ key: "Last name", value: "Byron" });
		expect(entry?.customFields).toContainEqual({ key: "City", value: "Ockham" });
	});

	it("take no country, email, company or birthday from another record on the item", async () => {
		const { country: _, ...noCountry } = address;
		const text = (value: string) => ({ fieldType: "string", value });
		const accra = { type: "address", city: text("Accra"), country: text("GH") };
		const licence = { type: "drivers-license", country: text("GH") };
		for (const other of [accra, licence]) {
			const { entry } = await on(personName, noCountry, other);
			expect(entry).toMatchObject({ type: "identity", address: { city: "London" } });
			expect(entry).not.toHaveProperty("address.country");
			expect(entry?.customFields).toContainEqual({ key: "Country", value: "GH" });
		}

		const gym = {
			type: "gym-card",
			email: text("desk@gym.example"),
			company: text("Gym"),
			birthday: text("1990-01-02"),
			country: text("GH"),
		};
		const { entry } = await on(personName, gym);
		for (const part of ["address", "email", "company", "birthday"]) {
			expect(entry).not.toHaveProperty(part);
		}
		for (const key of ["email", "company", "birthday", "country"] as const) {
			expect(entry?.customFields).toContainEqual({ key, value: gym[key].value });
		}
	});

	it("take a country with no code from the item's own custom fields, past another record's", async () => {
		const { country: _, ...noCountry } = address;
		const { entry } = await on(
			personName,
			noCountry,
			{ type: "drivers-license", country: { fieldType: "string", value: "GH" } },
			{
				type: "custom-fields",
				fields: [{ fieldType: "string", value: "Freedonia", label: "Country" }],
			},
		);
		expect(entry).toMatchObject({ address: { city: "London", country: "Freedonia" } });
		expect(entry?.customFields).toContainEqual({ key: "Country", value: "GH" });
	});

	it("keep every value as a custom field while identities are off", async () => {
		const accra = { type: "address", city: { fieldType: "string", value: "Accra" } };
		const { entry } = await first(address, accra);
		expect(entry?.type).toBe("note");
		expect(entry?.customFields).toContainEqual({ key: "City", value: "London" });
		expect(entry?.customFields).toContainEqual({ key: "City", value: "Accra" });
		expect(entry?.customFields).toContainEqual({ key: "Country", value: "GB" });
	});
});
