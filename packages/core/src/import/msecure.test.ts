import { describe, expect, it } from "vitest";
import type { CardEntryData, LoginEntryData, NoteEntryData } from "../hooks/useVault";
import { parseGooglePasswords } from "./csv";
import { parseMsecure } from "./msecure";

// The Mac app's first line, padded with commas to the widest row. The Windows app leaves it out.
const BANNER = "mSecure6 CSV export file,,,,,,,";

const csv = (...lines: string[]) => [BANNER, ...lines].join("\n");
const parse = (...lines: string[]) => parseMsecure(csv(...lines));
const first = <T>(...lines: string[]): T => parse(...lines).imported[0] as T;
const fields = (e: { customFields?: { key: string; value: string; hidden?: boolean }[] }) =>
	e.customFields ?? [];

describe("records", () => {
	it("maps a login, dropping the record id from the title", () => {
		const entry = first<LoginEntryData>(
			"Example Shop |1000000001,Login,Personal,a note,Website|2|https://shop.example.com,Username|7|alice@example.com,Password|8|123456,,",
		);
		expect(entry).toEqual({
			type: "login",
			name: "Example Shop",
			notes: "a note",
			urls: ["https://shop.example.com"],
			username: "alice@example.com",
			password: "123456",
			tags: ["Personal"],
		});
	});

	it("reads a file without the banner, as the Windows app writes it", () => {
		const result = parseMsecure(
			"Example Shop|101,Login,,,Website|2|https://shop.example.com,Username|7|alice,Password|8|123456",
		);
		expect(result.imported).toHaveLength(1);
		expect(result.imported[0]).toMatchObject({ type: "login", name: "Example Shop" });
	});

	it("accepts a BOM and CRLF", () => {
		const result = parseMsecure(
			`﻿${BANNER}\r\nA|1,Login,,,Username|7|a,Password|8|1\r\nB|2,Login,,,Username|7|b,Password|8|2\r\n`,
		);
		expect(result.imported.map((e) => e.name)).toEqual(["A", "B"]);
	});

	it("keeps a pipe in a title that isn't the record id", () => {
		const entry = first<NoteEntryData>("Home | Garage|105,Secure Note,,code 1234");
		expect(entry.name).toBe("Home | Garage");
	});

	it("reads a quoted title and a quoted field holding commas and quotes", () => {
		const entry = first<LoginEntryData>(
			'"Shop, Inc.|102",Login,,,Username|7|alice,Password|8|123456,"Question|0|Say ""hi"", then wave"',
		);
		expect(entry.name).toBe("Shop, Inc.");
		expect(fields(entry)).toEqual([{ key: "Question", value: 'Say "hi", then wave' }]);
	});

	it("splits a field on its first two pipes only, so a value may hold pipes", () => {
		const entry = first<LoginEntryData>(
			"App|103,Login,,,Username|7|user || lol,Password|8|AB1|6|cd2",
		);
		expect(entry.username).toBe("user || lol");
		expect(entry.password).toBe("AB1|6|cd2");
	});

	it("turns each comma-separated tag into a tag", () => {
		const entry = first<NoteEntryData>('Memo|104,Secure Note,"Finance,Primary, Old Stuff",text');
		expect(entry.tags).toEqual(["Finance", "Primary", "Old-Stuff"]);
	});

	it("drops empty fields, which mSecure writes for every unused template field", () => {
		const entry = first<LoginEntryData>(
			"Shop|106,Login,,,Website|2|,Username|7|alice,Password|8|123456,Phone|4|,Recovery email|5|backup@example.com",
		);
		expect(entry.urls).toEqual([]);
		expect(fields(entry)).toEqual([{ key: "Recovery email", value: "backup@example.com" }]);
	});

	it("names a field without a label", () => {
		const entry = first<NoteEntryData>("Memo|107,Secure Note,,,|0|kept");
		expect(fields(entry)).toEqual([{ key: "Field", value: "kept" }]);
	});

	it("keeps a cell that isn't Label|type|value, verbatim", () => {
		const entry = first<NoteEntryData>("Memo|108,Secure Note,,,not a field");
		expect(fields(entry)).toEqual([{ key: "Field", value: "not a field" }]);
	});

	it("keeps a field of a type it doesn't know as text", () => {
		const entry = first<NoteEntryData>("Locker|109,My Template,,,Mystery|99|future type");
		expect(fields(entry)).toEqual([{ key: "Mystery", value: "future type" }]);
	});

	it("skips and counts a record with nothing in it", () => {
		const result = parse("|110,Secure Note,,,Text|0|", "Memo|111,Secure Note,,text");
		expect(result.imported).toHaveLength(1);
		expect(result.skipped).toBe(1);
	});
});

describe("line breaks", () => {
	it("decodes the backslash-n mSecure writes for a line break", () => {
		const entry = first<NoteEntryData>(
			"Memo|201,Secure Note,,line one\\nline two\\n\\nline four,Detail|0|a\\nb",
		);
		expect(entry.notes).toBe("line one\nline two\n\nline four");
		expect(fields(entry)).toEqual([{ key: "Detail", value: "a\nb" }]);
	});

	it("joins a value that runs on over lines starting with backslash-n", () => {
		const result = parse(
			"Mail|202,Login,,Recovery codes:",
			"\\n1111-2222",
			"\\n",
			"\\n3333-4444,Username|7|alice,Password|8|123456",
			"Next|203,Secure Note,,after",
		);
		expect(result.imported).toHaveLength(2);
		expect(result.imported[0]).toMatchObject({
			notes: "Recovery codes:\n1111-2222\n\n3333-4444",
			username: "alice",
		});
	});

	it("joins a value broken over lines with no escape at all, blank lines included", () => {
		const result = parseMsecure(
			`${BANNER}\nRaw|204,Login,,first line\rsecond line\n\nthird line,Username|7|erin,Password|8|123456\nNext|205,Secure Note,,after\n`,
		);
		expect(result.imported).toHaveLength(2);
		expect(result.imported[0]).toMatchObject({
			notes: "first line\nsecond line\n\nthird line",
			username: "erin",
		});
	});

	it("keeps a line break inside a quoted value", () => {
		const entry = first<NoteEntryData>('Memo|206,Secure Note,,"one, two\nthree"');
		expect(entry.notes).toBe("one, two\nthree");
	});
});

describe("logins", () => {
	it("reads fields by their type, so a German export maps the same", () => {
		const entry = first<LoginEntryData>(
			"Amazon privat|301,Anmelden,Privat,,Website|2|www.amazon.de,Benutzername|7|john@example.com,Kennwort|8|123456",
		);
		expect(entry).toMatchObject({
			type: "login",
			urls: ["www.amazon.de"],
			username: "john@example.com",
			password: "123456",
		});
		expect(fields(entry)).toEqual([]);
	});

	it("takes a one-time password field as the TOTP", () => {
		const entry = first<LoginEntryData>(
			"GitHub|302,Login,,,Website|2|https://github.com,Username|7|octo,Password|8|123456,Authenticator|13|JBSWY3DPEHPK3PXP",
		);
		expect(entry.totp).toBe("JBSWY3DPEHPK3PXP");
	});

	it("keeps every URL, and a second username or password as fields", () => {
		const entry = first<LoginEntryData>(
			"Multi|303,Login,,,URL|2|https://one.example,URL|2|https://two.example,Username|7|first,Username|7|second,Password|8|pw1,Password|8|pw2",
		);
		expect(entry.urls).toEqual(["https://one.example", "https://two.example"]);
		expect(entry.username).toBe("first");
		expect(entry.password).toBe("pw1");
		expect(fields(entry)).toEqual([
			{ key: "Username", value: "second" },
			{ key: "Password", value: "pw2", hidden: true },
		]);
	});

	it("makes a login of another template that has a username, like Email Account", () => {
		const entry = first<LoginEntryData>(
			"Work Mail|304,Email Account,,,Username|7|john@work.example,Password|8|123456,SMTP Host|1|smtp.work.example",
		);
		expect(entry).toMatchObject({
			type: "login",
			urls: [],
			username: "john@work.example",
			password: "123456",
		});
		expect(fields(entry)).toEqual([{ key: "SMTP Host", value: "smtp.work.example" }]);
	});

	it("keeps a Login without a username a login", () => {
		const entry = first<LoginEntryData>(
			"Router|305,Login,,,Website|2|http://192.168.0.1,Password|8|admin",
		);
		expect(entry).toMatchObject({ type: "login", password: "admin", username: "" });
	});

	it("names a login without a title after its website", () => {
		const entry = first<LoginEntryData>(
			"|306,Login,,,Website|2|https://shop.example.com/login,Username|7|alice",
		);
		expect(entry.name).toBe("shop.example.com");
	});
});

describe("cards", () => {
	it("maps a credit card", () => {
		const entry = first<CardEntryData>(
			"Visa|401,Credit Card,,call 555-0100,Card Number|12|4111 1111 1111 1111,Expiration Date|11|05/2026,Security Code|9|123,Name on Card|0|Alice Example,PIN|9|1234,Issuing Bank|0|Example Bank,Phone Number|4|,Billing Address|0|",
		);
		expect(entry).toEqual({
			type: "card",
			name: "Visa",
			notes: "call 555-0100",
			number: "4111 1111 1111 1111",
			brand: "Visa",
			expMonth: "5",
			expYear: "2026",
			cvv: "123",
			cardholderName: "Alice Example",
			customFields: [
				{ key: "PIN", value: "1234", hidden: true },
				{ key: "Issuing Bank", value: "Example Bank" },
			],
		});
	});

	it("maps a German card by its labels", () => {
		const entry = first<CardEntryData>(
			"Mastercard|402,Kreditkarte,Privat,,Ablaufdatum|11|06.2028,Karteninhaber|0|John Doe,Kartennummer|12|5555 4444 3333 2222,SicherheitsCode|9|456,PIN|9|1234",
		);
		expect(entry).toMatchObject({
			type: "card",
			number: "5555 4444 3333 2222",
			brand: "Mastercard",
			expMonth: "6",
			expYear: "2028",
			cvv: "456",
			cardholderName: "John Doe",
		});
		expect(fields(entry)).toEqual([{ key: "PIN", value: "1234", hidden: true }]);
	});

	it.each([
		["12/28", "12", "28"],
		["01-2037", "1", "2037"],
		["04/0029", "4", "29"],
	])("reads the expiry %s", (expiry, expMonth, expYear) => {
		const entry = first<CardEntryData>(
			`Card|403,Credit Card,,,Card Number|12|4111111111111111,Expiration Date|11|${expiry}`,
		);
		expect(entry).toMatchObject({ expMonth, expYear });
	});

	it("keeps an expiry it can't read as a field", () => {
		const entry = first<CardEntryData>(
			"Card|404,Credit Card,,,Card Number|12|378282246310005,Expiration Date|11|sometime soon",
		);
		expect(entry).toMatchObject({ expMonth: "", expYear: "", brand: "Amex" });
		expect(fields(entry)).toEqual([{ key: "Expiration Date", value: "sometime soon" }]);
	});

	it("takes the first name field as the cardholder", () => {
		const entry = first<CardEntryData>(
			"Card|405,Credit Card,,,Card Number|12|4111111111111111,Name|0|First Last,Name on Card|9|",
		);
		expect(entry.cardholderName).toBe("First Last");
	});
});

describe("other templates", () => {
	it("makes a note with its fields, secrets hidden", () => {
		const entry = first<NoteEntryData>(
			"netbank|501,Bank Account,,,Account Number|6|123456700,IBAN|0|DE45123456700123456789,Login ID|8|1234567890,Phone PIN|9|123456",
		);
		expect(entry).toEqual({
			type: "note",
			name: "netbank",
			customFields: [
				{ key: "Account Number", value: "123456700" },
				{ key: "IBAN", value: "DE45123456700123456789" },
				{ key: "Login ID", value: "1234567890", hidden: true },
				{ key: "Phone PIN", value: "123456", hidden: true },
			],
		});
	});

	it("keeps a template with a website and a secret but no username a note", () => {
		// A software licence key on the vendor's site is no login to offer there.
		const entry = first<NoteEntryData>(
			"Windows 7|502,Software License,,,License Key|8|AB-123,Website|2|www.example.com",
		);
		expect(entry.type).toBe("note");
		expect(fields(entry)).toEqual([
			{ key: "License Key", value: "AB-123", hidden: true },
			{ key: "Website", value: "www.example.com" },
		]);
	});

	it("reads a secure note row that ends at the note", () => {
		const entry = first<NoteEntryData>('Memo|503,Secure Note,Test,"This is a ""secure"" note."');
		expect(entry).toEqual({
			type: "note",
			name: "Memo",
			notes: 'This is a "secure" note.',
			tags: ["Test"],
		});
	});
});

describe("the wrong file", () => {
	it("names the format of another manager's CSV", () => {
		expect(() =>
			parseMsecure(
				"url,username,password,totp,extra,name,grouping,fav\nhttps://a.example,a,1,,,A,,0",
			),
		).toThrow(/looks like an export from LastPass/);
	});

	it("says so when it isn't an mSecure export", () => {
		expect(() => parseMsecure("just,some,text\nwith,no,ids")).toThrow(
			/doesn't look like an export from mSecure/,
		);
	});

	it("is named when given to another manager's card", () => {
		expect(() =>
			parseGooglePasswords(csv("Shop|1,Login,,,Username|7|alice,Password|8|123456")),
		).toThrow(/looks like an export from mSecure/);
	});

	it("is named without its banner too", () => {
		expect(() => parseGooglePasswords("Shop|1,Login,,,Username|7|alice,Password|8|123456")).toThrow(
			/looks like an export from mSecure/,
		);
	});
});

// docs/identities.md, "Importing and exporting". The Identity template as mSecure 7 writes it: its
// name and labels in the app's language (French in Proton Pass's test export, which this shape
// follows), its field types the same in every language. The values are made up.
describe("identities", () => {
	const ENGLISH =
		"Personal|201,Identity,,home,First Name|0|Ada,Last Name|0|Lovelace,Nickname|0|Countess," +
		"Date of Birth|10|08/15/1990,Company|0|Analytical Engines,Title|0|Mathematician," +
		"Address|0|12 St James's Square,Address 2|0|Flat 2,City|0|London,State|0|," +
		"Country|0|United Kingdom,Zip|3|SW1Y 4JH,Home Phone|4|+44 20 7946 0000," +
		"Office Phone|4|+44 20 7946 0001,Mobile Phone|4|,Email|5|ada@example.com,Email 2|5|," +
		"Skype|1|ada.l,Website|2|https://ada.example";
	const FRENCH =
		"Perso|202,Identité,,,Prénom|0|Ada,Nom|0|Lovelace,Surnom|0|,Date de naissance|10|08/15/1990," +
		"Entreprise|0|,Titre|0|,Adresse|0|1 rue de Rivoli,Adresse 2|0|,Ville|0|Paris,État|0|," +
		"Pays|0|France,Code postal|3|75001,Téléphone domicile|4|,Téléphone bureau|4|," +
		"Téléphone mobile|4|+33 6 12 34 56 78,E-mail|5|ada@example.fr,E-mail 2|5|,Skype|1|,Site web|2|";

	it("make the Identity template an identity, read by its field types", () => {
		const res = parseMsecure(csv(ENGLISH), { identities: true });
		expect(res.imported[0]).toEqual({
			type: "identity",
			name: "Personal",
			notes: "home",
			person: { first: "Ada", last: "Lovelace" },
			email: "ada@example.com",
			phone: "+44 20 7946 0000",
			company: "Analytical Engines",
			address: {
				street: "12 St James's Square\nFlat 2",
				city: "London",
				postalCode: "SW1Y 4JH",
				country: "GB",
			},
			birthday: "1990-08-15",
			customFields: [
				{ key: "Nickname", value: "Countess" },
				{ key: "Title", value: "Mathematician" },
				{ key: "Office Phone", value: "+44 20 7946 0001" },
				{ key: "Skype", value: "ada.l" },
				{ key: "Website", value: "https://ada.example" },
			],
		});
	});

	it("read the template the same way in another language", () => {
		const res = parseMsecure(csv(FRENCH), { identities: true });
		expect(res.imported[0]).toEqual({
			type: "identity",
			name: "Perso",
			person: { first: "Ada", last: "Lovelace" },
			email: "ada@example.fr",
			phone: "+33 6 12 34 56 78",
			address: { street: "1 rue de Rivoli", city: "Paris", postalCode: "75001", country: "FR" },
			birthday: "1990-08-15",
		});
	});

	it("stay notes while identities are off", () => {
		expect(parseMsecure(csv(ENGLISH)).imported[0]?.type).toBe("note");
	});
});
