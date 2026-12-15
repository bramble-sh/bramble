// The apps' calls to billing, the hosted mailbox's payments (docs/mailbox-app-store.md): opening an
// account behind billing's proof of work, the App Store's token and transactions, and deleting the
// account. The number travels in request bodies, never in a URL. On iOS these leave through native
// HTTP, which sends no origin; billing answers that, and browsers only from its website.

import { type Challenge, solveChallenge } from "altcha-lib";
// The WebCrypto build: the default one uses node:crypto.
import { deriveKey } from "altcha-lib/algorithms/web/pbkdf2";
import type { HttpTransport } from "../../adapters/http";

const SANDBOX = import.meta.env?.MODE === "sandbox";

/** Billing, beside the mailbox: the sandbox's with a sandbox build. */
export const BILLING_URL = SANDBOX
	? "https://billing-sandbox.bramble.sh"
	: "https://billing.bramble.sh";

/** What billing answered, when it wasn't what was asked for. */
export class BillingError extends Error {
	constructor(readonly code: string) {
		super(code);
		this.name = "BillingError";
	}
}

async function call(
	http: HttpTransport,
	method: "GET" | "POST",
	path: string,
	body?: unknown,
): Promise<Record<string, unknown>> {
	let res: Awaited<ReturnType<HttpTransport["send"]>>;
	try {
		res = await http.send({
			method,
			url: `${BILLING_URL}${path}`,
			headers: body === undefined ? {} : { "content-type": "application/json" },
			...(body === undefined ? {} : { body: new TextEncoder().encode(JSON.stringify(body)) }),
			timeoutMs: 30_000,
		});
	} catch {
		throw new BillingError("network");
	}
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(new TextDecoder().decode(res.body));
	} catch {
		// Not JSON: a proxy's page, or nothing.
	}
	const answer = (typeof parsed === "object" && parsed ? parsed : {}) as Record<string, unknown>;
	if (!res.ok)
		throw new BillingError(typeof answer.error === "string" ? answer.error : "unexpected");
	return answer;
}

/** A new account, behind billing's proof of work: its number, shown in five groups of five. */
export async function openAccount(http: HttpTransport): Promise<string> {
	const challenge = (await call(http, "GET", "/v1/challenge")) as unknown as Challenge;
	const solution = await solveChallenge({ challenge, deriveKey });
	if (!solution) throw new BillingError("challenge_failed");
	const altcha = btoa(JSON.stringify({ challenge, solution }));
	const { number } = await call(http, "POST", "/v1/accounts", { altcha });
	if (typeof number !== "string") throw new BillingError("unexpected");
	return number;
}

/** A token for the account's next App Store purchase, which StoreKit carries on it. */
export async function appStoreToken(http: HttpTransport, number: string): Promise<string> {
	const { token } = await call(http, "POST", "/v1/app-store/token", { number });
	if (typeof token !== "string") throw new BillingError("unexpected");
	return token;
}

/** Billing's answer to a signed App Store transaction: credited (to this account), another
 * account's subscription, waiting for this vault to have an account, or refunded at Apple. */
export type TransactionResult =
	| { result: "credited"; paidThrough: number }
	| { result: "other_account" }
	| { result: "no_account" }
	| { result: "revoked" };

/** Hand billing a signed transaction, with this vault's account number if it has one. */
export async function sendTransaction(
	http: HttpTransport,
	jws: string,
	number: string | null,
): Promise<TransactionResult> {
	const answer = await call(http, "POST", "/v1/app-store/transactions", {
		transaction: jws,
		...(number ? { number } : {}),
	});
	switch (answer.result) {
		case "credited":
			return {
				result: "credited",
				paidThrough: typeof answer.paidThrough === "number" ? answer.paidThrough : 0,
			};
		case "other_account":
		case "no_account":
		case "revoked":
			return { result: answer.result };
		default:
			throw new BillingError("unexpected");
	}
}

/** Delete the account, its mailboxes and all they hold, for good. */
export async function deleteAccount(http: HttpTransport, number: string): Promise<void> {
	await call(http, "POST", "/v1/accounts/delete", { number });
}
