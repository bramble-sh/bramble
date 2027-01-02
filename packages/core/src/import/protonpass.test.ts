import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { testParserContext } from "../exchange/test-crypto";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { parseProtonPass } from "./protonpass";
import type { ImportAttachment } from "./types";

const ppx = (data: unknown): Uint8Array =>
	zipSync({ "Proton Pass/data.json": strToU8(JSON.stringify(data)) });

describe("parseProtonPass", () => {
	it("maps logins/cards/notes, keeps a distinct email, and skips trashed items", async () => {
		const res = await parseProtonPass(
			ppx({
				vaults: {
					v1: {
						name: "Personal",
						items: [
							{
								state: 1,
								data: {
									type: "login",
									metadata: { name: "GitHub", note: "n" },
									content: {
										itemEmail: "a@b.com",
										itemUsername: "octo",
										password: "pw",
										urls: ["https://github.com"],
										totpUri: "otpauth://t",
									},
									extraFields: [{ fieldName: "Recovery", type: "hidden", data: { content: "R" } }],
								},
							},
							{
								state: 1,
								data: {
									type: "creditCard",
									metadata: { name: "Visa" },
									content: {
										cardholderName: "A B",
										number: "4111111111111111",
										verificationNumber: "123",
										expirationDate: "032027",
										pin: "0000",
									},
								},
							},
							{ state: 2, data: { type: "login", metadata: { name: "trashed" }, content: {} } },
							{ state: 1, data: { type: "note", metadata: { name: "Note", note: "body" } } },
						],
					},
				},
			}),
			testParserContext,
		);

		// trashed item excluded.
		expect(res.imported).toHaveLength(3);
		expect(res.byType).toEqual({ login: 1, card: 1, note: 1 });

		expect(res.imported[0]).toMatchObject({
			type: "login",
			username: "octo",
			password: "pw",
			urls: ["https://github.com"],
			totp: "otpauth://t",
		});
		// distinct email retained; hidden extra field preserved.
		expect(res.imported[0]?.customFields).toEqual([
			{ key: "email", value: "a@b.com" },
			{ key: "Recovery", value: "R", hidden: true },
		]);

		expect(res.imported[1]).toMatchObject({
			type: "card",
			cvv: "123",
			expMonth: "3",
			expYear: "2027",
			brand: "Visa",
		});
		// PIN has no card slot → kept as a hidden custom field.
		expect(res.imported[1]?.customFields).toEqual([{ key: "PIN", value: "0000", hidden: true }]);
	});

	it("handles YYYY-MM expiry too", async () => {
		const res = await parseProtonPass(
			ppx({
				vaults: {
					v1: {
						items: [
							{
								state: 1,
								data: {
									type: "creditCard",
									metadata: { name: "C" },
									content: { number: "4111", expirationDate: "2027-03" },
								},
							},
						],
					},
				},
			}),
			testParserContext,
		);
		expect(res.imported[0]).toMatchObject({ expMonth: "3", expYear: "2027" });
	});
});

describe("parseProtonPass tags", () => {
	// Proton organises by vault, which is the closest thing its export has to a tag.
	it("tags each item with the vault it came from", async () => {
		const res = await parseProtonPass(
			ppx({
				vaults: {
					v1: {
						name: "Work",
						items: [{ state: 1, data: { type: "login", metadata: { name: "Jira" }, content: {} } }],
					},
				},
			}),
			testParserContext,
		);
		expect(res.imported[0]?.tags).toEqual(["Work"]);
	});

	it("leaves tags off when the vault is unnamed", async () => {
		const res = await parseProtonPass(
			ppx({
				vaults: {
					v1: {
						items: [{ state: 1, data: { type: "login", metadata: { name: "Jira" }, content: {} } }],
					},
				},
			}),
			testParserContext,
		);
		expect(res.imported[0]?.tags).toBeUndefined();
	});
});

// Written by Proton Pass 1.43.0 for a throwaway webauthn.io account; see the fixtures README.
const REAL_CONTENT =
	"gqFj3AHCzIjMo2tlecyGzKNrdHnMgsyhdMymYXNzaWduzKFjzKNFQzLMo2tpZMyQzKNhbGfMgsyhdMymYXNzaWduzKFjzKVFUzI1Nsyka29wc8yQzKNiaXbMkMyjcGFyzJTMksyCzKF0zKNpbnTMoWPM/8yCzKF0zKNpbnTMoWPMgcylaW5uZXLM3AAQAQAAAAAAAAAAAAAAAAAAAMySzILMoXTMo2ludMyhY8z+zILMoXTMpWJ5dGVzzKFjzNwAIC9QzMzM9SjMzMyUzMzMwszMzPwBEczMzPhizMzMr8zMzPNKzMzMxMzMzNPMzMyRYw8qeMzMzM9PNszMzMvMzMyTzMzMm8zMzPlxFivMzMy7zJLMgsyhdMyjaW50zKFjzP3MgsyhdMylYnl0ZXPMoWPM3AAgEczMzIF9eG9oCWoVzMzMuczMzJzMzMzSzMzMimZcNszMzLTMzMzyAMzMzI7MzMz5eDMszMzMn8zMzMl7DMzMzLc/zMzM01DMksyCzKF0zKNpbnTMoWPM/MyCzKF0zKVieXRlc8yhY8zcACAvB8zMzMXMzMzPzMzMzszMzKHMzMy9zMzMqSQuAMzMzPjMzMzGzMzMwczMzIvMzMzXM8zMzOREUU/MzMyNzMzM18zMzLFiGVbMzMy0RSh5zMzM9cyjY2lkzNwAEMzMzNkHzMzM8czMzK/MzMzjJ8zMzKIpe8zMzPdtIE1PzMzMwMzMzKbMo3JpZMyrd2ViYXV0aG4uaW/Mo3VoZMzcABJ3ZWJhdXRobmlvLXRlc3RpbmfMo2NudMzAzKNleHTMgcyraG1hY19zZWNyZXTMwMyjdWRuzKd0ZXN0aW5nzKJ1bsyndGVzdGluZ6F2AQ==";
// COSE_Key built from the x and y Proton stored next to the scalar, so matching it proves we read
// the private key that belongs to the public key webauthn.io holds.
const REAL_PUBLIC_KEY_COSE =
	"pQECAyYgASFYIC9Q9SiUwvwBEfhir/NKxNORYw8qeM9PNsuTm/lxFiu7IlggEYF9eG9oCWoVuZzSimZcNrTyAI75eDMsn8l7DLc/01A=";

/** The subset of MessagePack rmp_serde writes for a ProtonPassKey, to build variants. */
function pack(v: unknown): number[] {
	const head = (fix: number, wide: number, n: number) =>
		n < 16 ? [fix | n] : [wide, n >> 8, n & 0xff];
	if (v === null) return [0xc0];
	if (typeof v === "number") {
		if (v >= -32 && v <= 0x7f) return [v & 0xff];
		if (v >= 0 && v <= 0xff) return [0xcc, v];
		throw new Error("pack: number out of range");
	}
	if (typeof v === "string") {
		const b = [...new TextEncoder().encode(v)];
		return b.length < 32 ? [0xa0 | b.length, ...b] : [0xd9, b.length, ...b];
	}
	// rmp_serde writes a Vec<u8> as an array of ints, not as bin.
	if (v instanceof Uint8Array) return pack([...v]);
	if (Array.isArray(v)) return [...head(0x90, 0xdc, v.length), ...v.flatMap(pack)];
	const entries = Object.entries(v as Record<string, unknown>);
	return [
		...head(0x80, 0xde, entries.length),
		...entries.flatMap(([k, x]) => [...pack(k), ...pack(x)]),
	];
}

const SCALAR = new Uint8Array(32).fill(0x11);
const protonRecord = (over: Record<string, unknown> = {}) => ({
	key: {
		kty: { t: "assign", c: "EC2" },
		kid: [],
		alg: { t: "assign", c: "ES256" },
		kops: [],
		biv: [],
		par: [
			[
				{ t: "int", c: -1 },
				{ t: "int", c: { inner: [1, ...new Array(15).fill(0)] } },
			],
			[
				{ t: "int", c: -4 },
				{ t: "bytes", c: SCALAR },
			],
		],
	},
	cid: new Uint8Array(16).fill(7),
	rid: "example.com",
	uhd: new Uint8Array([1, 2, 3]),
	cnt: null,
	ext: { hmac_secret: null },
	udn: "Alice",
	un: "alice",
	...over,
});
const protonContent = (record: unknown, version = 1) =>
	bytesToBase64(new Uint8Array(pack({ c: new Uint8Array(pack(record)), v: version })));

const loginWithPasskeys = (passkeys: unknown[]) =>
	ppx({
		vaults: {
			v1: {
				items: [
					{
						state: 1,
						createTime: 1700000000,
						data: {
							type: "login",
							metadata: { name: "Site" },
							content: { itemUsername: "alice", password: "", urls: [], passkeys },
						},
					},
				],
			},
		},
	});

describe("parseProtonPass passkeys", () => {
	it("imports a passkey Proton Pass wrote", async () => {
		const res = await parseProtonPass(
			loginWithPasskeys([
				{
					keyId: "2Qfxr-Mnoil7920gTU_Apg",
					content: REAL_CONTENT,
					domain: "webauthn.io",
					rpId: "webauthn.io",
					rpName: "webauthn.io",
					userName: "testing",
					userDisplayName: "testing",
					userId: "d2ViYXV0aG5pby10ZXN0aW5n",
					createTime: 1793504897,
					note: "",
					credentialId: "2Qfxr+Mnoil7920gTU/Apg==",
					userHandle: "d2ViYXV0aG5pby10ZXN0aW5n",
				},
			]),
			testParserContext,
		);
		expect(res.warnings).toEqual([]);
		const passkeys = res.imported[0]?.type === "login" ? res.imported[0].passkeys : undefined;
		expect(passkeys).toEqual([
			{
				credentialId: "2Qfxr+Mnoil7920gTU/Apg==",
				rpId: "webauthn.io",
				rpName: "webauthn.io",
				userHandle: "d2ViYXV0aG5pby10ZXN0aW5n",
				userName: "testing",
				userDisplayName: "testing",
				alg: -7,
				publicKeyCose: REAL_PUBLIC_KEY_COSE,
				privateKey: expect.any(String),
				signCount: 0,
				createdAt: 1793504897000,
			},
		]);
	});

	it("reads names from the record when the export leaves them out", async () => {
		const res = await parseProtonPass(
			loginWithPasskeys([{ content: protonContent(protonRecord()) }]),
			testParserContext,
		);
		const login = res.imported[0];
		expect(login?.type === "login" && login.passkeys?.[0]).toMatchObject({
			credentialId: bytesToBase64(new Uint8Array(16).fill(7)),
			rpId: "example.com",
			userHandle: "AQID",
			userName: "alice",
			userDisplayName: "Alice",
			privateKey: bytesToBase64(SCALAR),
			createdAt: 1700000000000,
		});
		expect(res.warnings).toEqual([
			'"Site" passkey 1 had no valid creation date; a fallback date was used.',
		]);
	});

	it("skips a passkey it can't read and keeps the login", async () => {
		const cases: [unknown, RegExp][] = [
			[{ content: protonContent(protonRecord(), 2) }, /newer Proton Pass format/],
			[
				{ content: protonContent(protonRecord({ key: { kty: { t: "assign", c: "OKP" } } })) },
				/key type other than P-256/,
			],
			[{ content: protonContent(protonRecord({ rid: "not a host" })) }, /invalid relying-party ID/],
			[{ content: protonContent(protonRecord({ uhd: null })) }, /no user handle/],
			[{ content: bytesToBase64(new TextEncoder().encode("hello")) }, /couldn't be read/],
			[{ content: 42 }, /unexpected shape/],
		];
		for (const [passkey, warning] of cases) {
			const res = await parseProtonPass(loginWithPasskeys([passkey]), testParserContext);
			expect(res.imported).toHaveLength(1);
			const login = res.imported[0];
			expect(login?.type === "login" && login.passkeys).toBeUndefined();
			expect(res.warnings).toEqual([expect.stringMatching(warning)]);
			expect(res.warnings[0]).toMatch(/^"Site" passkey 1 .*skipped\.$/);
		}
	});

	const importOne = async (over: Record<string, unknown>) => {
		const res = await parseProtonPass(
			loginWithPasskeys([{ createTime: 1793504897, content: protonContent(protonRecord(over)) }]),
			testParserContext,
		);
		const login = res.imported[0];
		return { res, passkey: login?.type === "login" ? login.passkeys?.[0] : undefined };
	};

	it("keeps the PRF secret and warns only about the counter", async () => {
		const { res, passkey } = await importOne({
			cnt: 5,
			ext: { hmac_secret: { cred_with_uv: SCALAR, cred_without_uv: null } },
		});
		expect(passkey?.prf?.credWithUV).toBe(bytesToBase64(SCALAR));
		// Proton never produced a without-UV output, so a fresh half loses nothing; CXF needs both.
		expect(base64ToBytes(passkey?.prf?.credWithoutUV ?? "")).toHaveLength(32);
		expect(passkey?.prf?.credWithoutUV).not.toBe(passkey?.prf?.credWithUV);
		expect(res.warnings).toEqual(['"Site" passkey 1 had its signature counter reset to zero.']);
	});

	it("keeps both halves when Proton has both", async () => {
		const withoutUV = new Uint8Array(32).fill(0x22);
		const { passkey } = await importOne({
			ext: { hmac_secret: { cred_with_uv: SCALAR, cred_without_uv: withoutUV } },
		});
		expect(passkey?.prf).toEqual({
			credWithUV: bytesToBase64(SCALAR),
			credWithoutUV: bytesToBase64(withoutUV),
		});
	});

	it("warns and leaves the PRF secret out when it can't be read", async () => {
		const { res, passkey } = await importOne({ ext: { hmac_secret: "junk" } });
		expect(passkey).toBeDefined();
		expect(passkey?.prf).toBeUndefined();
		expect(res.warnings).toEqual([
			expect.stringMatching(/^"Site" passkey 1 had a PRF secret Bramble couldn't read/),
		]);
	});

	it("imports no PRF secret when Proton has none", async () => {
		const { res, passkey } = await importOne({});
		expect(passkey?.prf).toBeUndefined();
		expect(res.warnings).toEqual([]);
	});

	it("blames the crypto module, not the file, when no passkey converts", async () => {
		const res = await parseProtonPass(
			loginWithPasskeys([{ createTime: 1793504897, content: protonContent(protonRecord()) }]),
			{ passkeyImportPkcs8: () => Promise.reject(new Error("not wired")) },
		);
		expect(res.warnings).toEqual([
			'"Site" passkey 1 has invalid private-key material and was skipped.',
			expect.stringMatching(/crypto module is out of date/),
		]);
	});
});

// Proton names each exported file <base>.<hex |hash(shareId)|><hex |hash(fileID)|><ext>, with the
// Java-style string hash. "hello" hashes to 99162322 (5e918d2); "polygenelubricants" to -2^31.
const oneVault = (...items: Record<string, unknown>[]) => ({
	vaults: { v1: { items: items.map((item) => ({ state: 1, ...item })) } },
});
const ppxWith = (data: unknown, files: Record<string, string> = {}): Uint8Array =>
	zipSync({
		"Proton Pass/data.json": strToU8(JSON.stringify(data)),
		...Object.fromEntries(
			Object.entries(files).map(([name, body]) => [`Proton Pass/files/${name}`, strToU8(body)]),
		),
	});
const text = async (a: ImportAttachment | undefined) =>
	a?.source.kind === "blob" ? await a.source.blob.text() : undefined;

describe("parseProtonPass files", () => {
	it("carries each item's files across under the names they had in Proton", async () => {
		const res = await parseProtonPass(
			ppxWith(
				oneVault(
					{
						shareId: "hello",
						files: ["sample.5e918d28f86536.pdf", "README.5e918d2431b8ed6"],
						data: { type: "login", metadata: { name: "Test" }, content: {} },
					},
					{
						shareId: "hello",
						files: ["notes.5e918d2ff.txt"],
						data: { type: "note", metadata: { name: "Notes" } },
					},
				),
				{
					"sample.5e918d28f86536.pdf": "pdf bytes",
					"README.5e918d2431b8ed6": "readme",
					"notes.5e918d2ff.txt": "note",
				},
			),
			testParserContext,
		);
		const [login, note] = res.imported;
		expect(res.attachments?.map((a) => [a.entry, a.name, a.mime, a.size])).toEqual([
			[login, "sample.pdf", "application/pdf", 9],
			[login, "README", "application/octet-stream", 6],
			[note, "notes.txt", "text/plain", 4],
		]);
		expect(await text(res.attachments?.[0])).toBe("pdf bytes");
		expect(res.warnings).toEqual([]);
	});

	it("reads the vault's half of the name with the sign bit set", async () => {
		const res = await parseProtonPass(
			ppxWith(
				oneVault({
					shareId: "polygenelubricants",
					files: ["scan.80000000c0ffee.png"],
					data: { type: "note", metadata: { name: "Scan" } },
				}),
				{ "scan.80000000c0ffee.png": "png" },
			),
			testParserContext,
		);
		expect(res.attachments?.map((a) => a.name)).toEqual(["scan.png"]);
	});

	it("finds a file Proton renamed on its way into the zip", async () => {
		const res = await parseProtonPass(
			ppxWith(
				oneVault({
					shareId: "hello",
					files: ["a\\b.5e918d21.txt"],
					data: { type: "note", metadata: { name: "Note" } },
				}),
				{ "a_b.5e918d21.txt": "slashed" },
			),
			testParserContext,
		);
		expect(res.attachments?.map((a) => a.name)).toEqual(["a_b.txt"]);
		expect(await text(res.attachments?.[0])).toBe("slashed");
	});

	it("keeps the export's name when it doesn't carry the vault's hash", async () => {
		const res = await parseProtonPass(
			ppxWith(
				oneVault({
					shareId: "hello",
					files: ["odd.name.txt"],
					data: { type: "note", metadata: { name: "Note" } },
				}),
				{ "odd.name.txt": "odd" },
			),
			testParserContext,
		);
		expect(res.attachments?.map((a) => a.name)).toEqual(["odd.name.txt"]);
	});

	it("says so when an item names a file the export does not hold", async () => {
		const res = await parseProtonPass(
			ppxWith(
				oneVault({
					shareId: "hello",
					files: ["gone.5e918d21.pdf"],
					data: { type: "note", metadata: { name: "Note" } },
				}),
			),
			testParserContext,
		);
		expect(res.imported).toHaveLength(1);
		expect(res.attachments).toBeUndefined();
		expect(res.warnings).toEqual([
			"1 attachment(s) are named in this export but not stored in it.",
		]);
	});
});

// autofillUrls carries every website with its rule; urls repeats only the Default ones.
const loginWithUrls = (content: Record<string, unknown>) =>
	ppxWith(oneVault({ data: { type: "login", metadata: { name: "Site" }, content } }));

describe("parseProtonPass websites", () => {
	it("maps supported Proton autofill rules per URI and warns only for unsupported ones", async () => {
		const res = await parseProtonPass(
			loginWithUrls({
				autofillUrls: [
					{ url: "https://default.example.com/", mode: 0 },
					{ url: "https://host.example.com/login", mode: 1 },
					{ url: "https://never.example.com/", mode: 2 },
					{ url: "https://starts.example.com/app", mode: 3 },
					{ url: "*.pattern.example.com", mode: 4 },
					{ url: "^https://regex\\.example\\.com/", mode: 5 },
					{ url: "https://path.example.com/a/b", mode: 6 },
				],
				urls: ["https://default.example.com/"],
			}),
			testParserContext,
		);
		expect(res.imported[0]).toMatchObject({
			urls: [
				"https://default.example.com/",
				"https://host.example.com/login",
				"https://never.example.com/",
				"https://starts.example.com/app",
				"*.pattern.example.com",
				"^https://regex\\.example\\.com/",
				"https://path.example.com/a/b",
			],
			urlMatches: {
				"https://default.example.com/": "baseDomain",
				"https://host.example.com/login": "host",
				"https://never.example.com/": "never",
				"https://starts.example.com/app": "startsWith",
				"^https://regex\\.example\\.com/": "regex",
				"https://path.example.com/a/b": "exact",
			},
			subdomainMatch: "exact",
		});
		expect(res.imported[0]?.customFields).toBeUndefined();
		expect(res.warnings).toEqual([
			"1 website(s) had a Proton autofill rule Bramble doesn't have, so their logins now match the exact site only.",
		]);
	});

	it("keeps a never-only website in urls with urlMatches never and subdomainMatch exact", async () => {
		const res = await parseProtonPass(
			loginWithUrls({
				autofillUrls: [{ url: "https://youtube.com/", mode: 2 }],
				urls: [],
			}),
			testParserContext,
		);
		expect(res.imported[0]).toMatchObject({
			urls: ["https://youtube.com/"],
			urlMatches: { "https://youtube.com/": "never" },
			subdomainMatch: "exact",
		});
		expect(res.imported[0]?.customFields).toBeUndefined();
		expect(res.warnings).toEqual([]);
	});

	it("maps mixed default and host rules without warnings", async () => {
		const res = await parseProtonPass(
			loginWithUrls({
				autofillUrls: [
					{ url: "https://site.example.com/", mode: 0 },
					{ url: "https://app.site.example.com/", mode: 1 },
				],
				urls: ["https://site.example.com/"],
			}),
			testParserContext,
		);
		expect(res.imported[0]).toMatchObject({
			urls: ["https://site.example.com/", "https://app.site.example.com/"],
			urlMatches: {
				"https://site.example.com/": "baseDomain",
				"https://app.site.example.com/": "host",
			},
			subdomainMatch: "exact",
		});
		expect(res.warnings).toEqual([]);
	});

	it("preserves baseDomain on default URLs with never and warns on refused regexes", async () => {
		const res = await parseProtonPass(
			ppx({
				vaults: {
					v1: {
						items: [
							{
								state: 1,
								data: {
									type: "login",
									metadata: { name: "Default and Never" },
									content: {
										autofillUrls: [
											{ url: "https://site.example/", mode: 0 },
											{ url: "https://admin.site.example/", mode: 2 },
										],
										urls: ["https://site.example/"],
									},
								},
							},
							{
								state: 1,
								data: {
									type: "login",
									metadata: { name: "Bad Regex" },
									content: {
										autofillUrls: [{ url: "\\w*1\\w{0,100}1\\w{0,100}!", mode: 5 }],
										urls: [],
									},
								},
							},
						],
					},
				},
			}),
			testParserContext,
		);
		expect(res.imported[0]).toMatchObject({
			urlMatches: {
				"https://site.example/": "baseDomain",
				"https://admin.site.example/": "never",
			},
			subdomainMatch: "exact",
		});
		expect(res.imported[1]).toMatchObject({
			urlMatches: { "\\w*1\\w{0,100}1\\w{0,100}!": "regex" },
			subdomainMatch: "exact",
		});
		expect(res.warnings).toEqual([
			"1 website(s) had a regular expression Bramble can't evaluate safely, so they won't autofill until edited.",
		]);
	});

	it("leaves matching alone on the default rule, and keeps a website only urls lists", async () => {
		const res = await parseProtonPass(
			loginWithUrls({
				autofillUrls: [{ url: "https://a.example.com/", mode: 0 }],
				urls: ["https://a.example.com/", "https://b.example.com/"],
			}),
			testParserContext,
		);
		const login = res.imported[0];
		expect(login).toMatchObject({ urls: ["https://a.example.com/", "https://b.example.com/"] });
		expect(login?.type === "login" && login.urlMatches).toBeUndefined();
		expect(login?.type === "login" && login.subdomainMatch).toBeUndefined();
		expect(res.warnings).toEqual([]);
	});
});

// docs/identities.md, "Importing and exporting". Keys as Proton Pass's export writes them.
describe("parseProtonPass identities", () => {
	const identityItem = {
		state: 1,
		data: {
			type: "identity",
			metadata: { name: "Personal", note: "home" },
			content: {
				fullName: "Ada Lovelace",
				firstName: "",
				lastName: "",
				email: "ada@example.com",
				phoneNumber: "+44 20 7946 0000",
				secondPhoneNumber: "+44 7700 900123",
				birthdate: "1815-12-10",
				organization: "Analytical Engines",
				streetAddress: "12 St James's Square",
				city: "London",
				stateOrProvince: "",
				county: "Greater London",
				zipOrPostalCode: "SW1Y 4JH",
				countryOrRegion: "United Kingdom",
				passportNumber: "P123",
				jobTitle: "Countess",
				extraPersonalDetails: [{ fieldName: "Nickname", type: "text", data: { content: "Ada" } }],
				extraSections: [
					{
						sectionName: "Membership",
						sectionFields: [{ fieldName: "Number", type: "hidden", data: { content: "M-1" } }],
					},
				],
			},
		},
	};

	it("makes an identity, with extras and identity documents as custom fields", async () => {
		const res = await parseProtonPass(ppx({ vaults: { v1: { items: [identityItem] } } }), {
			...testParserContext,
			identities: true,
		});
		expect(res.imported[0]).toEqual({
			type: "identity",
			name: "Personal",
			notes: "home",
			person: { first: "Ada", last: "Lovelace" },
			email: "ada@example.com",
			phone: "+44 20 7946 0000",
			company: "Analytical Engines",
			address: {
				street: "12 St James's Square",
				city: "London",
				region: "Greater London",
				postalCode: "SW1Y 4JH",
				country: "GB",
			},
			birthday: "1815-12-10",
			customFields: [
				{ key: "Second phone number", value: "+44 7700 900123" },
				{ key: "Passport number", value: "P123", hidden: true },
				{ key: "Job title", value: "Countess" },
				{ key: "Nickname", value: "Ada" },
				{ key: "Number", value: "M-1", hidden: true },
			],
		});
	});

	it("names every other detail as Proton does, and keeps a full name its parts don't say", async () => {
		const item = {
			state: 1,
			data: {
				type: "identity",
				metadata: { name: "Work", note: "" },
				content: {
					fullName: "Ada King, Countess of Lovelace",
					firstName: "Ada",
					lastName: "Lovelace",
					gender: "Female",
					xHandle: "@ada",
					workEmail: "ada@engines.example",
					email: "ada@example.com",
					socialSecurityNumber: "123-45-6789",
					floor: "",
					countryOrRegion: "Royaume-Uni",
				},
			},
		};
		const res = await parseProtonPass(ppx({ vaults: { v1: { items: [item] } } }), {
			...testParserContext,
			identities: true,
		});
		const entry = res.imported[0] as { customFields?: unknown; address?: unknown };
		expect(entry.address).toEqual({ country: "GB" });
		expect(entry.customFields).toEqual([
			{ key: "Full name", value: "Ada King, Countess of Lovelace" },
			{ key: "Gender", value: "Female" },
			{ key: "X handle", value: "@ada" },
			{ key: "Work email", value: "ada@engines.example" },
			{ key: "Social security number", value: "123-45-6789", hidden: true },
		]);
	});

	it("still makes a note while identities are off, keeping the extra details", async () => {
		const res = await parseProtonPass(
			ppx({ vaults: { v1: { items: [identityItem] } } }),
			testParserContext,
		);
		expect(res.imported[0]?.type).toBe("note");
		expect(res.imported[0]?.customFields).toEqual(
			expect.arrayContaining([
				{ key: "Nickname", value: "Ada" },
				{ key: "Number", value: "M-1", hidden: true },
			]),
		);
	});
});

describe("parseProtonPass vaults", () => {
	const note = (name: string) => ({
		state: 1,
		data: { type: "note", metadata: { name, note: "x" } },
	});

	it("says which vault each item was in, and the tag that named it", async () => {
		const res = await parseProtonPass(
			ppx({
				vaults: {
					a: { name: "Personal", items: [note("Diary")] },
					b: { name: "Work Stuff", items: [note("VPN"), note("Payroll")] },
				},
			}),
			testParserContext,
		);
		expect(res.vaults?.map((v) => [v.name, v.tag, v.items.map((e) => e.name)])).toEqual([
			["Personal", "Personal", ["Diary"]],
			["Work Stuff", "Work-Stuff", ["VPN", "Payroll"]],
		]);
	});

	// Proton writes every vault the user owns, an empty one and one whose items are all in the
	// trash included.
	it("leaves out a vault with nothing in it, and one holding only trash", async () => {
		const res = await parseProtonPass(
			ppx({
				vaults: {
					a: { name: "Personal", items: [note("Diary")] },
					b: { name: "Travel", items: [] },
					c: { name: "Old", items: [{ ...note("Closed bank"), state: 2 }] },
					d: { name: "Work", items: [note("VPN")] },
				},
			}),
			testParserContext,
		);
		expect(res.vaults?.map((v) => v.name)).toEqual(["Personal", "Work"]);
		expect(res.imported.map((e) => e.name)).toEqual(["Diary", "VPN"]);
	});

	it("keeps two vaults of the same name apart, and a name in any script", async () => {
		const res = await parseProtonPass(
			ppx({
				vaults: {
					a: { name: "Personal", items: [note("Diary")] },
					b: { name: "家族", items: [note("School")] },
					c: { name: "Personal", items: [note("Forum"), note("Library")] },
				},
			}),
			testParserContext,
		);
		expect(res.vaults?.map((v) => [v.name, v.tag, v.items.map((e) => e.name)])).toEqual([
			["Personal", "Personal", ["Diary"]],
			["家族", "家族", ["School"]],
			["Personal", "Personal", ["Forum", "Library"]],
		]);
	});

	// "hello" hashes to 5e918d2, "world" to 6c11b92.
	it("undoes each file's name with its own vault's share id", async () => {
		const res = await parseProtonPass(
			ppxWith(
				{
					vaults: {
						hello: {
							name: "Personal",
							items: [{ ...note("Test"), shareId: "hello", files: ["sample.5e918d2ab.pdf"] }],
						},
						world: {
							name: "Work",
							items: [
								{ ...note("Forum"), shareId: "world", files: ["sample.6c11b92cd.pdf"] },
								// A name carrying another vault's hash stays as it is.
								{ ...note("Odd"), shareId: "world", files: ["scan.5e918d2ef.png"] },
							],
						},
					},
				},
				{
					"sample.5e918d2ab.pdf": "personal pdf",
					"sample.6c11b92cd.pdf": "work pdf",
					"scan.5e918d2ef.png": "png",
				},
			),
			testParserContext,
		);
		const [personal, work] = res.vaults ?? [];
		expect(res.attachments?.map((a) => [a.entry, a.name])).toEqual([
			[personal?.items[0], "sample.pdf"],
			[work?.items[0], "sample.pdf"],
			[work?.items[1], "scan.5e918d2ef.png"],
		]);
		expect(await text(res.attachments?.[1])).toBe("work pdf");
	});

	it("says nothing of vaults when everything was in one", async () => {
		const res = await parseProtonPass(ppx(oneVault(note("A"), note("B"))), testParserContext);
		expect(res.vaults).toBeUndefined();
	});
});
