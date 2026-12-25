import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseOnePassword } from "./onepassword";
import type { ImportAttachment } from "./types";

const pux = (data: unknown, files: Record<string, string> = {}): Uint8Array =>
	zipSync({
		"export.data": strToU8(JSON.stringify(data)),
		...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])),
	});

const items = (...is: unknown[]) => ({ accounts: [{ vaults: [{ items: is }] }] });

describe("parseOnePassword", () => {
	it("maps login (loginFields + section TOTP), card (YYYYMM expiry), 005 password, and notes", () => {
		const res = parseOnePassword(
			pux(
				items(
					{
						categoryUuid: "001",
						overview: { title: "GitHub", url: "https://github.com" },
						details: {
							loginFields: [
								{ designation: "username", value: "octo" },
								{ designation: "password", value: "pw" },
							],
							sections: [
								{
									fields: [
										{ id: "otp", title: "one-time password", value: { totp: "otpauth://t" } },
										{ id: "x", title: "Extra", value: { string: "v" } },
										{ id: "s", title: "Secret", value: { concealed: "sec" } },
									],
								},
							],
							notesPlain: "hi",
						},
					},
					{
						categoryUuid: "002",
						overview: { title: "Visa" },
						details: {
							sections: [
								{
									fields: [
										{ id: "cardholder", title: "cardholder name", value: { string: "A B" } },
										{
											id: "ccnum",
											title: "number",
											value: { creditCardNumber: "4111111111111111" },
										},
										{ id: "cvv", title: "verification number", value: { concealed: "123" } },
										{ id: "expiry", title: "expiry date", value: { monthYear: 202703 } },
									],
								},
							],
						},
					},
					{ categoryUuid: "005", overview: { title: "WiFi" }, details: { password: "secretpw" } },
					{ categoryUuid: "003", overview: { title: "Note" }, details: { notesPlain: "text" } },
				),
			),
		);

		expect(res.byType).toEqual({ login: 2, card: 1, note: 1 });

		expect(res.imported[0]).toMatchObject({
			type: "login",
			urls: ["https://github.com"],
			username: "octo",
			password: "pw",
			totp: "otpauth://t",
			notes: "hi",
		});
		// the TOTP section field is consumed into `totp`, not duplicated as custom.
		expect(res.imported[0]?.customFields).toEqual([
			{ key: "Extra", value: "v" },
			{ key: "Secret", value: "sec", hidden: true },
		]);

		expect(res.imported[1]).toMatchObject({
			type: "card",
			cardholderName: "A B",
			number: "4111111111111111",
			cvv: "123",
			expMonth: "3",
			expYear: "2027",
			brand: "Visa",
		});

		// 005 (password-only) → login with empty username.
		expect(res.imported[2]).toMatchObject({ type: "login", username: "", password: "secretpw" });
		expect(res.imported[3]).toMatchObject({ type: "note", name: "Note" });
	});

	it("rejects a zip without export.data", () => {
		const bad = zipSync({ "other.txt": strToU8("nope") });
		expect(() => parseOnePassword(bad)).toThrow();
	});
});

describe("parseOnePassword tags", () => {
	// 1Password's tags are the feature this whole thing mirrors, so they map straight over.
	it("carries an item's tags across", () => {
		const res = parseOnePassword(
			pux(
				items({
					categoryUuid: "001",
					overview: { title: "GitHub", tags: ["work", "dev"] },
					details: { loginFields: [{ designation: "username", value: "octo" }] },
				}),
			),
		);
		expect(res.imported[0]?.tags).toEqual(["work", "dev"]);
	});

	// Tags are per-item, not per-category: a note must get them as readily as a login.
	it("applies them whatever the item category maps to", () => {
		const res = parseOnePassword(
			pux(
				items({
					categoryUuid: "003",
					overview: { title: "Note", tags: ["archive-me"] },
					details: { notesPlain: "n" },
				}),
			),
		);
		expect(res.imported[0]?.type).toBe("note");
		expect(res.imported[0]?.tags).toEqual(["archive-me"]);
	});

	it("leaves tags off an untagged item", () => {
		const res = parseOnePassword(
			pux(items({ categoryUuid: "003", overview: { title: "Note" }, details: {} })),
		);
		expect(res.imported[0]?.tags).toBeUndefined();
	});
});

describe("parseOnePassword archive", () => {
	it("keeps an archived item archived, dated by its last change", () => {
		const res = parseOnePassword(
			pux(
				items(
					{ categoryUuid: "003", state: "archived", updatedAt: 1_700_000_000, overview: {} },
					{ categoryUuid: "003", state: "active", updatedAt: 1_700_000_000, overview: {} },
				),
			),
		);
		expect(res.imported.map((e) => e.archivedAt)).toEqual([1_700_000_000_000, undefined]);
	});

	it("dates it by the import when the item carries no date", () => {
		const before = Date.now();
		const res = parseOnePassword(pux(items({ categoryUuid: "003", state: "archived" })));
		expect(res.imported[0]?.archivedAt).toBeGreaterThanOrEqual(before);
	});
});

describe("parseOnePassword files", () => {
	// files/ holds every file, named by the documentId export.data refers to it by.
	const fileField = (documentId: string, fileName: string) => ({
		id: documentId,
		title: fileName,
		value: { file: { fileName, documentId, decryptedSize: 1 } },
	});
	const text = async (a: ImportAttachment | undefined) =>
		a?.source.kind === "blob" ? await a.source.blob.text() : undefined;

	it("carries a field's file and a Document's file onto their items", async () => {
		const res = parseOnePassword(
			pux(
				items(
					{
						categoryUuid: "001",
						overview: { title: "Bank" },
						details: {
							loginFields: [{ designation: "username", value: "me" }],
							sections: [{ fields: [fileField("aaaa", "statement.pdf")] }],
						},
					},
					{
						categoryUuid: "006",
						// Tagged, so the file has to follow the tagged copy of the entry.
						overview: { title: "Passport", tags: ["id"] },
						details: {
							notesPlain: "renew 2030",
							documentAttributes: { fileName: "scan.png", documentId: "bbbb", decryptedSize: 3 },
						},
					},
				),
				{ "files/aaaa__statement.pdf": "pdf bytes", "files/bbbb__scan.png": "png" },
			),
		);
		const [bank, passport] = res.imported;
		expect(passport).toMatchObject({ type: "note", name: "Passport", notes: "renew 2030" });
		expect(res.attachments?.map((a) => [a.entry, a.name, a.mime, a.size])).toEqual([
			[bank, "statement.pdf", "application/pdf", 9],
			[passport, "scan.png", "image/png", 3],
		]);
		expect(await text(res.attachments?.[0])).toBe("pdf bytes");
		expect(await text(res.attachments?.[1])).toBe("png");
		// A file field is the file itself, not a blank custom field beside it.
		expect(bank?.customFields).toBeUndefined();
		expect(res.warnings).toEqual([]);
	});

	// 1Password's format page writes the separator as three underscores; real exports, as
	// KeePassXC and Proton Pass read them, use two. The documentId is what identifies the file.
	it("finds a file however many underscores follow its documentId", async () => {
		const res = parseOnePassword(
			pux(
				items({
					categoryUuid: "003",
					overview: { title: "Note" },
					details: { sections: [{ fields: [fileField("cccc", "a_b.txt")] }] },
				}),
				{ "files/cccc___a_b.txt": "three" },
			),
		);
		expect(res.attachments?.map((a) => a.name)).toEqual(["a_b.txt"]);
		expect(await text(res.attachments?.[0])).toBe("three");
	});

	it("says so when an item names a file the export does not hold", () => {
		const res = parseOnePassword(
			pux(
				items({
					categoryUuid: "003",
					overview: { title: "Note" },
					details: { sections: [{ fields: [fileField("dddd", "gone.pdf")] }] },
				}),
			),
		);
		expect(res.imported).toHaveLength(1);
		expect(res.attachments).toBeUndefined();
		expect(res.warnings).toEqual([
			"1 attachment(s) are named in this export but not stored in it.",
		]);
	});

	// files/ also carries custom item icons, which no field names. Those aren't the user's files.
	it("brings only the files an item names", () => {
		const res = parseOnePassword(
			pux(
				items({
					categoryUuid: "003",
					overview: { title: "Note" },
					details: { sections: [{ fields: [fileField("eeee", "kept.txt")] }] },
				}),
				{ "files/eeee__kept.txt": "kept", "files/ffff__icon.png": "icon" },
			),
		);
		expect(res.attachments?.map((a) => a.name)).toEqual(["kept.txt"]);
	});
});

// docs/identities.md, "Importing and exporting". An Identity item (category 004) as the .1pux
// export writes it: field ids in sections, the address as one structured value.
describe("parseOnePassword: identities", () => {
	const identity = {
		categoryUuid: "004",
		overview: { title: "Personal" },
		details: {
			notesPlain: "home",
			sections: [
				{
					fields: [
						{ id: "firstname", title: "first name", value: { string: "Ada" } },
						{ id: "initial", title: "initial", value: { string: "K" } },
						{ id: "lastname", title: "last name", value: { string: "Lovelace" } },
						{ id: "sex", title: "sex", value: { string: "female" } },
						{ id: "birthdate", title: "birth date", value: { date: 651369600 } },
						{ id: "company", title: "company", value: { string: "Analytical Engines" } },
					],
				},
				{
					fields: [
						{
							id: "address",
							title: "address",
							value: {
								address: {
									street: "12 St James's Square",
									city: "London",
									state: "Greater London",
									zip: "SW1Y 4JH",
									country: "gb",
								},
							},
						},
						{ id: "defphone", title: "default phone", value: { phone: "+44 20 7946 0000" } },
						{ id: "cellphone", title: "mobile", value: { phone: "+44 7700 900123" } },
					],
				},
				{
					fields: [
						{ id: "email", title: "email", value: { email: { email_address: "ada@example.com" } } },
						{ id: "username", title: "username", value: { string: "ada" } },
					],
				},
			],
		},
	};

	it("makes an identity, its other fields kept under their titles", () => {
		const res = parseOnePassword(pux(items(identity)), { identities: true });
		expect(res.imported[0]).toEqual({
			type: "identity",
			name: "Personal",
			notes: "home",
			person: { first: "Ada", middle: "K", last: "Lovelace" },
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
			birthday: "1990-08-23",
			customFields: [
				{ key: "sex", value: "female" },
				{ key: "mobile", value: "+44 7700 900123" },
				{ key: "username", value: "ada" },
			],
		});
	});

	// Field shapes as 1Password writes them (Bitwarden's importer test data, from real exports):
	// a dropdown is a `menu` value, and a person may keep their email in a field they added.
	it("keeps a dropdown's choice, and takes an added email or phone field for the identity's own", () => {
		const added = {
			categoryUuid: "004",
			overview: {
				title: "George",
				url: "https://cv.example",
				urls: [{ url: "https://cv.example" }],
			},
			details: {
				sections: [
					{
						name: "name",
						fields: [
							{ id: "firstname", title: "first name", value: { string: "George" } },
							{ id: "sex", title: "sex", value: { menu: "male" } },
						],
					},
					{
						name: "internet",
						fields: [
							{
								id: "E-mail",
								title: "E-mail",
								value: { email: { email_address: "g@example.com", provider: "mail" } },
							},
							{ id: "Mobile", title: "Mobile", value: { phone: "4585555555" } },
						],
					},
				],
			},
		};
		const res = parseOnePassword(pux(items(added)), { identities: true });
		expect(res.imported[0]).toMatchObject({
			type: "identity",
			person: { first: "George" },
			email: "g@example.com",
			phone: "4585555555",
			customFields: [
				{ key: "sex", value: "male" },
				{ key: "URL", value: "https://cv.example" },
			],
		});
	});

	it("keeps every address, and fields with no id or another field's id", () => {
		const home = {
			street: "1 Main St",
			city: "Toronto",
			state: "ON",
			zip: "M5V 1A1",
			country: "ca",
		};
		const blank = { street: "", city: "", state: "", zip: "", country: "" };
		const several = {
			categoryUuid: "004",
			overview: { title: "Ama" },
			details: {
				sections: [
					{
						fields: [
							{ id: "address", title: "address", value: { address: home } },
							{ id: "a2", title: "work", value: { address: { ...home, street: "2 King St" } } },
							{ id: "a3", title: "cottage", value: { address: blank } },
							{ id: "", title: "nickname", value: { string: "Ama O" } },
							{ id: "code", title: "locker", value: { string: "12" } },
							{ id: "code", title: "gate", value: { concealed: "34" } },
						],
					},
				],
			},
		};
		expect(parseOnePassword(pux(items(several)), { identities: true }).imported[0]).toMatchObject({
			type: "identity",
			address: { street: "1 Main St", city: "Toronto", country: "CA" },
			customFields: [
				{ key: "work", value: "2 King St, Toronto, ON, M5V 1A1, ca" },
				{ key: "nickname", value: "Ama O" },
				{ key: "locker", value: "12" },
				{ key: "gate", value: "34", hidden: true },
			],
		});
	});

	it("writes dates as dates on any item, not as seconds", () => {
		const licence = {
			categoryUuid: "103",
			overview: { title: "Driver's licence" },
			details: {
				sections: [
					{
						fields: [
							{ id: "expiry_date", title: "expiry date", value: { date: 1893499260 } },
							{ id: "since", title: "member since", value: { monthYear: 202512 } },
						],
					},
				],
			},
		};
		expect(parseOnePassword(pux(items(licence))).imported[0]?.customFields).toEqual([
			{ key: "expiry date", value: "2030-01-01" },
			{ key: "member since", value: "12/2025" },
		]);
	});

	it("keeps the address on the note while identities are off", () => {
		const res = parseOnePassword(pux(items(identity)));
		expect(res.imported[0]?.type).toBe("note");
		expect(res.imported[0]?.customFields).toContainEqual({
			key: "address",
			value: "12 St James's Square, London, Greater London, SW1Y 4JH, gb",
		});
	});
});

describe("parseOnePassword at scale", () => {
	it("keeps each of many URLs once, in order, in linear time", () => {
		const urls = Array.from({ length: 100_000 }, (_, i) => ({ url: `https://h${i}.example` }));
		const file = pux(
			items({
				categoryUuid: "001",
				overview: { title: "Many", url: "https://h1.example", urls },
				details: { loginFields: [{ designation: "password", value: "pw" }] },
			}),
		);
		const started = performance.now();
		const res = parseOnePassword(file);
		expect(performance.now() - started).toBeLessThan(3000);
		const login = res.imported[0] as { urls?: string[] };
		expect(login.urls).toHaveLength(100_000);
		expect(login.urls?.slice(0, 3)).toEqual([
			"https://h1.example",
			"https://h0.example",
			"https://h2.example",
		]);
	});
});

describe("parseOnePassword vaults", () => {
	const note = (title: string) => ({
		categoryUuid: "003",
		overview: { title },
		details: { notesPlain: "x" },
	});

	it("says which vault each item was in, when there are several", () => {
		const res = parseOnePassword(
			pux({
				accounts: [
					{
						attrs: { accountName: "Family", name: "Ama Owusu" },
						vaults: [
							{ attrs: { name: "Personal" }, items: [note("Diary"), note("Recipes")] },
							{ attrs: { name: "Shared" }, items: [note("Wi-Fi")] },
							{ attrs: { name: "Empty" }, items: [] },
						],
					},
				],
			}),
		);
		expect(res.vaults?.map((v) => [v.name, v.items.map((e) => e.name)])).toEqual([
			["Personal", ["Diary", "Recipes"]],
			["Shared", ["Wi-Fi"]],
		]);
		// The items the vaults hold are the ones imported, not copies.
		for (const v of res.vaults ?? []) for (const e of v.items) expect(res.imported).toContain(e);
	});

	it("names two accounts' vaults of the same name by their accounts", () => {
		const res = parseOnePassword(
			pux({
				accounts: [
					{
						attrs: { accountName: "Family" },
						vaults: [{ attrs: { name: "Personal" }, items: [note("A")] }],
					},
					{
						attrs: { accountName: "Acme" },
						vaults: [{ attrs: { name: "Personal" }, items: [note("B")] }],
					},
				],
			}),
		);
		expect(res.vaults?.map((v) => v.name)).toEqual(["Personal (Family)", "Personal (Acme)"]);
	});

	it("keeps the name two of one account's vaults share, in any script", () => {
		const res = parseOnePassword(
			pux({
				accounts: [
					{
						attrs: { accountName: "Owusu Family" },
						vaults: [
							{ attrs: { name: "家族" }, items: [note("School")] },
							{ attrs: { name: "家族" }, items: [note("Forum"), note("Library")] },
						],
					},
				],
			}),
		);
		expect(res.vaults?.map((v) => [v.name, v.items.map((e) => e.name)])).toEqual([
			["家族", ["School"]],
			["家族", ["Forum", "Library"]],
		]);
	});

	it("calls a vault with no name 1Password", () => {
		const res = parseOnePassword(
			pux({
				accounts: [
					{ vaults: [{ items: [note("A")] }, { attrs: { name: " " }, items: [note("B")] }] },
				],
			}),
		);
		expect(res.vaults?.map((v) => v.name)).toEqual(["1Password", "1Password"]);
	});

	it("keeps a vault holding only archived items, archived as they were", () => {
		const res = parseOnePassword(
			pux({
				accounts: [
					{
						vaults: [
							{ attrs: { name: "Personal" }, items: [note("Diary")] },
							{
								attrs: { name: "Old" },
								items: [{ ...note("Closed bank"), state: "archived", updatedAt: 1_700_000_000 }],
							},
						],
					},
				],
			}),
		);
		expect(res.vaults?.map((v) => [v.name, v.items.map((e) => [e.name, e.archivedAt])])).toEqual([
			["Personal", [["Diary", undefined]]],
			["Old", [["Closed bank", 1_700_000_000_000]]],
		]);
	});

	it("says nothing of vaults when everything was in one", () => {
		const res = parseOnePassword(pux(items(note("A"), note("B"))));
		expect(res.vaults).toBeUndefined();
	});
});
