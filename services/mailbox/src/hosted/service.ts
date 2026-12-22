// What billing may do to accounts (docs/mailbox-service.md, "The server"), the same over the
// Worker's service binding (src/worker/rpc.ts) and the Node server's internal API (src/node/
// accounts-api.ts). Billing keeps the account id, never the number.

import type { RenewalInput } from "@vault/core/src/sync/mailbox/protocol.ts";
import type { Db } from "../core/app.ts";
import type { BodyStore } from "../core/bodies.ts";
import {
	type AccountCounts,
	type AccountDetail,
	type AccountKey,
	type AccountSummary,
	accountCounts,
	accountDetail,
	accountStanding,
	credit,
	deleteAccount,
	freeze,
	listAccounts,
	openAccount,
	resolveAccount,
	setRenewal,
} from "./accounts.ts";

/** The contract with billing, kept in a private repo that copies this shape: change it only
 * together with billing. */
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

/** The contract over one database, its bodies and the account key. While `moving()` (FROZEN),
 * what changes an account is refused: billing's call fails, and it tries again later. */
export function accountsService(
	db: Db,
	key: () => Promise<AccountKey>,
	bodies: BodyStore,
	now: () => number = Date.now,
	moving: () => boolean = () => false,
): AccountsRpc {
	const writes = <T>(run: () => Promise<T>): Promise<T> =>
		moving() ? Promise.reject(new Error("frozen: the data is moving; try again")) : run();
	return {
		open: () => writes(async () => openAccount(db, await key(), now())),
		resolve: async (number) => resolveAccount(db, await key(), number),
		credit: (accountId, days, op) => writes(() => credit(db, accountId, days, op, now())),
		freeze: (accountId, frozen) => writes(() => freeze(db, accountId, frozen)),
		remove: (accountId) => writes(() => deleteAccount(db, bodies, accountId)),
		status: (accountId) => accountStanding(db, accountId),
		setRenewal: (accountId, renewal) => writes(() => setRenewal(db, accountId, renewal)),
		list: (after, limit = 100) => listAccounts(db, after, limit),
		summary: (accountId) => accountDetail(db, accountId),
		stats: (from, to) => accountCounts(db, from, to, now()),
	};
}
