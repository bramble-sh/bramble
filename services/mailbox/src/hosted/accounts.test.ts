import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../core/app.ts";
import { openDb } from "../node/db.ts";
import { accountKey, accountStanding, credit, openAccount, resolveAccount } from "./accounts.ts";

// The hosted accounts on better-sqlite3 (the Node server's database), where D1's batch is a
// transaction instead. The full suite runs on D1 in src/worker/accounts.test.ts.

const DAY = 86_400_000;
const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");

let db: Db;
let close: () => void;
beforeEach(() => {
	({ db, close } = openDb(":memory:"));
});
afterEach(() => close());

describe("accounts on SQLite", () => {
	it("open and resolve by number", async () => {
		const key = await accountKey(KEY);
		const { number, accountId } = await openAccount(db, key, Date.now());
		expect(await resolveAccount(db, key, number)).toBe(accountId);
		expect(await resolveAccount(db, key, "00000 00000 00000 00000 00000")).toBeNull();
	});

	it("credit stacks, applies once per op, and an op used by another account moves nothing", async () => {
		const key = await accountKey(KEY);
		const now = Date.now();
		const a = await openAccount(db, key, now);
		const b = await openAccount(db, key, now);
		expect(await credit(db, a.accountId, 30, "sale:1", now)).toEqual({
			paidThrough: now + 30 * DAY,
			applied: true,
		});
		expect(await credit(db, a.accountId, 30, "sale:1", now)).toEqual({
			paidThrough: now + 30 * DAY,
			applied: false,
		});
		expect((await credit(db, a.accountId, 10, "sale:2", now)).paidThrough).toBe(now + 40 * DAY);
		expect(await credit(db, b.accountId, 30, "sale:1", now)).toEqual({
			paidThrough: 0,
			applied: false,
		});
		expect(await accountStanding(db, b.accountId)).toEqual({ paidThrough: 0, frozen: false });
	});

	it("a refund removes time but never past now", async () => {
		const key = await accountKey(KEY);
		const now = Date.now();
		const { accountId } = await openAccount(db, key, now);
		await credit(db, accountId, 30, "sale:1", now);
		expect((await credit(db, accountId, -90, "refund:1", now)).paidThrough).toBe(now);
	});
});
