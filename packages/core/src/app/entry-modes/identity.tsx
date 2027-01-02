import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { IdCard } from "lucide-react";
import { useMemo, useRef } from "react";
import { useFormContext } from "react-hook-form";
import type { IdentityEntryData } from "../../hooks/useVault";
import { formatAddress } from "../../identity/address-format";
import { COUNTRIES, countryByCode } from "../../identity/countries";
import { fullName } from "../../identity/names";
import { type Region, regionEntry, regionList } from "../../identity/regions";
import { NotesField } from "../components/ui/notes-field";
import { SelectField } from "../components/ui/select-field";
import { TextArea } from "../components/ui/text-area";
import { TextField } from "../components/ui/text-field";
import { DetailField, DetailNotes, DetailValue } from "./DetailField";
import { NameRow } from "./icon";
import type { EntryDetailBodyProps, EntryMode } from "./types";

interface IdentityFormValues {
	name: string;
	title: string;
	first: string;
	middle: string;
	last: string;
	email: string;
	phone: string;
	company: string;
	country: string;
	street: string;
	city: string;
	region: string;
	postalCode: string;
	birthday: string;
	notes: string;
}

/** The region the device's language names, for a new identity's country. Read locally only. */
function deviceCountry(): string {
	try {
		const region = new Intl.Locale(globalThis.navigator?.language ?? "").region;
		return region && countryByCode(region) ? region : "";
	} catch {
		return "";
	}
}

function regionLabel(country: string): string {
	switch (country) {
		case "CA":
			return i18n._(msg`Province`);
		case "US":
		case "AU":
			return i18n._(msg`State`);
		case "GB":
		case "IE":
			return i18n._(msg`County`);
		default:
			return i18n._(msg`Region`);
	}
}

function postalLabel(country: string): string {
	switch (country) {
		case "US":
			return i18n._(msg`ZIP code`);
		case "GB":
		case "IE":
		case "AU":
			return i18n._(msg`Postcode`);
		default:
			return i18n._(msg`Postal code`);
	}
}

function countryName(code: string, locale: string): string {
	try {
		return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code;
	} catch {
		return code;
	}
}

/**
 * A country's provinces or states as a dropdown's choices. The stored value stands for its own
 * entry, so "ON" shows as Ontario and a save that doesn't touch it keeps "ON"; a value the list
 * doesn't have (an import's, or a state from before the country changed) is a choice of its own.
 * A dropdown rather than suggestions on a text box: a browser shows a datalist's suggestions
 * nowhere in an extension's popup.
 */
function regionChoices(
	regions: readonly Region[],
	stored: string,
	country: string,
): { value: string; label: string }[] {
	const own = stored.trim() ? regionEntry(stored, country) : undefined;
	const choices = regions.map((r) => ({
		value: own?.code === r.code ? stored : r.name,
		label: r.name,
	}));
	return stored.trim() && !own ? [{ value: stored, label: stored }, ...choices] : choices;
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** Blank means absent; anything else is kept, trimmed. */
const opt = (value: string | undefined) => value?.trim() || undefined;

function IdentityFields() {
	const {
		register,
		watch,
		formState: { errors },
	} = useFormContext<IdentityFormValues>();
	const { t, i18n: lingui } = useLingui();
	const country = watch("country") ?? "";
	const region = watch("region") ?? "";
	const regions = regionList(country);
	const countries = useMemo(
		() =>
			COUNTRIES.map((c) => ({ code: c.alpha2, name: countryName(c.alpha2, lingui.locale) })).sort(
				(a, b) => a.name.localeCompare(b.name, lingui.locale),
			),
		[lingui.locale],
	);
	const birthdayBox = useRef<HTMLInputElement>(null);
	const birthday = register("birthday", {
		// Half a date reads as empty, and would save as none.
		validate: () => !birthdayBox.current?.validity?.badInput || t`Enter the day, month and year`,
	});
	// A country an import couldn't resolve stays selectable as written, so a save keeps it.
	const unresolved = country && !countryByCode(country) ? country : "";

	return (
		<>
			<NameRow>
				<TextField label={t`Name`} type="text" autoComplete="off" {...register("name")} />
			</NameRow>
			<div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3">
				<TextField label={t`Title`} type="text" autoComplete="off" {...register("title")} />
				<TextField label={t`First name`} type="text" autoComplete="off" {...register("first")} />
			</div>
			<div className="grid grid-cols-2 gap-3">
				<TextField label={t`Middle name`} type="text" autoComplete="off" {...register("middle")} />
				<TextField label={t`Last name`} type="text" autoComplete="off" {...register("last")} />
			</div>
			<TextField
				label={t`Email`}
				type="email"
				autoComplete="off"
				error={errors.email?.message}
				{...register("email", {
					validate: (v) =>
						!v?.trim() || EMAIL.test(v.trim()) || t`Enter an email, like name@example.com`,
				})}
			/>
			<TextField label={t`Phone`} type="tel" autoComplete="off" {...register("phone")} />
			<TextField label={t`Company`} type="text" autoComplete="off" {...register("company")} />
			<SelectField label={t`Country or region`} {...register("country")}>
				<option value="">{t`None`}</option>
				{unresolved && <option value={unresolved}>{unresolved}</option>}
				{countries.map((c) => (
					<option key={c.code} value={c.code}>
						{c.name}
					</option>
				))}
			</SelectField>
			<TextArea label={t`Street address`} rows={2} autoGrow {...register("street")} />
			<TextField label={t`City`} type="text" autoComplete="off" {...register("city")} />
			<div className="grid grid-cols-2 gap-3">
				{regions ? (
					<SelectField label={regionLabel(country)} {...register("region")}>
						<option value="">{t`None`}</option>
						{regionChoices(regions, region, country).map((choice) => (
							<option key={choice.value} value={choice.value}>
								{choice.label}
							</option>
						))}
					</SelectField>
				) : (
					<TextField
						label={regionLabel(country)}
						type="text"
						autoComplete="off"
						{...register("region")}
					/>
				)}
				<TextField
					label={postalLabel(country)}
					type="text"
					autoComplete="off"
					{...register("postalCode")}
				/>
			</div>
			<TextField
				label={t`Birthday`}
				type="date"
				autoComplete="off"
				error={errors.birthday?.message}
				{...birthday}
				ref={(el) => {
					birthday.ref(el);
					birthdayBox.current = el;
				}}
			/>
			<NotesField label={t`Notes (optional)`} rows={2} autoGrow {...register("notes")} />
		</>
	);
}

function formatBirthday(value: string, locale: string): string {
	const [y, m, d] = value.split("-").map(Number);
	if (!y || !m || !d) return value;
	try {
		return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(
			new Date(Date.UTC(y, m - 1, d)),
		);
	} catch {
		return value;
	}
}

function IdentityDetail({ entry, copied, copy }: EntryDetailBodyProps) {
	const identity = entry as IdentityEntryData & { id: string };
	const { t, i18n: lingui } = useLingui();
	const name = fullName(identity.person);
	const address = formatAddress(identity.address, lingui.locale);

	const field = (label: string, copyName: string, value: string | undefined) =>
		value ? (
			<DetailField
				label={label}
				copied={copied}
				copyName={copyName}
				onCopy={() => copy(copyName, value)}
			>
				<DetailValue>{value}</DetailValue>
			</DetailField>
		) : null;

	return (
		<>
			{field(t`Name`, "name", [identity.person?.title, name].filter(Boolean).join(" "))}
			{field(t`Email`, "email", identity.email)}
			{field(t`Phone`, "phone", identity.phone)}
			{field(t`Company`, "company", identity.company)}
			{address.length > 0 && (
				<DetailField
					label={t`Address`}
					copied={copied}
					copyName="address"
					onCopy={() => copy("address", address.join("\n"))}
				>
					<span className="block text-sm whitespace-pre-line">{address.join("\n")}</span>
				</DetailField>
			)}
			{field(
				t`Birthday`,
				"birthday",
				identity.birthday && formatBirthday(identity.birthday, lingui.locale),
			)}
			{identity.notes && (
				<DetailNotes label={t`Notes`} value={identity.notes} copied={copied} copy={copy} />
			)}
		</>
	);
}

/** "AL" for Ada Lovelace; undefined when there's no name to take them from. */
function initialsOf(identity: IdentityEntryData): string | undefined {
	const first = identity.person?.first?.trim() ?? "";
	const last = identity.person?.last?.trim() ?? "";
	const letters = [...first]
		.slice(0, 1)
		.concat([...last].slice(0, 1))
		.join("");
	return letters ? letters.toUpperCase() : undefined;
}

/** EntryMode for identities: who you are when a form asks. See docs/identities.md. */
export const identityMode: EntryMode = {
	type: "identity",
	get label() {
		return i18n._(msg`Identity`);
	},
	get description() {
		return i18n._(msg`Name, address, phone and email`);
	},
	icon: IdCard,

	emptyForm: () => ({
		name: "",
		title: "",
		first: "",
		middle: "",
		last: "",
		email: "",
		phone: "",
		company: "",
		country: deviceCountry(),
		street: "",
		city: "",
		region: "",
		postalCode: "",
		birthday: "",
		notes: "",
	}),

	toForm: (entry) => {
		const identity = entry as IdentityEntryData;
		return {
			name: identity.name,
			title: identity.person?.title ?? "",
			first: identity.person?.first ?? "",
			middle: identity.person?.middle ?? "",
			last: identity.person?.last ?? "",
			email: identity.email ?? "",
			phone: identity.phone ?? "",
			company: identity.company ?? "",
			country: identity.address?.country ?? "",
			street: identity.address?.street ?? "",
			city: identity.address?.city ?? "",
			region: identity.address?.region ?? "",
			postalCode: identity.address?.postalCode ?? "",
			birthday: identity.birthday ?? "",
			notes: identity.notes ?? "",
		};
	},

	// Every subfield is named, undefined when blank, so an edit can clear one (merge-edit.ts).
	toEntry: (values) => {
		const v = values as IdentityFormValues;
		return {
			type: "identity",
			name: v.name,
			person: {
				title: opt(v.title),
				first: opt(v.first),
				middle: opt(v.middle),
				last: opt(v.last),
			},
			email: opt(v.email),
			phone: opt(v.phone),
			company: opt(v.company),
			address: {
				street: opt(v.street),
				city: opt(v.city),
				region: opt(v.region),
				postalCode: opt(v.postalCode),
				country: opt(v.country),
			},
			birthday: opt(v.birthday),
			notes: v.notes || undefined,
		};
	},

	Fields: IdentityFields,
	Detail: IdentityDetail,

	detailSubtitle: (entry) => {
		const identity = entry as IdentityEntryData;
		return fullName(identity.person) || identity.email || undefined;
	},

	row: (entry) => {
		const identity = entry as IdentityEntryData & { id: string };
		const name = fullName(identity.person);
		const city = identity.address?.city?.trim();
		const address = formatAddress(identity.address, i18n.locale);
		const secondary =
			[name, city].filter(Boolean).join(" · ") || identity.email || i18n._(msg`Identity`);
		return {
			icon: IdCard,
			initials: initialsOf(identity),
			secondary,
			copyItems: [
				...(name ? [{ label: i18n._(msg`name`), value: name }] : []),
				...(identity.email ? [{ label: i18n._(msg`email`), value: identity.email }] : []),
				...(identity.phone ? [{ label: i18n._(msg`phone`), value: identity.phone }] : []),
				...(address.length > 0 ? [{ label: i18n._(msg`address`), value: address.join("\n") }] : []),
			],
		};
	},

	searchText: (entry) => {
		const identity = entry as IdentityEntryData;
		const a = identity.address;
		const country = a?.country;
		const countryNames =
			country && countryByCode(country)
				? [countryName(country, "en"), countryName(country, i18n.locale)]
				: [country];
		return [
			fullName(identity.person),
			identity.email,
			identity.phone?.replace(/\D/g, ""),
			identity.company,
			a?.street,
			a?.city,
			a?.region,
			a?.postalCode,
			...countryNames,
		]
			.filter(Boolean)
			.join(" ")
			.toLowerCase();
	},
};
