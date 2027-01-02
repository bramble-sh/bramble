// Writes one identity into one form section: the country first, the region once the form has
// settled, the rest in document order, then a short second pass for fields the page empties,
// rebuilds, adds or reveals. The values come from the background, only for the details the
// section asks for. See docs/identities.md, "Filling a section".

import type { IdentityFillValues } from "@core/identity/fill-values";
import type { IdentitySlot } from "@core/identity/slots";
import { chooseOption, clearOption } from "./choose-option";
import { closestAcrossShadow, type FormField, labelText, sectionOf } from "./detection";
import { getPageFields, invalidatePageFields } from "./field-model";
import { fillField } from "./fill";
import { fitValue } from "./fit-value";
import { type IdentityField, type IdentitySection, selectWidget } from "./identity-detect";
import { foldText } from "./identity-terms";
import { isCovered, isInReach } from "./in-reach";

export interface IdentityFillReport {
	/** Fields written at least once. */
	written: number;
	/** Slots the identity has a value for that no form of fitted, no option matched, or the page
	 *  emptied again. */
	notFilled: IdentitySlot[];
	/** Ended by a lock, the page going away or another pick before it finished. */
	cancelled: boolean;
}

const SETTLE_QUIET_MS = 100;
const SETTLE_MAX_MS = 1000;
const SECOND_PASS_MS = 1500;
const TICK_MS = 100;
/** A field the page empties or rebuilds is written once more, and no more. */
const MAX_WRITES = 2;
/** The attributes a page shows or hides a field with. */
const REVEALS = ["class", "style", "hidden", "aria-hidden", "disabled", "readonly", "type"];

let generation = 0;
let pass = 0;
const stops = new Set<() => void>();
/** What the last pick wrote in each field, taken back when the next identity has nothing for it. */
const pickWritten = new WeakMap<FormField, string>();

/** End a fill in progress: a lock, the page hidden or left, or another pick. */
export function cancelIdentityFill(): void {
	generation++;
	for (const stop of [...stops]) stop();
}

/** End only the second pass: the person has taken over the form. */
export function endIdentityFillPass(): void {
	pass++;
}

/** Resolves after `ms`, or at once when the fill is cancelled. */
function wait(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const stop = () => {
			clearTimeout(timer);
			stops.delete(stop);
			resolve();
		};
		const timer = setTimeout(stop, ms);
		stops.add(stop);
	});
}

/** Resolves once `root` has had no DOM change for 100 ms, after 1 s at most, or on cancel. */
function settle(root: Node): Promise<void> {
	return new Promise((resolve) => {
		const stop = () => {
			observer.disconnect();
			clearTimeout(quiet);
			clearTimeout(cap);
			stops.delete(stop);
			resolve();
		};
		const observer = new MutationObserver(() => {
			clearTimeout(quiet);
			quiet = setTimeout(stop, SETTLE_QUIET_MS);
		});
		let quiet = setTimeout(stop, SETTLE_QUIET_MS);
		const cap = setTimeout(stop, SETTLE_MAX_MS);
		observer.observe(root, {
			childList: true,
			subtree: true,
			attributes: true,
			characterData: true,
		});
		stops.add(stop);
	});
}

/** `lines` spread over `boxes` boxes, the last taking the rest joined with ", ": core's
 *  identity/street.ts fitLines, kept here because the content script imports no core code. */
function fitLines(lines: readonly string[], boxes: number): string[] {
	const out = Array.from({ length: boxes }, (_, i) => lines[i] ?? "");
	if (boxes > 0 && lines.length > boxes) out[boxes - 1] = lines.slice(boxes - 1).join(", ");
	return out;
}

interface Context {
	/** How many street line boxes the section has. */
	lineBoxes: number;
	/** Which form a single phone box takes first. */
	phone: "national" | "international" | "typed";
	lang: string;
	/** A postal code's two boxes, when it has them. */
	postalBoxes: (FormField | undefined)[];
	/** The identity's country, as a code. */
	country: string;
}

function contextOf(section: IdentitySection, values: IdentityFillValues): Context {
	const lines = section.fields.flatMap((f) => {
		const n = /^street\.line([123])$/.exec(f.slot)?.[1];
		return n ? [Number(n)] : [];
	});
	// The national form where the section asks for the calling code apart, or its country is the
	// identity's; the international form otherwise.
	const country = section.fields.find((f) => f.slot === "country")?.el;
	const shown =
		country instanceof HTMLSelectElement
			? [country.value, country.selectedOptions[0]?.text ?? ""]
			: country
				? [country.value]
				: [];
	const ours = new Set((values.country?.candidates ?? []).map(foldText));
	const box = (slot: IdentitySlot) => section.fields.find((f) => f.slot === slot)?.el;
	return {
		lineBoxes: lines.length > 0 ? Math.max(...lines) : 1,
		// With no country anywhere in the section, the number as the person stored it.
		phone:
			section.fields.some((f) => f.slot === "phone.countryCode") ||
			shown.some((s) => s !== "" && ours.has(foldText(s)))
				? "national"
				: country
					? "international"
					: "typed",
		lang: document.documentElement.lang || navigator.language || "en",
		postalBoxes: [box("postal.part1"), box("postal.part2")],
		country: values.country?.code ?? "",
	};
}

/** A phone box inside a dial-code widget: a flag button or a code picker drawn before it. */
function inDialWidget(el: FormField): boolean {
	for (const sibling of el.parentElement?.children ?? []) {
		if (sibling === el) return false;
		if (
			sibling.matches('button, [role="combobox"], [class*="flag"]') ||
			sibling.querySelector('[class*="flag"]')
		) {
			return true;
		}
	}
	return false;
}

type DatePart = "y" | "m" | "d";

/** The order a date box's placeholder or pattern shows: "MM/DD/YYYY", "TT.MM.JJJJ", "JJ/MM/AAAA". */
function hintOrder(hint: string): DatePart[] | null {
	const year = /YYYY|JJJJ|AAAA/.exec(hint);
	if (!year) return null;
	const rest = `${hint.slice(0, year.index)}    ${hint.slice(year.index + 4)}`;
	const month = /MM/.exec(rest);
	const day = /DD|TT|JJ/.exec(rest);
	if (!month || !day) return null;
	const at: [DatePart, number][] = [
		["y", year.index],
		["m", month.index],
		["d", day.index],
	];
	return at.sort((a, b) => a[1] - b[1]).map(([part]) => part);
}

/** The page language's date order. */
function localeOrder(lang: string): DatePart[] {
	try {
		const order = new Intl.DateTimeFormat(lang)
			.formatToParts(new Date(Date.UTC(2000, 10, 22)))
			.flatMap((p): DatePart[] =>
				p.type === "year" ? ["y"] : p.type === "month" ? ["m"] : p.type === "day" ? ["d"] : [],
			);
		if (order.length === 3) return order;
	} catch {
		// An unusable page language: month first.
	}
	return ["m", "d", "y"];
}

/** A date format written out in a label: "(DD/MM/YYYY)", "TT.MM.JJJJ". */
const FORMAT_RE = /(?<![A-Z])[DMYTJA]{2,4}([./-])[DMYTJA]{2,4}\1[DMYTJA]{2,4}(?![A-Z])/;

function birthdayForms(el: FormField, iso: string, lang: string): string[] {
	if (el instanceof HTMLInputElement && el.type === "date") return [iso];
	const [y = "", m = "", d = ""] = iso.split("-");
	const placeholder = el.getAttribute("placeholder") ?? "";
	const said = FORMAT_RE.exec(
		`${labelText(el)} ${el.getAttribute("aria-label") ?? ""}`.toUpperCase(),
	)?.[0];
	const hinted =
		hintOrder(`${placeholder} ${el.getAttribute("pattern") ?? ""}`.toUpperCase()) ??
		(said ? hintOrder(said) : null);
	// English without a region doesn't say which comes first; a date both ways could be read
	// wrong, so it goes in the one order nobody misreads.
	if (!hinted && lang.toLowerCase() === "en" && Number(d) <= 12 && Number(m) <= 12) return [iso];
	const order = hinted ?? localeOrder(lang);
	const separator =
		/[./-]/.exec(placeholder)?.[0] ?? said?.match(/[./-]/)?.[0] ?? (order[0] === "y" ? "-" : "/");
	const part = { y, m, d };
	return [order.map((p) => part[p]).join(separator), iso];
}

/** Where a postal code with no space or hyphen divides between two boxes: by either box's
 *  length limit, else by its shape, else before the last three. */
function postalSplit(code: string, ctx: Context): number {
	const [first, second] = ctx.postalBoxes.map((el) =>
		el instanceof HTMLInputElement && el.maxLength > 0 && el.maxLength < code.length
			? el.maxLength
			: 0,
	);
	if (first) return first;
	if (second) return code.length - second;
	if (/^\d{9}$/.test(code)) return 5;
	if (ctx.country === "JP" && /^\d{7}$/.test(code)) return 3;
	if (/^\d{4}[A-Z]{2}$/i.test(code)) return 4;
	return Math.max(code.length - 3, 1);
}

/** A split postal box's share: the code's pieces where it has a space or hyphen, else split. */
function postalPart(slot: IdentitySlot, code: string | undefined, ctx: Context): string[] | null {
	const trimmed = code?.trim();
	if (!trimmed) return null;
	const pieces = trimmed.split(/[\s-]+/);
	const at = postalSplit(trimmed, ctx);
	const value =
		pieces.length >= 2
			? slot === "postal.part1"
				? pieces[0]
				: pieces.slice(1).join("")
			: slot === "postal.part1"
				? trimmed.slice(0, at)
				: trimmed.slice(at);
	return value ? [value] : null;
}

/** The forms of the identity's value for `slot`, best first; null when it holds nothing for it. */
function formsFor(
	slot: IdentitySlot,
	el: FormField,
	v: IdentityFillValues,
	ctx: Context,
): string[] | null {
	const one = (value: string | undefined) => (value ? [value] : null);
	const list = (values: readonly string[] | undefined) =>
		values && values.length > 0 ? [...values] : null;
	const lines = v.street?.lines;
	const birthday = v.birthday?.iso.split("-");
	switch (slot) {
		case "name.full":
			return one(v.name?.full);
		case "name.title":
			return list(v.name?.title);
		case "name.first":
			return one(v.name?.first);
		case "name.middle":
			return one(v.name?.middle);
		case "name.middleInitial":
			return one(v.name?.middle?.charAt(0));
		case "name.last":
			return one(v.name?.last);
		case "name.last1":
			return one(v.name?.last1);
		case "name.last2":
			return one(v.name?.last2);
		case "email":
		case "email.confirm":
			return one(v.email);
		case "company":
			return one(v.company);
		case "city":
			return one(v.city);
		case "region":
			return list(v.region);
		case "postal":
			return list(v.postal);
		case "postal.part1":
		case "postal.part2":
			return postalPart(slot, v.postal?.[0], ctx);
		case "country": {
			const candidates = v.country?.candidates;
			if (!candidates?.length) return null;
			// A text box reads better with the name than the code; a list matches either.
			return el instanceof HTMLSelectElement || candidates.length <= 3
				? [...candidates]
				: [...candidates.slice(3), ...candidates.slice(0, 3)];
		}
		case "street":
			return lines?.length ? [lines.join(el instanceof HTMLTextAreaElement ? "\n" : ", ")] : null;
		case "street.line1":
		case "street.line2":
		case "street.line3":
			return lines?.length ? one(fitLines(lines, ctx.lineBoxes)[Number(slot.slice(-1)) - 1]) : null;
		case "street.name":
			return one(v.street?.name);
		case "street.number":
			return one(v.street?.number);
		case "phone": {
			const p = v.phone;
			if (!p) return null;
			if (inDialWidget(el)) return [...p.international, ...p.national];
			if (ctx.phone === "national") return [...p.national, ...p.international];
			if (ctx.phone === "international") return [...p.international, ...p.national];
			return [p.typed, ...p.national, ...p.international].filter(Boolean);
		}
		case "phone.national":
			return list(v.phone?.national);
		case "phone.countryCode":
			return list(v.phone?.countryCode);
		case "phone.areaCode":
			return one(v.phone?.areaCode);
		case "phone.local":
			return one(v.phone?.local);
		case "phone.localPrefix":
			return one(v.phone?.localPrefix);
		case "phone.localSuffix":
			return one(v.phone?.localSuffix);
		case "phone.extension":
			return one(v.phone?.extension);
		case "birthday":
			return v.birthday ? birthdayForms(el, v.birthday.iso, ctx.lang) : null;
		case "birthday.day":
			return birthday ? [birthday[2]!, String(Number(birthday[2]))] : null;
		case "birthday.month":
			return birthday
				? [
						birthday[1]!,
						String(Number(birthday[1])),
						...(el instanceof HTMLSelectElement ? (v.birthday?.monthNames ?? []) : []),
					]
				: null;
		case "birthday.year":
			return birthday ? [birthday[0]!, birthday[0]!.slice(2)] : null;
	}
}

/** What people see of a field: the control a dropdown widget drew over a select, or the field. */
function shownFor(el: FormField): Element {
	return el instanceof HTMLSelectElement ? (selectWidget(el) ?? el) : el;
}

/** On the page where a person sees it, not disabled or read-only, not holding what the person typed
 *  (except the anchor). What the page draws over a field that was in `plain` view when the person
 *  picked, such as a sheet while it works out shipping, doesn't matter. */
function writable(
	el: FormField,
	anchor: Element,
	typed: WeakSet<Element>,
	plain: WeakSet<Element>,
): boolean {
	if (el.disabled || (!(el instanceof HTMLSelectElement) && el.readOnly)) return false;
	if (el !== anchor && typed.has(el) && !isEmpty(el)) return false;
	const shown = shownFor(el);
	return isInReach(shown) && (plain.has(el) || !isCovered(shown));
}

function isEmpty(el: FormField): boolean {
	return el instanceof HTMLSelectElement
		? el.value === "" || el.selectedIndex < 0
		: el.value === "";
}

/** Writes the first form the field takes; false when none does. */
function write(el: FormField, forms: string[]): boolean {
	const done =
		el instanceof HTMLSelectElement
			? chooseOption(el, forms)
			: (() => {
					const value = fitValue(el, forms);
					if (value === null) return false;
					if (el.value !== value) fillField(el, value);
					return true;
				})();
	if (done) pickWritten.set(el, el.value);
	return done;
}

/** Takes back what the last pick wrote, if it is still there. */
function takeBack(el: FormField): void {
	const was = pickWritten.get(el);
	if (was === undefined || el.value !== was || was === "") return;
	pickWritten.delete(el);
	if (el instanceof HTMLSelectElement) clearOption(el);
	else fillField(el, "");
}

interface Attempt {
	writes: number;
	/** The last try found no form that fits or no option that matches. */
	failed: boolean;
}

/**
 * Fill `section` from `values`, fetched for `requested` (the section's slots when not given). The
 * country goes first; once the form has settled, the section is read again and the region and the
 * rest are written. For 1.5 s after, a field the page empties or rebuilds is written once more, a
 * field that failed is tried again when the page changes, and a field asking for a detail the
 * pick didn't fetch is asked for through `fetchMore`, once per slot. A field the last pick wrote
 * that this identity has nothing for, or nothing that fits, is emptied. Focus doesn't move.
 */
export async function fillIdentity(
	section: IdentitySection,
	values: IdentityFillValues,
	anchor: HTMLInputElement,
	typed: WeakSet<Element>,
	fetchMore: (slots: IdentitySlot[]) => Promise<IdentityFillValues | null>,
	requested: readonly IdentitySlot[] = section.fields.map((f) => f.slot),
): Promise<IdentityFillReport> {
	cancelIdentityFill();
	const run = generation;
	const ours = pass;
	const live = () => run === generation;
	const passing = () => live() && ours === pass;
	let v = values;
	let current = section;
	const asked = new Set<IdentitySlot>(requested);
	// A field is known by its slot and its place among the section's fields with that slot, so a
	// box the page rebuilds counts as the same field.
	let keys = new Map<FormField, string>();
	const attempts = new Map<string, Attempt>();
	const root: Node = closestAcrossShadow(anchor, "form") ?? anchor.ownerDocument.body;
	let mutated = false;
	const plain = new WeakSet<Element>();
	for (const { el } of section.fields) {
		const shown = shownFor(el);
		if (isInReach(shown) && !isCovered(shown)) plain.add(el);
	}

	const index = (): void => {
		const seen = new Map<IdentitySlot, number>();
		keys = new Map(
			current.fields.map((f) => {
				const n = seen.get(f.slot) ?? 0;
				seen.set(f.slot, n + 1);
				return [f.el, `${f.slot}#${n}`];
			}),
		);
	};
	const attemptOf = (f: IdentityField): Attempt | undefined => attempts.get(keys.get(f.el) ?? "");
	const put = (f: IdentityField): void => {
		const key = keys.get(f.el) ?? "";
		const attempt = attempts.get(key) ?? { writes: 0, failed: false };
		attempts.set(key, attempt);
		if (!writable(f.el, anchor, typed, plain)) return;
		const forms = formsFor(f.slot, f.el, v, contextOf(current, v));
		if (!forms) {
			takeBack(f.el);
			return;
		}
		attempt.failed = !write(f.el, forms);
		if (attempt.failed) takeBack(f.el);
		else attempt.writes++;
	};
	const reread = (): void => {
		mutated = false;
		invalidatePageFields();
		current = sectionOf(getPageFields(), anchor) ?? current;
		index();
	};
	const fetchMissing = async (): Promise<void> => {
		const missing = [...new Set(current.fields.map((f) => f.slot))].filter(
			(slot) => !asked.has(slot),
		);
		if (missing.length === 0) return;
		for (const slot of missing) asked.add(slot);
		const more = await fetchMore(missing).catch(() => null);
		if (more && live()) v = { ...v, ...more };
	};
	const report = (): IdentityFillReport => {
		const notFilled = new Set<IdentitySlot>();
		for (const f of current.fields) {
			const attempt = attemptOf(f);
			if (!attempt || !writable(f.el, anchor, typed, plain)) continue;
			if (attempt.failed || (attempt.writes > 0 && isEmpty(f.el))) notFilled.add(f.slot);
		}
		let written = 0;
		for (const attempt of attempts.values()) if (attempt.writes > 0) written++;
		return { written, notFilled: [...notFilled], cancelled: !live() };
	};

	index();
	// Watched from before the first write: a change handler that rebuilds or reveals fields acts
	// at once, during the first pass.
	const observer = new MutationObserver(() => {
		mutated = true;
	});
	observer.observe(root, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeFilter: REVEALS,
	});
	try {
		// Fields that appeared between the pick and its answer.
		await fetchMissing();
		if (!live()) return report();
		// The country first: changing it often rebuilds the rest of the form.
		const countries = current.fields.filter((f) => f.slot === "country");
		for (const f of countries) put(f);
		if (countries.some((f) => (attemptOf(f)?.writes ?? 0) > 0)) {
			await settle(root);
			if (!live()) return report();
			reread();
			await fetchMissing();
			if (!live()) return report();
		}
		for (const f of current.fields) if (f.slot === "region") put(f);
		for (const f of current.fields) if (!attemptOf(f)) put(f);

		// The second pass: a province list that arrives late, a row shown after the country, a
		// field a change handler emptied or rebuilt. Retries are bounded by the deadline.
		const deadline = Date.now() + SECOND_PASS_MS;
		while (passing() && Date.now() < deadline) {
			await wait(TICK_MS);
			if (!passing()) break;
			const changed = mutated;
			if (changed) {
				reread();
				await fetchMissing();
				if (!passing()) break;
			}
			for (const f of current.fields) {
				const attempt = attemptOf(f);
				const again =
					attempt !== undefined &&
					attempt.writes < MAX_WRITES &&
					(attempt.writes > 0 ? isEmpty(f.el) : changed || !attempt.failed);
				if (!attempt || again) put(f);
			}
		}
	} finally {
		observer.disconnect();
	}
	return report();
}
