// The one narrow call billing has into accounts (docs/mailbox-service.md, "The server"), over a
// service binding: the contract in src/hosted/service.ts, here as Worker RPC. This Worker never
// sees payment data.

import { WorkerEntrypoint } from "cloudflare:workers";
import type { RenewalInput } from "@vault/core/src/sync/mailbox/protocol.ts";
import { drizzle } from "drizzle-orm/d1";
import { rootMessage } from "../core/errors.ts";
import * as schema from "../core/schema.ts";
import type { AccountCounts, AccountDetail, AccountSummary } from "../hosted/accounts.ts";
import { accountKey } from "../hosted/accounts.ts";
import { type AccountsRpc, accountsService } from "../hosted/service.ts";
import { r2Bodies } from "./r2-bodies.ts";

export type { AccountsRpc };

/** An error crossing to billing as its innermost message alone: Drizzle's quotes the query's values,
 * which hold account ids and key hashes, and billing logs what it gets. */
async function flat<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw new Error(rootMessage(err));
	}
}

// Outside the class: anything on its prototype, a private getter included, is callable over RPC.
const service = (env: Env) =>
	accountsService(
		drizzle(env.DB, { schema }),
		() => accountKey(env.ACCOUNT_KEY),
		r2Bodies(env.BODIES),
		Date.now,
		() => env.FROZEN === "1",
	);

export class Accounts extends WorkerEntrypoint<Env> implements AccountsRpc {
	open(): Promise<{ number: string; accountId: string }> {
		return flat(() => service(this.env).open());
	}

	resolve(number: string): Promise<string | null> {
		return flat(() => service(this.env).resolve(number));
	}

	credit(
		accountId: string,
		days: number,
		op: string,
	): Promise<{ paidThrough: number; applied: boolean }> {
		return flat(() => service(this.env).credit(accountId, days, op));
	}

	freeze(accountId: string, frozen: boolean): Promise<void> {
		return flat(() => service(this.env).freeze(accountId, frozen));
	}

	remove(accountId: string): Promise<void> {
		return flat(() => service(this.env).remove(accountId));
	}

	status(accountId: string): Promise<{ paidThrough: number; frozen: boolean } | null> {
		return flat(() => service(this.env).status(accountId));
	}

	setRenewal(accountId: string, renewal: RenewalInput | null): Promise<void> {
		return flat(() => service(this.env).setRenewal(accountId, renewal));
	}

	list(after?: string, limit = 100): Promise<{ accounts: AccountSummary[]; next: string | null }> {
		return flat(() => service(this.env).list(after, limit));
	}

	summary(accountId: string): Promise<AccountDetail | null> {
		return flat(() => service(this.env).summary(accountId));
	}

	stats(from: number, to: number): Promise<AccountCounts> {
		return flat(() => service(this.env).stats(from, to));
	}
}
