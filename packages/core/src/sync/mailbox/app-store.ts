// Subscribing to the hosted mailbox in the iOS app (docs/mailbox-app-store.md). The account comes
// first, so an app killed mid-purchase never leaves someone charged with no number; then billing's
// token, StoreKit's sheet with it, and the signed transaction to billing. A transaction is finished
// only once billing has it, so StoreKit keeps handing back any that didn't arrive, and the app sends
// them again at the next chance.

import type { HttpTransport } from "../../adapters/http";
import { appStoreToken, openAccount, sendTransaction, type TransactionResult } from "./billing";

/** The plans the app sells, in the order shown. Billing knows them by the same ids. */
export const APP_STORE_PLANS = [
	"app.bramble.mobile.mailbox.6months",
	"app.bramble.mobile.mailbox.1year",
] as const;

export interface AppStorePlan {
	id: string;
	/** As the buyer's storefront shows it. */
	displayPrice: string;
	months: number;
}

export interface AppStoreTransaction {
	/** StoreKit's id, for finishing it. */
	id: string;
	/** Signed by Apple: billing checks it. */
	jws: string;
}

/** This Apple Account's subscription: its latest transaction, and where its renewal stands. */
export interface AppStoreSubscription extends AppStoreTransaction {
	/** When the current period ends, and the next renewal is charged. */
	expires: number | null;
	renews: boolean;
	/** Apple couldn't charge the renewal and is trying again. */
	retrying: boolean;
}

export type AppStorePurchase =
	| { status: "purchased"; transaction: AppStoreTransaction }
	| { status: "pending" }
	| { status: "cancelled" };

/** StoreKit, as the iOS app's MailboxStore plugin offers it. */
export interface AppStorePort {
	plans(ids: readonly string[]): Promise<AppStorePlan[]>;
	purchase(productId: string, token: string): Promise<AppStorePurchase>;
	current(ids: readonly string[]): Promise<AppStoreSubscription | null>;
	/** Transactions StoreKit holds until they're finished. */
	unfinished(): Promise<AppStoreTransaction[]>;
	/** Renewals, approvals that came later, and purchases from another device, as they arrive. */
	onTransaction(listener: (tx: AppStoreTransaction) => void): () => void;
	finish(id: string): Promise<void>;
	/** Ask the App Store for this Apple Account's purchases again (Restore). */
	sync(): Promise<void>;
	/** Apple's own sheet, where the subscription is changed or cancelled. */
	manage(): Promise<void>;
}

export interface AppStoreDeps {
	store: AppStorePort;
	http: HttpTransport;
	/** This vault's account number, if it has one. */
	number(): string | null;
	/** Keep a new account's number in the vault. */
	saveNumber(number: string): Promise<void>;
}

/** Billing's answer to a transaction, and the transaction finished unless billing needs this vault
 * to have an account first. A failure to reach billing leaves it for the next try. */
export async function deliver(
	deps: AppStoreDeps,
	tx: AppStoreTransaction,
): Promise<TransactionResult> {
	const result = await sendTransaction(deps.http, tx.jws, deps.number());
	if (result.result !== "no_account") await deps.store.finish(tx.id);
	return result;
}

/** Every transaction StoreKit still holds, to billing. One that fails waits for the next try. */
export async function deliverUnfinished(deps: AppStoreDeps): Promise<boolean> {
	let credited = false;
	for (const tx of await deps.store.unfinished()) {
		try {
			credited = (await deliver(deps, tx)).result === "credited" || credited;
		} catch {
			// StoreKit hands it back next time.
		}
	}
	return credited;
}

async function accountNumber(deps: AppStoreDeps): Promise<string> {
	const held = deps.number();
	if (held) return held;
	const number = await openAccount(deps.http);
	await deps.saveNumber(number);
	return number;
}

export type SubscribeOutcome =
	| { kind: "subscribed"; paidThrough: number }
	/** The Apple Account's subscription pays for an account this vault doesn't hold. */
	| { kind: "other_account" }
	/** Waiting for someone's approval: it arrives later, as a transaction. */
	| { kind: "pending" }
	| { kind: "cancelled" }
	/** Refunded at Apple, or none to restore. */
	| { kind: "none" };

function outcome(result: TransactionResult): SubscribeOutcome {
	switch (result.result) {
		case "credited":
			return { kind: "subscribed", paidThrough: result.paidThrough };
		case "other_account":
			return { kind: "other_account" };
		default:
			return { kind: "none" };
	}
}

/** A subscription this Apple Account already has, handed to billing for this vault. An account is
 * made only when billing says the subscription has none. */
async function claim(deps: AppStoreDeps, tx: AppStoreTransaction): Promise<SubscribeOutcome> {
	let result = await deliver(deps, tx);
	if (result.result === "no_account") {
		await accountNumber(deps);
		result = await deliver(deps, tx);
	}
	return outcome(result);
}

/** Subscribe this vault to a plan: its account (made now if it has none), billing's token, the
 * purchase, and the transaction to billing. With a subscription already on this Apple Account,
 * which Apple allows one of, that one is claimed instead, as Restore would. */
export async function subscribe(deps: AppStoreDeps, planId: string): Promise<SubscribeOutcome> {
	const existing = await deps.store.current(APP_STORE_PLANS);
	if (existing) return claim(deps, existing);
	const number = await accountNumber(deps);
	const bought = await deps.store.purchase(planId, await appStoreToken(deps.http, number));
	if (bought.status !== "purchased") return { kind: bought.status };
	return outcome(await deliver(deps, bought.transaction));
}

/** Restore: this Apple Account's subscription, asked of the App Store again and claimed. */
export async function restore(deps: AppStoreDeps): Promise<SubscribeOutcome> {
	await deps.store.sync();
	const current = await deps.store.current(APP_STORE_PLANS);
	return current ? claim(deps, current) : { kind: "none" };
}
