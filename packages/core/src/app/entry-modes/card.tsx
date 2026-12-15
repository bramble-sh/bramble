import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { CreditCard, Eye, EyeOff } from "lucide-react";
import { useFormContext } from "react-hook-form";
import { cardSite } from "../../entry-icons/builtin";
import type { CardEntryData } from "../../hooks/useVault";
import {
	CARD_NUMBER_MAX_INPUT,
	cardBrand,
	cardCvvIssue,
	cardDigits,
	cardExpMonthIssue,
	cardExpYearIssue,
	cardNumberIssue,
	cardNumberToCopy,
	formatCardNumber,
} from "../../util/card";
import { Button } from "../components/ui/button";
import { FieldAction } from "../components/ui/field-action";
import { NotesField } from "../components/ui/notes-field";
import { TextField } from "../components/ui/text-field";
import { useRevealState } from "../hooks/useRevealState";
import { DetailField, DetailNotes, DetailValue } from "./DetailField";
import { NameRow } from "./icon";
import type { EntryDetailBodyProps, EntryMode } from "./types";

interface CardFormValues {
	name: string;
	cardholderName: string;
	number: string;
	expMonth: string;
	expYear: string;
	cvv: string;
	notes: string;
	/** Carried through the form, not edited: the brand it was saved with, and the number then. */
	brand: string;
	savedNumber: string;
}

function lastFour(number: string): string {
	return number.replace(/\D/g, "").slice(-4);
}

/** "Visa •••• 1234", or just the last four when the brand is unknown. */
function cardSubtitle(card: CardEntryData): string {
	const last4 = lastFour(card.number);
	const brand = card.brand ?? cardBrand(card.number);
	const tail = last4 ? `•••• ${last4}` : "";
	return [brand, tail].filter(Boolean).join(" ");
}

/** "04 / 2030". Shared so the detail view and the list's copy menu agree. */
function cardExpiry(card: CardEntryData): string {
	return [card.expMonth, card.expYear].filter(Boolean).join(" / ");
}

function CardFields() {
	const {
		register,
		formState: { errors },
	} = useFormContext<CardFormValues>();
	const { t } = useLingui();
	const [showNumber, setShowNumber] = useRevealState(false);
	const [showCvv, setShowCvv] = useRevealState(false);

	/** Localizes a schema issue. An empty number is allowed; only a filled one must be valid. */
	const validateNumber = (value: string): string | true => {
		switch (cardNumberIssue(value ?? "")) {
			case "non-digit":
				return t`Use only digits, spaces or dashes.`;
			case "length":
				return t`A card number is 12 to 19 digits.`;
			case "brand-length":
				return t`That isn't the right number of digits for this type of card.`;
			case "checksum":
				return t`Check the digits; that isn't a valid card number.`;
			default:
				return true;
		}
	};

	const validateMonth = (value: string): string | true => {
		switch (cardExpMonthIssue(value ?? "")) {
			case "non-digit":
				return t`Use digits only.`;
			case "range":
				return t`Months run from 1 to 12.`;
			default:
				return true;
		}
	};

	const validateYear = (value: string): string | true => {
		switch (cardExpYearIssue(value ?? "")) {
			case "non-digit":
				return t`Use digits only.`;
			case "length":
				return t`Write the year as YY or YYYY.`;
			case "range":
				return t`That year is outside the range cards use.`;
			default:
				return true;
		}
	};

	const validateCvv = (value: string): string | true => {
		switch (cardCvvIssue(value ?? "")) {
			case "non-digit":
				return t`Use digits only.`;
			case "length":
				return t`A security code is 3 or 4 digits.`;
			default:
				return true;
		}
	};

	return (
		<>
			<NameRow>
				<TextField label={t`Name`} type="text" autoComplete="off" {...register("name")} />
			</NameRow>
			<TextField
				label={t`Cardholder name`}
				type="text"
				autoComplete="off"
				{...register("cardholderName")}
			/>
			<TextField
				label={t`Card number`}
				type={showNumber ? "text" : "password"}
				inputMode="numeric"
				autoComplete="off"
				className="font-mono"
				error={errors.number?.message as string | undefined}
				maxLength={CARD_NUMBER_MAX_INPUT}
				endAdornment={
					<FieldAction
						onClick={() => setShowNumber((v) => !v)}
						aria-label={showNumber ? t`Hide card number` : t`Show card number`}
					>
						{showNumber ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
					</FieldAction>
				}
				{...register("number", { validate: validateNumber })}
			/>

			<div className="grid grid-cols-3 gap-3">
				<TextField
					label={t`Month (MM)`}
					type="text"
					inputMode="numeric"
					autoComplete="off"
					maxLength={2}
					error={errors.expMonth?.message as string | undefined}
					{...register("expMonth", { validate: validateMonth })}
				/>
				<TextField
					label={t`Year (YY)`}
					type="text"
					inputMode="numeric"
					autoComplete="off"
					maxLength={4}
					error={errors.expYear?.message as string | undefined}
					{...register("expYear", { validate: validateYear })}
				/>
				<TextField
					label={t`CVV`}
					type={showCvv ? "text" : "password"}
					inputMode="numeric"
					autoComplete="off"
					maxLength={4}
					error={errors.cvv?.message as string | undefined}
					endAdornment={
						<FieldAction
							onClick={() => setShowCvv((v) => !v)}
							aria-label={showCvv ? t`Hide CVV` : t`Show CVV`}
						>
							{showCvv ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
						</FieldAction>
					}
					{...register("cvv", { validate: validateCvv })}
				/>
			</div>

			<NotesField label={t`Notes (optional)`} rows={2} autoGrow {...register("notes")} />
		</>
	);
}

function CardDetail({ entry, copied, copy }: EntryDetailBodyProps) {
	const card = entry as CardEntryData & { id: string };
	const { t } = useLingui();
	const [showNumber, setShowNumber] = useRevealState(false);
	const [showCvv, setShowCvv] = useRevealState(false);
	const expiry = cardExpiry(card);

	return (
		<>
			<DetailField
				label={t`Cardholder name`}
				copied={copied}
				copyName="cardholder name"
				onCopy={() => copy("cardholder name", card.cardholderName)}
			>
				<DetailValue>{card.cardholderName || "-"}</DetailValue>
			</DetailField>

			<DetailField
				label={t`Card number`}
				copied={copied}
				copyName="card number"
				onCopy={() => copy("card number", cardNumberToCopy(card.number))}
				extraAction={
					<Button
						variant="ghost"
						size="none"
						onClick={() => setShowNumber((v) => !v)}
						className="p-1.5"
						aria-label={showNumber ? t`Hide card number` : t`Show card number`}
					>
						{showNumber ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
					</Button>
				}
			>
				<DetailValue mono wrap={showNumber}>
					{showNumber ? formatCardNumber(card.number) : `•••• ${lastFour(card.number)}`}
				</DetailValue>
			</DetailField>

			<div className="grid grid-cols-2 gap-3">
				<DetailField
					label={t`Expires`}
					copied={copied}
					copyName="expiry"
					onCopy={() => copy("expiry", expiry)}
				>
					<DetailValue mono>{expiry || "-"}</DetailValue>
				</DetailField>

				<DetailField
					label={t`CVV`}
					copied={copied}
					copyName="CVV"
					onCopy={() => copy("CVV", card.cvv)}
					extraAction={
						<Button
							variant="ghost"
							size="none"
							onClick={() => setShowCvv((v) => !v)}
							className="p-1.5"
							aria-label={showCvv ? t`Hide CVV` : t`Show CVV`}
						>
							{showCvv ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
						</Button>
					}
				>
					<DetailValue mono wrap={showCvv}>
						{showCvv ? card.cvv : "•".repeat(card.cvv.length)}
					</DetailValue>
				</DetailField>
			</div>

			{card.notes && (
				<DetailNotes label={t`Notes`} value={card.notes} copied={copied} copy={copy} />
			)}
		</>
	);
}

/** EntryMode for payment cards. */
export const cardMode: EntryMode = {
	type: "card",
	get label() {
		return i18n._(msg`Payment card`);
	},
	get description() {
		return i18n._(msg`Credit or debit card`);
	},
	icon: CreditCard,

	emptyForm: () => ({
		name: "",
		cardholderName: "",
		number: "",
		expMonth: "",
		expYear: "",
		cvv: "",
		notes: "",
		brand: "",
		savedNumber: "",
	}),

	toForm: (entry) => {
		const card = entry as CardEntryData;
		return {
			name: card.name,
			cardholderName: card.cardholderName,
			number: card.number,
			expMonth: card.expMonth,
			expYear: card.expYear,
			cvv: card.cvv,
			notes: card.notes ?? "",
			brand: card.brand ?? "",
			savedNumber: card.number,
		};
	},

	toEntry: (values) => {
		const v = values as CardFormValues;
		// A saved brand can name what the number can't (an imported Interac or girocard card), so it
		// stays until the number changes.
		const sameNumber = cardDigits(v.number) === cardDigits(v.savedNumber ?? "");
		return {
			type: "card",
			name: v.name,
			cardholderName: v.cardholderName,
			number: v.number,
			brand: (sameNumber && v.brand) || cardBrand(v.number),
			expMonth: v.expMonth,
			expYear: v.expYear,
			cvv: v.cvv,
			notes: v.notes || undefined,
		};
	},

	Fields: CardFields,
	Detail: CardDetail,

	detailSubtitle: (entry) => cardSubtitle(entry as CardEntryData) || undefined,

	row: (entry) => {
		const card = entry as CardEntryData & { id: string };
		return {
			icon: CreditCard,
			site: cardSite(card),
			secondary: cardSubtitle(card) || i18n._(msg`Payment card`),
			// Each is omitted when empty rather than offering a row that copies nothing.
			copyItems: [
				...(card.number
					? [{ label: i18n._(msg`card number`), value: cardNumberToCopy(card.number) }]
					: []),
				...(cardExpiry(card) ? [{ label: i18n._(msg`expiry`), value: cardExpiry(card) }] : []),
				...(card.cvv ? [{ label: i18n._(msg`CVV`), value: card.cvv }] : []),
			],
		};
	},

	searchText: (entry) => {
		const card = entry as CardEntryData;
		const brand = card.brand ?? cardBrand(card.number) ?? "";
		return `${card.cardholderName} ${brand} ${lastFour(card.number)}`.toLowerCase();
	},
};
