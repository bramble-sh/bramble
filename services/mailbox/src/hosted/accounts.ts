// Hosted accounts (docs/mailbox-service.md, "The account number", "Entitlement"). A number is a
// bearer secret: 25 random digits, shown in groups of 5, stored only as a keyed hash. Billing never
// keeps the number either; it holds the account id these functions hand back.

import {
	ACCOUNT_DIGITS,
	type AccountStatusResponse,
	formatAccountNumber,
	parseAccountNumber,
	type RenewalInput,
	RenewalSchema,
} from "@vault/core/src/sync/mailbox/protocol.ts";
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Db } from "../core/app.ts";
import type { BodyStore } from "../core/bodies.ts";
import { deleteMailbox } from "../core/cleanup.ts";
import { heldBytes } from "../core/quota.ts";
import type * as schema from "../core/schema.ts";
import { accountCredits, accounts, mailboxes } from "../core/schema.ts";
import { DAY_MS } from "../core/time.ts";
import { limitedAddress } from "./address.ts";

/** The account key, typed from WebCrypto itself: Node and Workers both have it, under different
 * global type names. */
export type AccountKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const hex = (bytes: ArrayBuffer) =>
	Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const base64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

/** The HMAC key a number's stored hash is made with, from the ACCOUNT_KEY secret. */
export function accountKey(secret: string): Promise<AccountKey> {
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
}

/** Uniform random digits: bytes of 250 and above are drawn again, so no digit is likelier. */
function randomDigits(n: number): string {
	let out = "";
	while (out.length < n) {
		for (const byte of crypto.getRandomValues(new Uint8Array(n))) {
			if (byte < 250 && out.length < n) out += String(byte % 10);
		}
	}
	return out;
}

async function keyHash(key: AccountKey, digits: string): Promise<string> {
	return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(digits)));
}

/** An address as the rate limiter keys it: an IPv6 one as its /64, and keyed-hashed, so no address
 * leaves the Worker. */
export async function addressHash(key: AccountKey, address: string): Promise<string> {
	return keyHash(key, `address:${limitedAddress(address)}`);
}

/** A new account, collect-only until credited. The number is returned once and never stored. */
export async function openAccount(
	db: Db,
	key: AccountKey,
	now: number,
): Promise<{ number: string; accountId: string }> {
	const digits = randomDigits(ACCOUNT_DIGITS);
	const accountId = base64url(crypto.getRandomValues(new Uint8Array(16)));
	await db.insert(accounts).values({
		id: accountId,
		keyHash: await keyHash(key, digits),
		paidThrough: 0,
		frozen: false,
		createdAt: now,
	});
	return { number: formatAccountNumber(digits), accountId };
}

/** The account a number names, however it is spaced or dashed; null for none. Looked up by its
 * hash through the unique index, so no secret is compared in code. */
export async function resolveAccount(
	db: Db,
	key: AccountKey,
	input: string,
): Promise<string | null> {
	const parsed = parseAccountNumber(input);
	if (!parsed) return null;
	const digits = parsed.replace(/ /g, "");
	const row = await db
		.select({ id: accounts.id })
		.from(accounts)
		.where(eq(accounts.keyHash, await keyHash(key, digits)))
		.get();
	return row?.id ?? null;
}

/** A century: past any purchase, and far from a date the apps couldn't read. */
const MAX_CREDIT_DAYS = 36_500;

/** Add paid days, from the later of now and paid-through, once per `op`: a repeated op adds
 * nothing and says so. Negative days remove time, never further back than now. */
export async function credit(
	db: Db,
	accountId: string,
	days: number,
	op: string,
	now: number,
): Promise<{ paidThrough: number; applied: boolean }> {
	if (!Number.isSafeInteger(days)) throw new Error("credit takes whole days");
	if (Math.abs(days) > MAX_CREDIT_DAYS) throw new Error("credit takes at most a century");
	const ms = days * DAY_MS;
	// One statement, so two payments landing at once can't read the same value and lose one.
	const paidThrough =
		days >= 0
			? sql`max(${now}, ${accounts.paidThrough}) + ${ms}`
			: sql`max(${now}, ${accounts.paidThrough} + ${ms})`;
	// Together, as one transaction (D1's batch, or a SQLite transaction on the Node server): the op
	// is recorded with this call's token, and the time moves only where the record carries it, so a
	// repeat of the op moves nothing.
	const token = base64url(crypto.getRandomValues(new Uint8Array(16)));
	const record = db
		.insert(accountCredits)
		.values({ op, accountId, days, token, at: now })
		.onConflictDoNothing();
	const move = db
		.update(accounts)
		.set({
			paidThrough,
			// A purchase ends "auto-renew stopped": it's news only until time is bought again.
			...(days > 0
				? {
						renewal: sql`case when json_extract(${accounts.renewal}, '$.state') = 'stopped' then null else ${accounts.renewal} end`,
					}
				: {}),
		})
		.where(
			and(
				eq(accounts.id, accountId),
				sql`(select ${accountCredits.token} from ${accountCredits} where ${accountCredits.op} = ${op}) = ${token}`,
			),
		)
		.returning({ paidThrough: accounts.paidThrough });
	const d1 = db as unknown as Partial<DrizzleD1Database<typeof schema>>;
	const moved: { paidThrough: number }[] = d1.batch
		? (await d1.batch([record, move] as never))[1]
		: // better-sqlite3 runs a transaction synchronously, so each statement runs, not awaits.
			db.transaction(() => {
				record.run();
				return move.all();
			});
	const [applied] = moved;
	if (applied) return { paidThrough: applied.paidThrough, applied: true };
	const row = await db
		.select({ paidThrough: accounts.paidThrough })
		.from(accounts)
		.where(eq(accounts.id, accountId))
		.get();
	if (!row) throw new Error("no such account");
	return { paidThrough: row.paidThrough, applied: false };
}

export async function freeze(db: Db, accountId: string, frozen: boolean): Promise<void> {
	await db.update(accounts).set({ frozen }).where(eq(accounts.id, accountId));
}

/** An account and everything on it, the account last: its mailboxes refer to it, and a retry after
 * a failure still finds it by its number. Its credits go with it. */
export async function deleteAccount(db: Db, bodies: BodyStore, accountId: string): Promise<void> {
	const owned = await db
		.select({ id: mailboxes.id })
		.from(mailboxes)
		.where(eq(mailboxes.accountId, accountId));
	for (const { id } of owned) await deleteMailbox({ db, bodies }, id);
	await db.delete(accounts).where(eq(accounts.id, accountId));
}

/** The bytes every mailbox on the account holds: pending messages, blobs and wants. */
export function accountUsedBytes(db: Db, accountId: string): Promise<number> {
	return heldBytes(db, eq(mailboxes.accountId, accountId));
}

/** Whether the account may post now: paid through a time still ahead, and not frozen. */
export async function accountActive(db: Db, accountId: string, now: number): Promise<boolean> {
	const row = await db
		.select({ id: accounts.id })
		.from(accounts)
		.where(
			and(
				eq(accounts.id, accountId),
				sql`${accounts.paidThrough} > ${now}`,
				eq(accounts.frozen, false),
			),
		)
		.get();
	return !!row;
}

export async function accountStatus(
	db: Db,
	accountId: string,
	quotaBytes: number,
): Promise<AccountStatusResponse> {
	const row = await db
		.select({
			paidThrough: accounts.paidThrough,
			frozen: accounts.frozen,
			renewal: accounts.renewal,
		})
		.from(accounts)
		.where(eq(accounts.id, accountId))
		.get();
	if (!row) throw new Error("no such account");
	const renewal = row.renewal ? RenewalSchema.safeParse(JSON.parse(row.renewal)) : null;
	return {
		paidThrough: row.paidThrough,
		frozen: row.frozen,
		usedBytes: await accountUsedBytes(db, accountId),
		quotaBytes,
		renewal: renewal?.success ? renewal.data : null,
	};
}

export interface AccountSummary {
	id: string;
	createdAt: number;
	paidThrough: number;
	frozen: boolean;
}

/** Accounts oldest first, `limit` at a time (at most 100), after the cursor a page returned: ids,
 * dates and the freeze only, never a key hash. */
export async function listAccounts(
	db: Db,
	after: string | undefined,
	limit: number,
): Promise<{ accounts: AccountSummary[]; next: string | null }> {
	const size = Math.min(Math.max(Math.trunc(limit) || 1, 1), 100);
	const cursor = after?.match(/^(\d+):([\w-]+)$/);
	const rows = await db
		.select({
			id: accounts.id,
			createdAt: accounts.createdAt,
			paidThrough: accounts.paidThrough,
			frozen: accounts.frozen,
		})
		.from(accounts)
		.where(
			cursor
				? sql`(${accounts.createdAt}, ${accounts.id}) > (${Number(cursor[1])}, ${cursor[2]})`
				: undefined,
		)
		.orderBy(accounts.createdAt, accounts.id)
		.limit(size + 1);
	const page = rows.slice(0, size);
	const last = page.at(-1);
	return {
		accounts: page,
		next: rows.length > size && last ? `${last.createdAt}:${last.id}` : null,
	};
}

export interface AccountDetail extends AccountSummary {
	usedBytes: number;
	mailboxes: number;
}

/** One account as `listAccounts` shows it, with the bytes it holds and how many mailboxes it pays
 * for; null for no such account. */
export async function accountDetail(db: Db, accountId: string): Promise<AccountDetail | null> {
	const row = await db
		.select({
			id: accounts.id,
			createdAt: accounts.createdAt,
			paidThrough: accounts.paidThrough,
			frozen: accounts.frozen,
		})
		.from(accounts)
		.where(eq(accounts.id, accountId))
		.get();
	if (!row) return null;
	const held = await db
		.select({ n: sql<number>`count(*)` })
		.from(mailboxes)
		.where(eq(mailboxes.accountId, accountId))
		.get();
	return { ...row, usedBytes: await accountUsedBytes(db, accountId), mailboxes: held?.n ?? 0 };
}

export interface AccountCounts {
	accounts: number;
	active: number;
	frozen: number;
	/** Opened in [from, to). */
	created: number;
	/** First credited with time in [from, to). */
	firstPaid: number;
}

/** Counts only: all accounts, those active and frozen now, and those opened or first paid for in
 * [from, to). */
export async function accountCounts(
	db: Db,
	from: number,
	to: number,
	now: number,
): Promise<AccountCounts> {
	const totals = await db
		.select({
			accounts: sql<number>`count(*)`,
			active: sql<number>`coalesce(sum(${accounts.paidThrough} > ${now} and ${accounts.frozen} = 0), 0)`,
			frozen: sql<number>`coalesce(sum(${accounts.frozen} = 1), 0)`,
			created: sql<number>`coalesce(sum(${accounts.createdAt} >= ${from} and ${accounts.createdAt} < ${to}), 0)`,
		})
		.from(accounts)
		.get();
	const firsts = db
		.select({ first: sql<number>`min(${accountCredits.at})`.as("first") })
		.from(accountCredits)
		.where(sql`${accountCredits.days} > 0`)
		.groupBy(accountCredits.accountId)
		.as("firsts");
	const paid = await db
		.select({ n: sql<number>`count(*)` })
		.from(firsts)
		.where(sql`${firsts.first} >= ${from} and ${firsts.first} < ${to}`)
		.get();
	return {
		accounts: totals?.accounts ?? 0,
		active: totals?.active ?? 0,
		frozen: totals?.frozen ?? 0,
		created: totals?.created ?? 0,
		firstPaid: paid?.n ?? 0,
	};
}

/** The paid time and freeze auto-renew charges against, or null for no such account. */
export async function accountStanding(
	db: Db,
	accountId: string,
): Promise<{ paidThrough: number; frozen: boolean } | null> {
	return (
		(await db
			.select({ paidThrough: accounts.paidThrough, frozen: accounts.frozen })
			.from(accounts)
			.where(eq(accounts.id, accountId))
			.get()) ?? null
	);
}

/** Keep auto-renew's state on the account for the apps to show, or clear it. Only a `Renewal` is
 * kept, so nothing else can be parked on the account. */
export async function setRenewal(
	db: Db,
	accountId: string,
	renewal: RenewalInput | null,
): Promise<void> {
	const value = renewal === null ? null : JSON.stringify(RenewalSchema.parse(renewal));
	await db.update(accounts).set({ renewal: value }).where(eq(accounts.id, accountId));
}
