import { describe, expect, it } from "vitest";
import type {
	CardEntryData,
	IdentityEntryData,
	LoginEntryData,
	NoteEntryData,
} from "../hooks/useVault";
import { parseGooglePasswords } from "./csv";
import { parseLastPass } from "./lastpass";
import { parseNordPass } from "./nordpass";

// Today's header. Exports have also been seen without `pin`, and older ones without
// `additional_urls`, `pin` and `custom_fields`.
const HEADER =
	"name,url,additional_urls,username,password,note,cardholdername,cardnumber,cvc,pin,expirydate,zipcode,folder,full_name,phone_number,email,address1,address2,city,country,state,type,custom_fields";
const LEGACY_HEADER =
	"name,url,username,password,note,cardholdername,cardnumber,cvc,expirydate,zipcode,folder,full_name,phone_number,email,address1,address2,city,country,state,type";

type Cells = Record<string, string>;
const quote = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const csv = (rows: Cells[], header = HEADER) =>
	[
		header,
		...rows.map((r) =>
			header
				.split(",")
				.map((c) => quote(r[c] ?? ""))
				.join(","),
		),
	].join("\n");
const parse = (...rows: Cells[]) => parseNordPass(csv(rows));
const first = <T>(row: Cells): T => parse(row).imported[0] as T;
const custom = (...fields: { label: string; type: string; value: unknown }[]) =>
	JSON.stringify(fields);

const LOGIN = {
	name: "Site",
	url: "https://site.example",
	username: "ama",
	password: "123456",
	type: "password",
};
const PERSON = {
	name: "Home",
	note: "a note",
	zipcode: "M5V 2T6",
	full_name: "Ama Owusu",
	phone_number: "+1 416 555 0100",
	email: "ama.owusu@example.com",
	address1: "1 Main Street",
	address2: "Unit 2",
	city: "Toronto",
	country: "Canada",
	state: "Ontario",
	type: "identity",
};

describe("logins", () => {
	it("maps a password row", () => {
		expect(first<LoginEntryData>({ ...LOGIN, note: "one, two\nthree" })).toMatchObject({
			type: "login",
			name: "Site",
			urls: ["https://site.example"],
			username: "ama",
			password: "123456",
			notes: "one, two\nthree",
		});
	});

	it("adds the additional URLs, each once", () => {
		const entry = first<LoginEntryData>({
			...LOGIN,
			additional_urls: '["https://two.example","https://site.example","https://three.example"]',
		});
		expect(entry.urls).toEqual([
			"https://site.example",
			"https://two.example",
			"https://three.example",
		]);
	});

	it("keeps additional URLs it cannot read as a field", () => {
		const entry = first<LoginEntryData>({ ...LOGIN, additional_urls: "https://two.example" });
		expect(entry.urls).toEqual(["https://site.example"]);
		expect(entry.customFields).toEqual([{ key: "Additional URLs", value: "https://two.example" }]);
	});

	it("never trims a password", () => {
		expect(first<LoginEntryData>({ ...LOGIN, password: " 12 " }).password).toBe(" 12 ");
	});

	it("falls back to the host for a login with no name", () => {
		expect(first<LoginEntryData>({ ...LOGIN, name: "" }).name).toBe("site.example");
	});

	it("reads a totp column where there is one", () => {
		const file = csv([{ ...LOGIN, totp: "JBSWY3DPEHPK3PXP" }], `${HEADER},totp`);
		const entry = parseNordPass(file).imported[0] as LoginEntryData;
		expect(entry.totp).toBe("JBSWY3DPEHPK3PXP");
		expect(entry.customFields).toBeUndefined();
	});

	it("keeps a column a login has no place for", () => {
		expect(first<LoginEntryData>({ ...LOGIN, email: "a@example.com" }).customFields).toEqual([
			{ key: "Email", value: "a@example.com" },
		]);
	});

	it("keeps a column it doesn't know under its own name", () => {
		const file = csv([{ ...LOGIN, Shared_Folder: "Family" }], `${HEADER},Shared_Folder`);
		expect(parseNordPass(file).imported[0]?.customFields).toEqual([
			{ key: "Shared_Folder", value: "Family" },
		]);
	});
});

describe("custom fields", () => {
	it("masks hidden ones and keeps the rest as text", () => {
		const custom_fields = custom(
			{ label: "Team", type: "text", value: "Core" },
			{ label: "PIN", type: "hidden", value: "0000" },
			{ label: "Since", type: "date", value: "14 December 1990" },
		);
		expect(first<LoginEntryData>({ ...LOGIN, custom_fields }).customFields).toEqual([
			{ key: "Team", value: "Core" },
			{ key: "PIN", value: "0000", hidden: true },
			{ key: "Since", value: "14 December 1990" },
		]);
	});

	it("names an unlabelled one and drops an empty one", () => {
		const custom_fields = custom(
			{ label: "", type: "text", value: "kept" },
			{ label: "Empty", type: "text", value: "" },
		);
		expect(first<LoginEntryData>({ ...LOGIN, custom_fields }).customFields).toEqual([
			{ key: "Field", value: "kept" },
		]);
	});

	it("keeps a cell it cannot read, masked", () => {
		for (const custom_fields of ["not json", '{"a":1}', "[1]"]) {
			expect(first<LoginEntryData>({ ...LOGIN, custom_fields }).customFields).toEqual([
				{ key: "Custom fields", value: custom_fields, hidden: true },
			]);
		}
	});

	it("reaches every kind of item", () => {
		const custom_fields = custom({ label: "A", type: "text", value: "b" });
		const rows = ["password", "note", "credit_card", "identity"].map((type) => ({
			name: "Item",
			type,
			custom_fields,
		}));
		const { imported } = parseNordPass(csv(rows), { identities: true });
		expect(imported.map((e) => e.type)).toEqual(["login", "note", "card", "identity"]);
		for (const e of imported) expect(e.customFields).toEqual([{ key: "A", value: "b" }]);
	});
});

describe("cards", () => {
	const CARD = {
		name: "Visa",
		cardholdername: "Ama Owusu",
		cardnumber: "4111111111111111",
		cvc: "123",
		type: "credit_card",
	};

	it("maps a card, with its PIN and postcode as fields", () => {
		expect(
			first<CardEntryData>({ ...CARD, pin: "4321", expirydate: "07/29", zipcode: "M5V 2T6" }),
		).toMatchObject({
			type: "card",
			name: "Visa",
			cardholderName: "Ama Owusu",
			number: "4111111111111111",
			brand: "Visa",
			expMonth: "7",
			expYear: "29",
			cvv: "123",
			customFields: [
				{ key: "PIN", value: "4321", hidden: true },
				{ key: "Postcode", value: "M5V 2T6" },
			],
		});
	});

	it("reads an expiry with spaces around the slash", () => {
		expect(first<CardEntryData>({ ...CARD, expirydate: "01 / 22" })).toMatchObject({
			expMonth: "1",
			expYear: "22",
		});
	});

	it("keeps an expiry it cannot read as a field", () => {
		const entry = first<CardEntryData>({ ...CARD, expirydate: "soon" });
		expect(entry).toMatchObject({ expMonth: "", expYear: "" });
		expect(entry.customFields).toEqual([{ key: "Expiry", value: "soon" }]);
	});
});

describe("personal info", () => {
	it("becomes an identity with identities on", () => {
		const entry = parseNordPass(csv([PERSON]), { identities: true })
			.imported[0] as IdentityEntryData;
		expect(entry).toMatchObject({
			type: "identity",
			name: "Home",
			notes: "a note",
			person: { first: "Ama", last: "Owusu" },
			email: "ama.owusu@example.com",
			phone: "+1 416 555 0100",
			address: {
				street: "1 Main Street\nUnit 2",
				city: "Toronto",
				region: "Ontario",
				postalCode: "M5V 2T6",
				country: "CA",
			},
		});
		expect(entry.customFields).toBeUndefined();
	});

	it("becomes a note with every detail otherwise", () => {
		const entry = first<NoteEntryData>(PERSON);
		expect(entry).toMatchObject({ type: "note", name: "Home", notes: "a note" });
		expect(entry.customFields).toEqual([
			{ key: "Postcode", value: "M5V 2T6" },
			{ key: "Full name", value: "Ama Owusu" },
			{ key: "Phone", value: "+1 416 555 0100" },
			{ key: "Email", value: "ama.owusu@example.com" },
			{ key: "Address 1", value: "1 Main Street" },
			{ key: "Address 2", value: "Unit 2" },
			{ key: "City", value: "Toronto" },
			{ key: "Country", value: "Canada" },
			{ key: "State", value: "Ontario" },
		]);
	});

	it("keeps what an identity has no place for, a secret masked", () => {
		const row = { ...PERSON, pin: "4321", Shared_Folder: "Family" };
		const file = csv([row], `${HEADER},Shared_Folder`);
		expect(parseNordPass(file, { identities: true }).imported[0]?.customFields).toEqual([
			{ key: "PIN", value: "4321", hidden: true },
			{ key: "Shared_Folder", value: "Family" },
		]);
	});

	it("falls back to the person's name", () => {
		const { imported } = parseNordPass(csv([{ ...PERSON, name: "" }]), { identities: true });
		expect(imported[0]?.name).toBe("Ama Owusu");
	});
});

describe("folders", () => {
	it("tags what was in one, and leaves the folders' own rows out", () => {
		const result = parse(
			{ name: "Work stuff", type: "folder" },
			{ ...LOGIN, folder: "Work stuff" },
			{ name: "Empty", type: "folder" },
			{ name: "Note", note: "body", type: "note" },
		);
		expect(result.imported.map((e) => e.tags)).toEqual([["Work-stuff"], undefined]);
		expect(result.skipped).toBe(0);
		expect(result.warnings).toEqual(["1 item(s) were in a NordPass folder, imported as tags."]);
	});

	it("keeps a slash in a folder's name", () => {
		// NordPass writes the folder's own name, never a path.
		expect(first<LoginEntryData>({ ...LOGIN, folder: "a/b" }).tags).toEqual(["a/b"]);
	});
});

describe("rows with no type, or one it doesn't know", () => {
	it("goes by the filled columns when the type is missing", () => {
		const header = LEGACY_HEADER.replace(",type", "");
		const rows: Cells[] = [
			{ name: "Work" },
			{ name: "Login", url: "https://site.example" },
			{ name: "Card", cardnumber: "4111111111111111" },
			{ name: "Person", full_name: "Ama Owusu" },
			{ name: "Note", note: "body" },
		];
		const result = parseNordPass(csv(rows, header), { identities: true });
		// The row with only a name is a folder's.
		expect(result.imported.map((e) => e.type)).toEqual(["login", "card", "identity", "note"]);
		expect(result.skipped).toBe(0);
	});

	it("keeps an unknown type as a note with every column it filled", () => {
		const entry = first<NoteEntryData>({
			name: "Passport",
			country: "Canada",
			password: "secret",
			type: "document",
		});
		expect(entry).toMatchObject({ type: "note", name: "Passport" });
		expect(entry.customFields).toEqual([
			{ key: "Password", value: "secret", hidden: true },
			{ key: "Country", value: "Canada" },
			{ key: "Type", value: "document" },
		]);
	});

	it("counts an empty row as skipped", () => {
		const result = parse({ type: "password" }, {});
		expect(result.imported).toEqual([]);
		expect(result.skipped).toBe(2);
	});
});

describe("the file", () => {
	it("reads the older header", () => {
		const file = csv([{ ...LOGIN, folder: "Work" }], LEGACY_HEADER);
		expect(parseNordPass(file).imported[0]).toMatchObject({
			type: "login",
			username: "ama",
			tags: ["Work"],
		});
	});

	it("names NordPass when its export is given to another CSV card", () => {
		// Its header holds every column of Google's, which used to take the file and lose the rest.
		expect(() => parseGooglePasswords(csv([LOGIN]))).toThrow(/looks like an export from NordPass/);
		expect(() => parseLastPass(csv([LOGIN], LEGACY_HEADER))).toThrow(
			/looks like an export from NordPass/,
		);
	});

	it("names the format it really is", () => {
		const google = "name,url,username,password,note\nA,https://a.example,u,p,";
		expect(() => parseNordPass(google)).toThrow(/looks like an export from Google/);
	});

	it("rejects a file it does not recognise", () => {
		expect(() => parseNordPass("a,b,c\n1,2,3")).toThrow(
			/doesn't look like an export from NordPass/,
		);
	});
});
