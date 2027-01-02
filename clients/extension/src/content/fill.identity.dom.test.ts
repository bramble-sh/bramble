/**
 * @vitest-environment jsdom
 */
// Filling a form section from an identity: which fields are written, with what, in what order,
// and the second pass. docs/identities.md, "Filling a section".

import type { IdentityIndexEntry } from "@core/adapters/autofill";
import { identityFillValues } from "@core/identity/fill-values";
import { phoneForms } from "@core/identity/phone";
import { detailKind, type IdentitySlot } from "@core/identity/slots";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sectionOf } from "./detection";
import { getPageFields, invalidatePageFields } from "./field-model";
import { cancelIdentityFill, endIdentityFillPass, fillIdentity } from "./identity-fill";

const JANE: IdentityIndexEntry = {
	type: "identity",
	id: "id1",
	name: "Jane",
	person: { first: "Jane", last: "Doe" },
	email: "jane@example.com",
	phone: "+1 416 555 0100",
	company: "Acme",
	address: {
		street: "1 Main St\nApt 4",
		city: "Toronto",
		region: "ON",
		postalCode: "M5V 2T6",
		country: "CA",
	},
	birthday: "1990-08-15",
};

// jsdom does no layout: every box is 200 by 24 at (10, 10) unless a test says otherwise.
const boxes = new WeakMap<Element, Partial<DOMRect>>();
beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		const box = { x: 10, y: 10, left: 10, top: 10, width: 200, height: 24, ...boxes.get(this) };
		return {
			...box,
			right: box.left + box.width,
			bottom: box.top + box.height,
			toJSON: () => ({}),
		} as DOMRect;
	});
});
afterEach(() => {
	cancelIdentityFill();
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

const $ = <E extends Element = HTMLInputElement>(id: string) =>
	document.getElementById(id) as unknown as E;

const options = (pairs: [string, string][]) =>
	pairs.map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
const COUNTRIES = options([
	["", "Country"],
	["CA", "Canada"],
	["US", "United States"],
]);
const PROVINCES = options([
	["", "Province"],
	["ON", "Ontario"],
	["QC", "Québec"],
]);

/** A labelled box. */
const field = (id: string, label: string, attrs = "") =>
	`<label for="${id}">${label}</label><input id="${id}" ${attrs}>`;

function shipping(p = "s", mode = "shipping"): string {
	const ac = (token: string) => `autocomplete="${mode} ${token}"`;
	return (
		`<input id="${p}f" ${ac("given-name")}><input id="${p}l" ${ac("family-name")}>` +
		`<input id="${p}a" ${ac("address-line1")}><input id="${p}a2" ${ac("address-line2")}>` +
		`<input id="${p}c" ${ac("address-level2")}><select id="${p}r" ${ac("address-level1")}>${PROVINCES}</select>` +
		`<input id="${p}z" ${ac("postal-code")}><select id="${p}co" ${ac("country")}>${COUNTRIES}</select>`
	);
}

function setUp(html: string, anchorId: string) {
	document.body.innerHTML = html;
	invalidatePageFields();
	const anchor = $(anchorId);
	const section = sectionOf(getPageFields(), anchor);
	if (!section) throw new Error(`no section for ${anchorId}`);
	return { anchor, section, slots: section.fields.map((f) => f.slot) };
}

/** A background that answers follow-ups only for the kinds of detail the pick named. */
function background(entry: IdentityIndexEntry, first: readonly IdentitySlot[]) {
	const kinds = new Set(first.map(detailKind));
	return vi.fn(async (slots: IdentitySlot[]) =>
		identityFillValues(
			entry,
			slots.filter((s) => kinds.has(detailKind(s))),
			["en"],
		),
	);
}

async function fill(
	entry: IdentityIndexEntry,
	html: string,
	anchorId: string,
	typed = new WeakSet<Element>(),
) {
	const { anchor, section, slots } = setUp(html, anchorId);
	const fetchMore = background(entry, slots);
	const done = fillIdentity(
		section,
		identityFillValues(entry, slots, ["en"]),
		anchor,
		typed,
		fetchMore,
	);
	await vi.advanceTimersByTimeAsync(3000);
	return { report: await done, fetchMore };
}

describe("fillIdentity", () => {
	it("fills a checkout's shipping section and nothing in its billing section", async () => {
		const { report } = await fill(
			JANE,
			`<form><input id="email" type="email" autocomplete="email">${shipping("s")}${shipping("b", "billing")}</form>`,
			"sf",
		);
		expect(
			["email", "sf", "sl", "sa", "sa2", "sc", "sr", "sz", "sco"].map(
				(id) => $<HTMLInputElement>(id).value,
			),
		).toEqual([
			"jane@example.com",
			"Jane",
			"Doe",
			"1 Main St",
			"Apt 4",
			"Toronto",
			"ON",
			"M5V 2T6",
			"CA",
		]);
		expect(["bf", "bl", "ba", "bc", "bz"].map((id) => $(id).value)).toEqual(["", "", "", "", ""]);
		expect($<HTMLSelectElement>("br").value).toBe("");
		expect(report).toEqual({ written: 9, notFilled: [], cancelled: false });
	});

	it("fills only what an identity holds, and reports nothing it doesn't hold (Review Focus 1)", async () => {
		const bare: IdentityIndexEntry = {
			type: "identity",
			id: "id2",
			name: "Bare",
			person: { first: "Ann", last: "Lee" },
			email: "ann@example.com",
		};
		const { report } = await fill(
			bare,
			`<form><input id="email" type="email" autocomplete="email">${shipping("s")}</form>`,
			"sf",
		);
		expect(["email", "sf", "sl", "sa", "sc", "sz"].map((id) => $(id).value)).toEqual([
			"ann@example.com",
			"Ann",
			"Lee",
			"",
			"",
			"",
		]);
		expect(report).toEqual({ written: 3, notFilled: [], cancelled: false });
	});

	it("replaces what the page put in, keeps what the person typed, and always writes the anchor (Review Focus 2)", async () => {
		const html = `<form><input id="email" type="email" autocomplete="email">${shipping("s")}</form>`;
		document.body.innerHTML = html;
		$("sc").value = "Ottawa";
		$("sl").value = "Smith";
		$("sf").value = "J";
		const typed = new WeakSet<Element>([$("sl"), $("sf")]);
		invalidatePageFields();
		const anchor = $("sf");
		const section = sectionOf(getPageFields(), anchor)!;
		const slots = section.fields.map((f) => f.slot);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			typed,
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect([$("sc").value, $("sl").value, $("sf").value]).toEqual(["Toronto", "Smith", "Jane"]);
	});

	it("leaves a country list without the identity's country alone, fills the rest and says so (Review Focus 3)", async () => {
		const html =
			`<form><input id="f" autocomplete="given-name"><input id="r" autocomplete="address-level1"><input id="z" autocomplete="postal-code">` +
			`<select id="co" autocomplete="country">${options([
				["", "Country"],
				["US", "United States"],
				["MX", "Mexico"],
			])}</select></form>`;
		const { report } = await fill(JANE, html, "f");
		expect([$<HTMLSelectElement>("co").value, $("r").value, $("z").value]).toEqual([
			"",
			"ON",
			"M5V 2T6",
		]);
		expect(report.notFilled).toEqual(["country"]);
	});

	it("writes a field the page keeps emptying at most twice, and stops by 1.5 s (Review Focus 4)", async () => {
		const html = `<form id="form"><input id="email" type="email" autocomplete="email">${shipping("s")}</form>`;
		const { anchor, section, slots } = setUp(html, "sf");
		let cityWrites = 0;
		$("sc").addEventListener("input", () => cityWrites++);
		$("form").addEventListener("change", () => {
			$("sc").value = "";
		});
		let finished = false;
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		).then((r) => {
			finished = true;
			return r;
		});
		await vi.advanceTimersByTimeAsync(100 + 1500 + 50);
		expect(finished).toBe(true);
		await done;
		await vi.advanceTimersByTimeAsync(5000);
		expect(cityWrites).toBe(2);
	});

	it("writes no box nobody can see, but writes a select a dropdown widget drew over", async () => {
		const html =
			`<form><input id="email" type="email" autocomplete="email"><input id="tiny" autocomplete="given-name">` +
			`<input id="far" autocomplete="family-name"><div style="display:none"><input id="hid" autocomplete="organization"></div>` +
			`<input id="c" autocomplete="address-level2"><span><select id="w" aria-hidden="true" tabindex="-1" autocomplete="address-level1">${PROVINCES}</select>` +
			`<span class="select2-container"><span role="combobox">Province</span></span></span></form>`;
		document.body.innerHTML = html;
		boxes.set($("tiny"), { width: 1, height: 1 });
		boxes.set($("far"), { left: -9999, x: -9999 });
		boxes.set($("w"), { width: 1, height: 1 });
		invalidatePageFields();
		const anchor = $("email");
		const section = sectionOf(getPageFields(), anchor)!;
		const slots = section.fields.map((f) => f.slot);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect([$("tiny").value, $("far").value, $("hid").value]).toEqual(["", "", ""]);
		expect([$("email").value, $("c").value, $<HTMLSelectElement>("w").value]).toEqual([
			"jane@example.com",
			"Toronto",
			"ON",
		]);
	});

	/** What a hit test answers, topmost first: the box drawn there, under `over` where that covers it. */
	function drawn(over: (at: Element) => Element | null): void {
		Object.defineProperty(document, "elementsFromPoint", {
			configurable: true,
			value: (x: number, y: number) => {
				const at = [...document.querySelectorAll("input, select")].find((el) => {
					if (el.closest('[style*="overflow"]')) return false;
					const r = el.getBoundingClientRect();
					return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
				});
				const cover = at ? over(at) : null;
				return [cover, at, document.body].filter((el) => !!el);
			},
		});
	}
	/** Each box on its own row, 30 pixels apart. */
	function inRows(ids: string[]): void {
		ids.forEach((id, i) => {
			boxes.set($(id), { top: 10 + i * 30, y: 10 + i * 30 });
		});
	}
	const ADDRESS =
		`<form><input id="f" autocomplete="given-name"><input id="l" autocomplete="family-name">` +
		`<input id="a" autocomplete="address-line1"><input id="c" autocomplete="address-level2">` +
		`<input id="z" autocomplete="postal-code"><select id="co" autocomplete="country">${COUNTRIES}</select></form>`;
	const ROWS = ["f", "l", "a", "c", "z", "co"];

	async function fillLaidOut(): Promise<void> {
		invalidatePageFields();
		const anchor = $("f");
		const section = sectionOf(getPageFields(), anchor)!;
		const slots = section.fields.map((f) => f.slot);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
	}

	it("writes no box parked to the right of the page, collapsed, or drawn over", async () => {
		document.body.innerHTML = ADDRESS;
		inRows(ROWS);
		boxes.set($("a"), { left: 4000, x: 4000, top: 70 });
		const shut = document.createElement("div");
		shut.style.overflow = "hidden";
		boxes.set(shut, { top: 90, y: 90, height: 0 });
		$("c").replaceWith(shut);
		shut.innerHTML = '<input id="c" autocomplete="address-level2">';
		boxes.set($("c"), { top: 100, y: 100 });
		const sheet = document.createElement("div");
		document.body.append(sheet);
		drawn((at) => (at.id === "z" ? sheet : null));
		try {
			await fillLaidOut();
		} finally {
			Reflect.deleteProperty(document, "elementsFromPoint");
		}
		expect(ROWS.map((id) => $(id).value)).toEqual(["Jane", "Doe", "", "", "", "CA"]);
	});

	it("goes on filling under a sheet the page puts over the form while it works", async () => {
		document.body.innerHTML = ADDRESS;
		inRows(ROWS);
		const sheet = document.createElement("div");
		const under = new Set<string>();
		$("co").addEventListener("change", () => {
			for (const id of [...ROWS, "r"]) under.add(id);
			// A province list the change brings in, under the sheet for a second.
			const list = document.createElement("select");
			list.id = "r";
			list.setAttribute("autocomplete", "address-level1");
			list.innerHTML = PROVINCES;
			boxes.set(list, { top: 190, y: 190 });
			$("co").after(list);
			setTimeout(() => under.delete("r"), 1000);
		});
		drawn((at) => (under.has(at.id) ? sheet : null));
		try {
			await fillLaidOut();
		} finally {
			Reflect.deleteProperty(document, "elementsFromPoint");
		}
		expect([...ROWS, "r"].map((id) => $(id).value)).toEqual([
			"Jane",
			"Doe",
			"1 Main St, Apt 4",
			"Toronto",
			"M5V 2T6",
			"CA",
			"ON",
		]);
	});

	it("writes the country first, and the region from the list the country change put in", async () => {
		const html =
			`<form><input id="f" autocomplete="given-name"><input id="l" autocomplete="family-name">` +
			`<span id="slot"><select id="r1" autocomplete="address-level1">${options([
				["", "State"],
				["NY", "New York"],
			])}</select></span>` +
			`<select id="co" autocomplete="country">${COUNTRIES}</select><input id="z" autocomplete="postal-code"></form>`;
		const { anchor, section, slots } = setUp(html, "f");
		const order: string[] = [];
		document.addEventListener("input", (e) => order.push((e.target as Element).id), true);
		$("co").addEventListener("change", () => {
			$("slot").innerHTML = `<select id="r2" autocomplete="address-level1">${PROVINCES}</select>`;
		});
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect($<HTMLSelectElement>("r2").value).toBe("ON");
		expect(order.indexOf("co")).toBeLessThan(order.indexOf("r2"));
		expect(order).not.toContain("r1");
	});

	it("asks for a province that appears after the country, and nothing for a birthday box that appears with it", async () => {
		const html =
			`<form><input id="f" autocomplete="given-name"><input id="l" autocomplete="family-name"><input id="a" autocomplete="street-address">` +
			`<input id="c" autocomplete="address-level2"><input id="z" autocomplete="postal-code">` +
			`<select id="co" autocomplete="country">${options([
				["DE", "Germany"],
				["CA", "Canada"],
			])}</select><span id="more"></span></form>`;
		const { anchor, section, slots } = setUp(html, "f");
		$("co").addEventListener("change", () => {
			$("more").innerHTML =
				`<select id="r" autocomplete="address-level1">${PROVINCES}</select><input id="b" autocomplete="bday">`;
		});
		const fetchMore = background(JANE, slots);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			fetchMore,
		);
		await vi.advanceTimersByTimeAsync(3000);
		const report = await done;
		expect($<HTMLSelectElement>("r").value).toBe("ON");
		expect($("b").value).toBe("");
		expect(fetchMore).toHaveBeenCalledTimes(1);
		expect(fetchMore.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(["region", "birthday"]));
		expect(report.notFilled).toEqual([]);
	});

	it("joins a street's lines with newlines in a textarea, and with a comma in one box", async () => {
		await fill(
			JANE,
			`<form><input id="f" autocomplete="given-name"><input id="l" autocomplete="family-name"><textarea id="t" autocomplete="street-address"></textarea><input id="c" autocomplete="address-level2"></form>`,
			"f",
		);
		expect($<HTMLTextAreaElement>("t").value).toBe("1 Main St\nApt 4");
		await fill(
			JANE,
			`<form><input id="f" autocomplete="given-name"><input id="l" autocomplete="family-name"><input id="a" autocomplete="address-line1"><input id="c" autocomplete="address-level2"></form>`,
			"f",
		);
		expect($("a").value).toBe("1 Main St, Apt 4");
	});

	it("writes the national number beside a country code list, and the international one in a dial-code widget", async () => {
		const forms = phoneForms(JANE.phone!, "CA")!;
		await fill(
			JANE,
			`<form><input id="f" autocomplete="given-name"><input id="e" type="email" autocomplete="email"><select id="dial" autocomplete="tel-country-code">${options(
				[
					["", "Code"],
					["+1", "+1"],
					["+44", "+44"],
				],
			)}</select><input id="p" type="tel" autocomplete="tel"></form>`,
			"f",
		);
		expect($("p").value).toBe(forms.national[0]);
		await fill(
			JANE,
			`<form><input id="f" autocomplete="given-name"><input id="e" type="email" autocomplete="email"><select id="co" autocomplete="country">${COUNTRIES}</select><div class="iti"><button type="button" class="iti__selected-flag" aria-label="Canada: +1"></button><input id="p" type="tel" autocomplete="tel"></div></form>`,
			"f",
		);
		expect($("p").value).toBe(forms.international[0]);
	});

	it("writes nothing more once cancelled while the form settles", async () => {
		const { anchor, section, slots } = setUp(
			`<form><input id="email" type="email" autocomplete="email">${shipping("s")}</form>`,
			"sf",
		);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(10);
		expect($<HTMLSelectElement>("sco").value).toBe("CA");
		cancelIdentityFill();
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect([$("sf").value, $("sc").value, $("email").value]).toEqual(["", "", ""]);
	});

	it("never moves focus", async () => {
		const { anchor, section, slots } = setUp(
			`<form><input id="email" type="email" autocomplete="email">${shipping("s")}</form>`,
			"sl",
		);
		anchor.focus();
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect(document.activeElement).toBe(anchor);
		expect($("sl").value).toBe("Doe");
	});
});

describe("fillIdentity, on forms that fight back", () => {
	it("writes a box the page rebuilds at most twice, and says so when it ends empty", async () => {
		const city = '<input id="sc" autocomplete="shipping address-level2">';
		const html =
			`<form id="form"><input id="email" type="email" autocomplete="email"><input id="sf" autocomplete="shipping given-name">` +
			`<input id="sl" autocomplete="shipping family-name"><input id="sa" autocomplete="shipping address-line1">` +
			`<span id="slot">${city}</span><input id="sz" autocomplete="shipping postal-code"></form>`;
		const { anchor, section, slots } = setUp(html, "sf");
		let cityWrites = 0;
		$("form").addEventListener("input", (e) => {
			if ((e.target as Element).id === "sc") cityWrites++;
		});
		$("form").addEventListener("change", () => {
			$("slot").innerHTML = city;
		});
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		const report = await done;
		expect(cityWrites).toBeLessThanOrEqual(2);
		expect(report.notFilled).toContain("city");
	});

	it("tries again a province list the page fills in after the country", async () => {
		const html = `<form>${field("f", "First name", 'autocomplete="given-name"')}${field("l", "Last name", 'autocomplete="family-name"')}<select id="co" autocomplete="country">${COUNTRIES}</select><select id="r" autocomplete="address-level1"><option value="">Province</option></select><input id="z" autocomplete="postal-code"></form>`;
		const { anchor, section, slots } = setUp(html, "f");
		$("co").addEventListener("change", () => {
			setTimeout(() => {
				$("r").insertAdjacentHTML(
					"beforeend",
					'<option value="ON">Ontario</option><option value="QC">Québec</option>',
				);
			}, 300);
		});
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		const report = await done;
		expect($<HTMLSelectElement>("r").value).toBe("ON");
		expect(report.notFilled).toEqual([]);
	});

	it("writes a province row the page reveals after the country", async () => {
		const html = `<form>${field("f", "First name", 'autocomplete="given-name"')}${field("l", "Last name", 'autocomplete="family-name"')}<input id="z" autocomplete="postal-code"><select id="co" autocomplete="country">${COUNTRIES}</select><div id="row" style="display:none"><select id="r" autocomplete="address-level1">${PROVINCES}</select></div></form>`;
		const { anchor, section, slots } = setUp(html, "f");
		$("co").addEventListener("change", () => {
			setTimeout(() => $("row").setAttribute("style", "display:block"), 300);
		});
		const fetchMore = background(JANE, slots);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			fetchMore,
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect($<HTMLSelectElement>("r").value).toBe("ON");
	});

	it("clears what the last pick wrote where the next identity has nothing, or nothing that fits", async () => {
		const html = `<form>${field("f", "First name", 'autocomplete="given-name"')}${field("e", "Email", 'type="email" autocomplete="email"')}${field("p", "Phone", 'type="tel" autocomplete="tel"')}${field("c", "City", 'autocomplete="address-level2"')}<select id="r" autocomplete="address-level1">${PROVINCES}</select><select id="co" autocomplete="country">${COUNTRIES}</select></form>`;
		await fill(JANE, html, "f");
		expect([
			$("p").value,
			$<HTMLSelectElement>("r").value,
			$<HTMLSelectElement>("co").value,
		]).not.toContain("");
		const work: IdentityIndexEntry = {
			type: "identity",
			id: "id3",
			name: "Work",
			person: { first: "Jay" },
			email: "jay@work.example",
			address: { country: "FR" },
		};
		const { anchor, section, slots } = (() => {
			invalidatePageFields();
			const a = $("f");
			const s = sectionOf(getPageFields(), a)!;
			return { anchor: a, section: s, slots: s.fields.map((x) => x.slot) };
		})();
		const done = fillIdentity(
			section,
			identityFillValues(work, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(work, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect([
			$("f").value,
			$("e").value,
			$("p").value,
			$("c").value,
			$<HTMLSelectElement>("r").value,
			$<HTMLSelectElement>("co").value,
		]).toEqual(["Jay", "jay@work.example", "", "", "", ""]);
	});

	it("writes the phone as stored on a form that names no country", async () => {
		const local: IdentityIndexEntry = { ...JANE, phone: "416-555-0100" };
		await fill(
			local,
			`<form>${field("f", "First name", 'autocomplete="given-name"')}${field("e", "Email", 'type="email" autocomplete="email"')}${field("p", "Phone", 'type="tel" autocomplete="tel"')}</form>`,
			"f",
		);
		expect($("p").value).toBe("416-555-0100");
	});

	it("reads a birthday's order off its label, and writes ISO when plain English can't say", async () => {
		const born: IdentityIndexEntry = { ...JANE, birthday: "1990-03-04" };
		const form = (label: string, attrs = "") =>
			`<form>${field("f", "First name", 'autocomplete="given-name"')}${field("e", "Email", 'type="email" autocomplete="email"')}${field("b", label, `autocomplete="bday" ${attrs}`)}</form>`;
		document.documentElement.lang = "en";
		try {
			await fill(born, form("Date of birth (DD/MM/YYYY)"), "f");
			expect($("b").value).toBe("04/03/1990");
			await fill(born, form("Birthday (DD.MM.YYYY)", 'placeholder="Your birthday"'), "f");
			expect($("b").value).toBe("04.03.1990");
			await fill(born, form("Date of birth"), "f");
			expect($("b").value).toBe("1990-03-04");
		} finally {
			document.documentElement.lang = "";
		}
	});

	it("finishes the fill when the person clicks while the form settles, and stops only the second pass", async () => {
		const { anchor, section, slots } = setUp(
			`<form><input id="email" type="email" autocomplete="email">${shipping("s")}</form>`,
			"sf",
		);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(10);
		endIdentityFillPass();
		await vi.advanceTimersByTimeAsync(3000);
		const report = await done;
		expect([$("sf").value, $("sc").value, $("email").value]).toEqual([
			"Jane",
			"Toronto",
			"jane@example.com",
		]);
		expect(report.cancelled).toBe(false);
	});

	it("says a fill was cancelled", async () => {
		const { anchor, section, slots } = setUp(
			`<form><input id="email" type="email" autocomplete="email">${shipping("s")}</form>`,
			"sf",
		);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet(),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(10);
		cancelIdentityFill();
		await vi.advanceTimersByTimeAsync(3000);
		expect((await done).cancelled).toBe(true);
	});

	it("fills a box the person typed in and then emptied", async () => {
		const { anchor, section, slots } = setUp(
			`<form>${field("f", "First name", 'autocomplete="given-name"')}${field("e", "Email", 'type="email" autocomplete="email"')}${field("c", "City", 'autocomplete="address-level2"')}</form>`,
			"f",
		);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, slots, ["en"]),
			anchor,
			new WeakSet<Element>([$("c")]),
			background(JANE, slots),
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect($("c").value).toBe("Toronto");
	});

	it("splits a postal code across two boxes with no separator to go by", async () => {
		const zip: IdentityIndexEntry = {
			...JANE,
			address: { ...JANE.address, postalCode: "123456789", country: "US" },
		};
		await fill(
			zip,
			`<form>${field("f", "First name", 'autocomplete="given-name"')}${field("e", "Email", 'type="email" autocomplete="email"')}${field("a", "Address", 'autocomplete="address-line1"')}<input id="z1" name="zip5" autocomplete="postal-code"><input id="z2" name="zip4" maxlength="4"></form>`,
			"f",
		);
		expect([$("z1").value, $("z2").value]).toEqual(["12345", "6789"]);
	});

	it("asks for a slot the section has that the pick didn't ask for", async () => {
		const html = `<form>${field("f", "First name", 'autocomplete="given-name"')}${field("e", "Email", 'type="email" autocomplete="email"')}${field("c", "City", 'autocomplete="address-level2"')}</form>`;
		const { anchor, section } = setUp(html, "f");
		const asked: IdentitySlot[] = ["name.first", "email"];
		const fetchMore = background(JANE, ["name.first", "email", "city"]);
		const done = fillIdentity(
			section,
			identityFillValues(JANE, asked, ["en"]),
			anchor,
			new WeakSet(),
			fetchMore,
			asked,
		);
		await vi.advanceTimersByTimeAsync(3000);
		await done;
		expect(fetchMore).toHaveBeenCalledWith(["city"]);
		expect($("c").value).toBe("Toronto");
	});
});
