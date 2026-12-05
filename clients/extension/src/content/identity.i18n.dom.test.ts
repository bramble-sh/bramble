/**
 * @vitest-environment jsdom
 */
// Each language's terms in both directions: the word must claim its field, and must not claim the
// look-alikes. docs/identities.md, "The lexicon".

import type { IdentitySlot } from "@core/identity/slots";
import { afterEach, describe, expect, it } from "vitest";
import { createScan, resetDomScanForTest } from "./detection";
import { classifyFields } from "./identity-detect";

afterEach(() => {
	document.body.innerHTML = "";
});

const field = (id: string, label: string, attrs = "") =>
	`<label for="${id}">${label}</label><input id="${id}" ${attrs}>`;

function slotsOf(html: string): Record<string, IdentitySlot | null> {
	document.body.innerHTML = `<form>${html}</form>`;
	resetDomScanForTest();
	const found = classifyFields(createScan(document));
	const out: Record<string, IdentitySlot | null> = {};
	for (const el of document.querySelectorAll("input, select, textarea")) {
		out[el.id] = found.get(el as HTMLInputElement)?.slot ?? null;
	}
	return out;
}

describe("English", () => {
	it("reads a contact form", () => {
		expect(
			slotsOf(
				field("a", "First name") + field("b", "Last name") + field("c", "Email", 'type="email"'),
			),
		).toEqual({ a: "name.first", b: "name.last", c: "email" });
		expect(
			slotsOf(field("a", "Name") + field("b", "Email") + field("c", "Phone", 'type="tel"')),
		).toEqual({
			a: "name.full",
			b: "email",
			c: "phone",
		});
	});

	it("reads an address, line 1 once a line 2 is there", () => {
		expect(
			slotsOf(
				field("a", "Address") +
					field("b", "Apt, suite") +
					field("c", "City") +
					field("d", "ZIP code") +
					field("e", "State"),
			),
		).toEqual({ a: "street.line1", b: "street.line2", c: "city", d: "postal", e: "region" });
	});

	it("reads First as the first name only beside a last name", () => {
		expect(
			slotsOf(field("a", "First") + field("b", "Last") + field("c", "Email", 'type="email"')),
		).toEqual({
			a: "name.first",
			b: "name.last",
			c: "email",
		});
		expect(slotsOf(field("a", "First") + field("b", "Email", 'type="email"'))).toEqual({
			a: null,
			b: "email",
		});
	});

	it("reads a weak word only when it is the whole label", () => {
		expect(
			slotsOf(
				field("q", "Is this your first purchase?") +
					field("f", "First name") +
					field("l", "Last name") +
					field("b", "Bank name"),
			),
		).toEqual({ q: null, f: "name.first", l: "name.last", b: null });
	});

	it("leaves document numbers, fax extensions and an address's own name alone", () => {
		expect(
			slotsOf(
				field("d", "Número de documento") +
					field("a", "Address label") +
					field("s", "Street address") +
					field("x", "Fax ext"),
			),
		).toEqual({ d: null, a: null, s: "street", x: null });
	});

	it("reads c/o as a second line, and co as nothing", () => {
		expect(
			slotsOf(
				field("s", "Street address") +
					field("c", "c/o") +
					'<label for="u">Ülke</label><input id="u" name="co">',
			),
		).toEqual({ s: "street.line1", c: "street.line2", u: null });
	});

	it("leaves the look-alikes alone", () => {
		expect(
			slotsOf(
				field("a", "Wallet address") +
					field("b", "Zip file") +
					field("c", "Name on card") +
					field("d", "Emergency contact name") +
					field("e", "Username"),
			),
		).toEqual({ a: null, b: null, c: null, d: null, e: null });
	});

	it("reads a landline as a phone, not a country", () => {
		expect(slotsOf(field("a", "Landline") + field("b", "Email"))).toMatchObject({ a: "phone" });
	});

	it("reads PIN code as a postal code only beside an address", () => {
		expect(slotsOf(field("a", "PIN code") + field("b", "Email"))).toMatchObject({ a: null });
		expect(slotsOf(field("a", "PIN code") + field("b", "City"))).toMatchObject({
			a: "postal",
			b: "city",
		});
	});
});

describe("German", () => {
	it("reads Name after Vorname as the last name", () => {
		expect(slotsOf(field("a", "Vorname") + field("b", "Name"))).toEqual({
			a: "name.first",
			b: "name.last",
		});
	});

	it("reads an address", () => {
		expect(
			slotsOf(
				field("a", "Straße und Hausnummer") +
					field("b", "Postleitzahl") +
					field("c", "Ort") +
					field("d", "Land"),
			),
		).toEqual({ a: "street", b: "postal", c: "city", d: "country" });
	});
});

describe("French", () => {
	it("reads Nom alone as the last name, and an email address as an email", () => {
		expect(
			slotsOf(
				field("a", "Nom") +
					field("b", "Prénom") +
					field("c", "Code postal") +
					field("d", "Ville") +
					field("e", "Adresse e-mail"),
			),
		).toEqual({ a: "name.last", b: "name.first", c: "postal", d: "city", e: "email" });
	});
});

describe("Spanish", () => {
	it("reads Nombre as the first name beside Apellidos, and as the full name alone", () => {
		expect(slotsOf(field("a", "Nombre") + field("b", "Apellidos"))).toEqual({
			a: "name.first",
			b: "name.last",
		});
		expect(slotsOf(field("a", "Nombre") + field("b", "Correo electrónico"))).toEqual({
			a: "name.full",
			b: "email",
		});
	});
});

describe("Italian", () => {
	it("reads Nome and Cognome, and CAP beside a city", () => {
		expect(
			slotsOf(field("a", "Nome") + field("b", "Cognome") + field("c", "CAP") + field("d", "Città")),
		).toEqual({ a: "name.first", b: "name.last", c: "postal", d: "city" });
	});
});

describe("Portuguese", () => {
	it("reads CEP, Endereço and Telefone", () => {
		expect(slotsOf(field("a", "CEP") + field("b", "Endereço") + field("c", "Telefone"))).toEqual({
			a: "postal",
			b: "street",
			c: "phone",
		});
	});
});

describe("Korean", () => {
	it("reads the buyer labelled recipient, and a detailed address as line 2", () => {
		expect(
			slotsOf(
				field("a", "받는 사람") +
					field("b", "우편번호") +
					field("c", "주소") +
					field("d", "상세주소") +
					field("e", "휴대폰"),
			),
		).toEqual({ a: "name.full", b: "postal", c: "street.line1", d: "street.line2", e: "phone" });
	});
});

describe("Korean recipient", () => {
	it("reads the recipient's contact number as the phone", () => {
		expect(slotsOf(field("a", "받는 사람") + field("b", "수령인 연락처"))).toEqual({
			a: "name.full",
			b: "phone",
		});
	});
});

describe("Bengali", () => {
	it("reads a name, an address and a city", () => {
		expect(slotsOf(field("a", "পুরো নাম") + field("b", "ঠিকানা") + field("c", "শহর"))).toEqual({
			a: "name.full",
			b: "street",
			c: "city",
		});
	});
});

describe("Portuguese street and house number", () => {
	it("reads the street beside the house number as the street's name", () => {
		expect(
			slotsOf(field("r", "Rua") + field("n", "Número da residência") + field("c", "Cidade")),
		).toEqual({
			r: "street.name",
			n: "street.number",
			c: "city",
		});
	});
});

describe("Japanese", () => {
	it("never reads a name's kana boxes as the name, whatever their names say", () => {
		expect(
			slotsOf(
				'<input id="e" name="email" type="email"><input id="l" name="lname"><input id="f" name="fname">' +
					'<input id="lk" name="lname_kana"><input id="fk" name="fname_kana">',
			),
		).toEqual({ e: "email", l: "name.last", f: "name.first", lk: null, fk: null });
	});

	it("reads the family and given name, and never fills the reading box", () => {
		expect(
			slotsOf(
				field("a", "姓") + field("b", "名") + field("c", "フリガナ") + field("d", "郵便番号"),
			),
		).toEqual({ a: "name.last", b: "name.first", c: null, d: "postal" });
	});
});

describe("Chinese", () => {
	it("reads the buyer labelled recipient and a mobile number", () => {
		expect(slotsOf(field("a", "收货人") + field("b", "手机"))).toEqual({
			a: "name.full",
			b: "phone",
		});
	});
});
