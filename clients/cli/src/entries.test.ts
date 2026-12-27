import type { Entry } from "@core/hooks/useVault";
import { describe, expect, it } from "vitest";
import { entryJson, entryView, searchEntries, withField } from "./entries";
import { i18nFor } from "./i18n";

const en = i18nFor("en");

const NOW = 1_000_000_000_000;

const login = {
	id: "a",
	type: "login",
	name: "GitHub",
	username: "me@example.com",
	password: "s3cret",
	urls: ["https://github.com"],
	totp: "JBSWY3DPEHPK3PXP",
	customFields: [
		{ key: "Recovery email", value: "alt@example.com" },
		{ key: "Recovery codes", value: "1111 2222", type: "codes" },
		{ key: "PIN", value: "4321", hidden: true },
	],
	notes: "first line\nsecond line",
	tags: ["work"],
} as Entry;

describe("entryView", () => {
	it("shows every field under its label, a secret masked with the flag that prints it", () => {
		const lines = entryView(login, en, NOW).split("\n");
		expect(lines[0]).toBe("GitHub");
		expect(lines.slice(1, 4)).toEqual([
			"  Username        me@example.com",
			"  Password        ••••••••  (--password)",
			"  Website         https://github.com",
		]);
		expect(lines[4]).toMatch(/^ {2}2FA code {8}\d{6} {2}\(20 s left\)$/);
		expect(lines.slice(5)).toEqual([
			"  Recovery email  alt@example.com",
			"  Recovery codes  ••••••••  (--field 'Recovery codes')",
			"  PIN             ••••••••  (--field PIN)",
			"  Notes           first line",
			"                  second line",
			"  Tags            work",
		]);
		expect(entryView(login, en, NOW)).not.toContain("s3cret");
		expect(entryView(login, en, NOW)).not.toContain("JBSWY3DPEHPK3PXP");
	});

	it("leaves out what is empty and lists several websites", () => {
		const bare = {
			...login,
			username: "",
			totp: undefined,
			customFields: [],
			notes: "",
			tags: [],
			urls: ["https://a.example", "https://b.example"],
		} as Entry;
		expect(entryView(bare, en, NOW).split("\n")).toEqual([
			"GitHub",
			"  Password  ••••••••  (--password)",
			"  Websites  https://a.example",
			"            https://b.example",
		]);
	});

	it("masks a card's number down to its last four, and its CVV", () => {
		const card = {
			id: "c",
			type: "card",
			name: "Visa",
			cardholderName: "Ada",
			number: "4111111111111111",
			expMonth: "04",
			expYear: "2030",
			cvv: "123",
		} as Entry;
		expect(entryView(card, en, NOW).split("\n")).toEqual([
			"Visa",
			"  Cardholder  Ada",
			"  Number      •••• 1111  (--field number)",
			"  Expiry      04/2030",
			"  CVV         ••••••••  (--field cvv)",
		]);
	});

	it("shows a note as its text", () => {
		const note = { id: "n", type: "note", name: "Wifi", notes: "the code is 1234" } as Entry;
		expect(entryView(note, en, NOW)).toBe("Wifi\n  Notes  the code is 1234");
	});
});

describe("an identity", () => {
	const ama = {
		id: "i",
		type: "identity",
		name: "Home",
		person: { title: "Dr", first: "Ama", last: "Owusu" },
		email: "ama@example.com",
		address: {
			street: "1 Main Street\nUnit 2",
			city: "Toronto",
			region: "ON",
			postalCode: "M5V 2T6",
			country: "CA",
		},
		birthday: "1990-08-23",
	} as Entry;

	it("shows the person and the address, part by part", () => {
		expect(entryView(ama, en, NOW).split("\n")).toEqual([
			"Home",
			"  Title              Dr",
			"  First name         Ama",
			"  Last name          Owusu",
			"  Email              ama@example.com",
			"  Street address     1 Main Street",
			"                     Unit 2",
			"  City               Toronto",
			"  Region             ON",
			"  Postal code        M5V 2T6",
			"  Country or region  CA",
			"  Birthday           1990-08-23",
		]);
		expect(entryJson(ama).fields).toMatchObject({
			"first-name": "Ama",
			"last-name": "Owusu",
			"postal-code": "M5V 2T6",
		});
	});

	it("takes a change to one part and keeps the rest", () => {
		expect(withField(ama, "last-name", "Mensah")).toMatchObject({
			person: { title: "Dr", first: "Ama", last: "Mensah" },
		});
		expect(withField(ama, "city", "Ottawa")).toMatchObject({
			address: { street: "1 Main Street\nUnit 2", city: "Ottawa", postalCode: "M5V 2T6" },
		});
	});

	it("is found by the person's name and by where they live", () => {
		for (const query of ["ama owusu", "toronto", "main street"]) {
			expect(searchEntries([ama, login], query), query).toEqual([ama]);
		}
	});
});

describe("withField urlMatches", () => {
	it("transfers urlMatches when replacing url and prunes when replacing urls", () => {
		const ruled = {
			...login,
			urls: ["https://a.example", "https://b.example"],
			urlMatches: { "https://a.example": "host" as const, "https://b.example": "exact" as const },
		} as Entry;
		const replacedOne = withField(ruled, "url", "https://c.example");
		expect(replacedOne.type === "login" && replacedOne.urlMatches).toEqual({
			"https://c.example": "host",
			"https://b.example": "exact",
		});
		const replacedAll = withField(ruled, "urls", "https://b.example,https://d.example");
		expect(replacedAll.type === "login" && replacedAll.urlMatches).toEqual({
			"https://b.example": "exact",
		});
	});
});
