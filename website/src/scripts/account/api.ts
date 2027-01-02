// The account page's calls: billing's public API (docs/mailbox-service.md) and the
// mailbox's account status. The number travels in request bodies and in the mailbox's header, never
// in a URL.

import {
	type AccountStatusResponse,
	AccountStatusResponseSchema,
	HEADERS,
} from "@vault/core/src/sync/mailbox/protocol.ts";
import { type Challenge, solveChallenge } from "altcha-lib";
// The WebCrypto build: the default one uses node:crypto, which a browser has not got.
import { deriveKey } from "altcha-lib/algorithms/web/pbkdf2";

const BILLING_CODES = [
	"rate_limited",
	"challenge_failed",
	"account_unknown",
	"bad_request",
	"payment_provider",
	"nothing_to_refund",
	"renewal_off",
	"app_store_renews",
	"account_held",
	"code_unknown",
	"try_again",
] as const;

export type AccountErrorCode = (typeof BILLING_CODES)[number] | "network" | "unexpected";

export class AccountError extends Error {
	readonly code: AccountErrorCode;
	constructor(code: AccountErrorCode) {
		super(code);
		this.name = "AccountError";
		this.code = code;
	}
}

/** Where auto-renew stands, as billing says: `pending` is waiting for the card to be saved. */
export type RenewalState = "off" | "pending" | "on" | "retrying" | "needs_card";
export interface RenewalStatus {
	state: RenewalState;
	/** What each renewal buys; absent when it's off. */
	months?: number;
	/** An App Store subscription renews the account (docs/mailbox-app-store.md), so no card does. */
	appStore?: boolean;
}
const RENEWAL_STATES: readonly RenewalState[] = ["off", "pending", "on", "retrying", "needs_card"];

export interface Purchase {
	id: string;
	day: string;
	days: number;
	/** What refunding it now gives back: those days come off, and that much money, in cents. */
	refundDays: number;
	refundAmount: number;
	currency: string;
}

/** A purchase billing still has, refundable or not. Cents; `amount` includes `tax`. */
export interface PastPurchase {
	id: string;
	day: string;
	days: number;
	amount: number;
	tax: number;
	currency: string;
	renewal: boolean;
	refunded: boolean;
}

/** That the account's holder agreed to the mailbox's terms: which version, and the day. */
export interface Agreement {
	version: string;
	day: string;
}

/** What a Monero order would cost: US cents with the tax on top, and about that much in XMR at
 * today's rate, or null when there's no rate. */
export interface MoneroQuote {
	total: number;
	currency: string;
	xmr: string | null;
}

/** Where a Monero buyer lives, for the tax: a country, and a province where one is needed. */
export interface Where {
	country: string;
	province?: string;
}

export interface Refunded {
	days: number;
	amount: number;
	currency: string;
}

const codeOf = (body: unknown): AccountErrorCode => {
	const error = (body as { error?: unknown } | null)?.error;
	return BILLING_CODES.find((code) => code === error) ?? "unexpected";
};

export function accountApi(opts: { billing: string; mailbox: string; fetch?: typeof fetch }) {
	const send = opts.fetch ?? ((input, init) => fetch(input, init));
	async function call(url: string, init?: RequestInit): Promise<unknown> {
		let res: Response;
		try {
			res = await send(url, init);
		} catch {
			throw new AccountError("network");
		}
		const body: unknown = await res.json().catch(() => null);
		if (!res.ok) throw new AccountError(codeOf(body));
		return body;
	}
	const post = (path: string, body: unknown) =>
		call(`${opts.billing}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const field = <T>(body: unknown, key: string, is: (v: unknown) => v is T): T => {
		const value = (body as Record<string, unknown> | null)?.[key];
		if (!is(value)) throw new AccountError("unexpected");
		return value;
	};
	const isString = (v: unknown): v is string => typeof v === "string";
	const isNumber = (v: unknown): v is number => typeof v === "number";

	return {
		challenge: async () => (await call(`${opts.billing}/v1/challenge`)) as Challenge,
		/** `terms` is the version agreed to; without it, the account is asked later. */
		openAccount: async (altcha: string, terms?: string) =>
			field(await post("/v1/accounts", { altcha, terms }), "number", isString),
		agree: async (number: string, terms: string): Promise<void> => {
			await post("/v1/terms/agree", { number, terms });
		},
		/** `renew` saves the card with the purchase, for auto-renew; absent where it isn't offered. */
		checkout: async (number: string, months: number, altcha: string, renew?: boolean) =>
			field(
				await post("/v1/checkout", {
					number,
					months,
					altcha,
					...(renew === undefined ? {} : { renew }),
				}),
				"url",
				isString,
			),
		/** What a Monero order would cost; no account is named. */
		moneroQuote: async (months: number, where: Where, altcha: string): Promise<MoneroQuote> => {
			const body = await post("/v1/monero/quote", { months, ...where, altcha });
			const xmr = (body as Record<string, unknown> | null)?.xmr;
			return {
				total: field(body, "total", isNumber),
				currency: field(body, "currency", isString),
				xmr: typeof xmr === "string" ? xmr : null,
			};
		},
		/** A code from a Monero payment by hand: its days land on the account. */
		redeem: async (number: string, code: string, altcha: string) =>
			field(await post("/v1/redeem", { number, code, altcha }), "days", isNumber),
		purchases: async (
			number: string,
		): Promise<{
			refundable: Purchase[];
			history: PastPurchase[];
			agreement: Agreement | null;
		}> => {
			const body = await post("/v1/purchases", { number });
			return {
				refundable: field(body, "purchases", Array.isArray),
				history: field(body, "history", Array.isArray),
				agreement: (body as { agreement: Agreement | null }).agreement,
			};
		},
		refund: async (number: string, purchase: string): Promise<Refunded> => {
			const body = await post("/v1/refunds", { number, purchase });
			return {
				days: field(body, "days", isNumber),
				amount: field(body, "amount", isNumber),
				currency: field(body, "currency", isString),
			};
		},
		renewal: async (number: string): Promise<RenewalStatus> => {
			const body = (await post("/v1/renewal", { number })) as Record<string, unknown> | null;
			const state = RENEWAL_STATES.find((s) => s === body?.state);
			if (!state) throw new AccountError("unexpected");
			return {
				state,
				...(typeof body?.months === "number" ? { months: body.months } : {}),
				...(body?.appStore === true ? { appStore: true } : {}),
			};
		},
		/** A setup Checkout that saves a card: switching auto-renew on, or another card. */
		startRenewal: async (number: string, months: number) =>
			field(await post("/v1/renewal/start", { number, months }), "url", isString),
		renewalMonths: async (number: string, months: number): Promise<void> => {
			await post("/v1/renewal/months", { number, months });
		},
		stopRenewal: async (number: string): Promise<void> => {
			await post("/v1/renewal/stop", { number });
		},
		deleteAccount: async (number: string): Promise<void> => {
			await post("/v1/accounts/delete", { number });
		},
		status: async (number: string): Promise<AccountStatusResponse> => {
			const parsed = AccountStatusResponseSchema.safeParse(
				await call(`${opts.mailbox}/v1/accounts/status`, {
					headers: { [HEADERS.account]: number },
				}),
			);
			if (!parsed.success) throw new AccountError("unexpected");
			return parsed.data;
		},
	};
}

export type AccountApi = ReturnType<typeof accountApi>;

/** A solved challenge, as billing reads it: base64 of `{ challenge, solution }`. */
export async function solveAltcha(challenge: Challenge): Promise<string> {
	const solution = await solveChallenge({ challenge, deriveKey });
	if (!solution) throw new AccountError("challenge_failed");
	return btoa(JSON.stringify({ challenge, solution }));
}
