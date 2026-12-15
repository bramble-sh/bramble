// The one narrow call billing has into accounts (docs/mailbox-service.md, "The server"), over a
// service binding: open an account, find one by its number, add or remove paid time, freeze or
// unfreeze, delete it, and for auto-renew read its paid time and keep its state. For support and
// counts it can also page through accounts (ids and dates), read one with its storage use, and
// count them. Billing keeps the account id, never the number, and this Worker never sees payment data.

import { WorkerEntrypoint } from "cloudflare:workers";
import type { RenewalInput } from "@vault/core/src/sync/mailbox/protocol.ts";
import { drizzle } from "drizzle-orm/d1";
import { rootMessage } from "../core/errors.ts";
import * as schema from "../core/schema.ts";
import {
	type AccountCounts,
	type AccountDetail,
	type AccountSummary,
	accountCounts,
	accountDetail,
	accountKey,
	accountStanding,
	credit,
	deleteAccount,
	freeze,
	listAccounts,
	openAccount,
	resolveAccount,
	setRenewal,
} from "./accounts.ts";
import { r2Bodies } from "./r2-bodies.ts";

/** An error crossing to billing as its innermost message alone: Drizzle's quotes the query's values,
 * which hold account ids and key hashes, and billing logs what it gets. */
async function flat<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw new Error(rootMessage(err));
	}
}

/** The contract with billing, a separate Worker kept in a private repo that copies this shape:
 * change it only together with billing. */
export interface AccountsRpc {
	open(): Promise<{ number: string; accountId: string }>;
	resolve(number: string): Promise<string | null>;
	/** Once per `op`, however often it's asked: billing names the payment, refund or dispute. */
	credit(
		accountId: string,
		days: number,
		op: string,
	): Promise<{ paidThrough: number; applied: boolean }>;
	freeze(accountId: string, frozen: boolean): Promise<void>;
	/** The account and everything stored under it, for good. Asking again is not an error. */
	remove(accountId: string): Promise<void>;
	/** What auto-renew charges against, or null for no such account. */
	status(accountId: string): Promise<{ paidThrough: number; frozen: boolean } | null>;
	/** Auto-renew's state for the apps to show (`Renewal`), or null when it's off. */
	setRenewal(accountId: string, renewal: RenewalInput | null): Promise<void>;
	/** Accounts oldest first, up to 100 a page, from the `next` the page before returned. */
	list(
		after?: string,
		limit?: number,
	): Promise<{ accounts: AccountSummary[]; next: string | null }>;
	/** One account as `list` shows it, with what it holds and how many mailboxes it pays for; null
	 * for no such account. */
	summary(accountId: string): Promise<AccountDetail | null>;
	/** Counts only, no ids: totals now, and accounts opened or first paid for in [from, to). */
	stats(from: number, to: number): Promise<AccountCounts>;
}

// Outside the class: anything on its prototype, a private getter included, is callable over RPC.
const database = (env: Env) => drizzle(env.DB, { schema });

export class Accounts extends WorkerEntrypoint<Env> implements AccountsRpc {
	open(): Promise<{ number: string; accountId: string }> {
		return flat(async () =>
			openAccount(database(this.env), await accountKey(this.env.ACCOUNT_KEY), Date.now()),
		);
	}

	resolve(number: string): Promise<string | null> {
		return flat(async () =>
			resolveAccount(database(this.env), await accountKey(this.env.ACCOUNT_KEY), number),
		);
	}

	credit(
		accountId: string,
		days: number,
		op: string,
	): Promise<{ paidThrough: number; applied: boolean }> {
		return flat(() => credit(database(this.env), accountId, days, op, Date.now()));
	}

	freeze(accountId: string, frozen: boolean): Promise<void> {
		return flat(() => freeze(database(this.env), accountId, frozen));
	}

	remove(accountId: string): Promise<void> {
		return flat(() => deleteAccount(database(this.env), r2Bodies(this.env.BODIES), accountId));
	}

	status(accountId: string): Promise<{ paidThrough: number; frozen: boolean } | null> {
		return flat(() => accountStanding(database(this.env), accountId));
	}

	setRenewal(accountId: string, renewal: RenewalInput | null): Promise<void> {
		return flat(() => setRenewal(database(this.env), accountId, renewal));
	}

	list(after?: string, limit = 100): Promise<{ accounts: AccountSummary[]; next: string | null }> {
		return flat(() => listAccounts(database(this.env), after, limit));
	}

	summary(accountId: string): Promise<AccountDetail | null> {
		return flat(() => accountDetail(database(this.env), accountId));
	}

	stats(from: number, to: number): Promise<AccountCounts> {
		return flat(() => accountCounts(database(this.env), from, to, Date.now()));
	}
}
