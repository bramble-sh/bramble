import { createChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/web/pbkdf2";
import { beforeEach, describe, expect, it } from "vitest";
import type { HttpRequest, HttpTransport } from "../../adapters/http";
import {
	type AppStoreDeps,
	type AppStorePort,
	type AppStorePurchase,
	type AppStoreSubscription,
	deliverUnfinished,
	restore,
	subscribe,
} from "./app-store";

// Subscribing in the iOS app (docs/mailbox-app-store.md): the account first, then billing's token,
// the purchase, and the transaction to billing, finished only once billing has it. A subscription
// the Apple Account already has is claimed rather than bought again, and an account is made for it
// only when billing says it has none.

const SIX = "app.bramble.mobile.mailbox.6months";
const NEW_NUMBER = "11111 22222 33333 44444 55555";

/** What billing answers a transaction, by whether a number came with it. */
let answer: (number: string | undefined) => Record<string, unknown>;
let calls: { path: string; body: Record<string, unknown> }[];
let billingDown: boolean;

const billing: HttpTransport = {
	async send(req: HttpRequest) {
		if (billingDown) throw new Error("offline");
		const path = new URL(req.url).pathname;
		const body =
			req.body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(req.body)) : {};
		calls.push({ path, body });
		const reply = (status: number, json: unknown) => ({
			status,
			ok: status < 400,
			headers: {},
			body: new TextEncoder().encode(JSON.stringify(json)),
		});
		switch (path) {
			case "/v1/challenge":
				return reply(
					200,
					await createChallenge({ algorithm: "PBKDF2/SHA-256", cost: 1, counter: 2, deriveKey }),
				);
			case "/v1/accounts":
				return reply(200, { number: NEW_NUMBER });
			case "/v1/app-store/token":
				return reply(200, { token: "00000000-0000-4000-8000-000000000001" });
			case "/v1/app-store/transactions":
				return reply(200, answer(body.number));
			default:
				return reply(404, { error: "not_found" });
		}
	},
};

let current: AppStoreSubscription | null;
let bought: AppStorePurchase;
let unfinished: { id: string; jws: string }[];
let finished: string[];
let purchases: { productId: string; token: string }[];
let synced: number;

const store: AppStorePort = {
	plans: async () => [],
	purchase: async (productId, token) => {
		purchases.push({ productId, token });
		return bought;
	},
	current: async () => current,
	unfinished: async () => unfinished,
	onTransaction: () => () => {},
	finish: async (id) => {
		finished.push(id);
	},
	sync: async () => {
		synced++;
	},
	manage: async () => {},
};

let saved: string[];
function deps(number: string | null = null): AppStoreDeps {
	let held = number;
	return {
		store,
		http: billing,
		number: () => held,
		saveNumber: async (n) => {
			held = n;
			saved.push(n);
		},
	};
}

const paths = () => calls.map((c) => c.path);

beforeEach(() => {
	answer = () => ({ result: "credited", paidThrough: 1_000 });
	calls = [];
	billingDown = false;
	current = null;
	bought = { status: "purchased", transaction: { id: "t1", jws: "signed-1" } };
	unfinished = [];
	finished = [];
	purchases = [];
	synced = 0;
	saved = [];
});

describe("subscribe", () => {
	it("makes the account first, then buys with billing's token and hands billing the result", async () => {
		expect(await subscribe(deps(), SIX)).toEqual({ kind: "subscribed", paidThrough: 1_000 });
		expect(paths()).toEqual([
			"/v1/challenge",
			"/v1/accounts",
			"/v1/app-store/token",
			"/v1/app-store/transactions",
		]);
		expect(saved).toEqual([NEW_NUMBER]);
		expect(calls[2]?.body).toEqual({ number: NEW_NUMBER });
		expect(purchases).toEqual([{ productId: SIX, token: "00000000-0000-4000-8000-000000000001" }]);
		expect(calls[3]?.body).toEqual({ transaction: "signed-1", number: NEW_NUMBER });
		expect(finished).toEqual(["t1"]);
	});

	it("uses the vault's account when it has one", async () => {
		await subscribe(deps("99999 99999 99999 99999 99999"), SIX);
		expect(paths()).toEqual(["/v1/app-store/token", "/v1/app-store/transactions"]);
		expect(saved).toEqual([]);
	});

	it("buys nothing more when cancelled or waiting for approval", async () => {
		bought = { status: "cancelled" };
		expect(await subscribe(deps("99999 99999 99999 99999 99999"), SIX)).toEqual({
			kind: "cancelled",
		});
		bought = { status: "pending" };
		expect(await subscribe(deps("99999 99999 99999 99999 99999"), SIX)).toEqual({
			kind: "pending",
		});
		expect(paths()).not.toContain("/v1/app-store/transactions");
		expect(finished).toEqual([]);
	});

	it("leaves the purchase unfinished when billing can't be reached, for the next try", async () => {
		const offline: AppStorePort = {
			...store,
			purchase: async (productId, token) => {
				const result = await store.purchase(productId, token);
				billingDown = true;
				return result;
			},
		};
		const d = { ...deps("99999 99999 99999 99999 99999"), store: offline };
		await expect(subscribe(d, SIX)).rejects.toThrow("network");
		expect(purchases).toHaveLength(1);
		expect(finished).toEqual([]);
	});

	it("claims a subscription the Apple Account already has instead of buying another", async () => {
		current = { id: "t0", jws: "signed-0", expires: null, renews: true, retrying: false };
		answer = (number) =>
			number ? { result: "credited", paidThrough: 2_000 } : { result: "no_account" };
		expect(await subscribe(deps(), SIX)).toEqual({ kind: "subscribed", paidThrough: 2_000 });
		expect(purchases).toEqual([]);
		// Sent without a number, then once billing said it has no account, with the one just made.
		expect(paths()).toEqual([
			"/v1/app-store/transactions",
			"/v1/challenge",
			"/v1/accounts",
			"/v1/app-store/transactions",
		]);
		expect(finished).toEqual(["t0"]);
	});

	it("makes no account for a subscription that pays for another", async () => {
		current = { id: "t0", jws: "signed-0", expires: null, renews: true, retrying: false };
		answer = () => ({ result: "other_account" });
		expect(await subscribe(deps(), SIX)).toEqual({ kind: "other_account" });
		expect(saved).toEqual([]);
		expect(finished).toEqual(["t0"]);
	});
});

describe("restore", () => {
	it("asks the App Store again, and says when there's nothing to restore", async () => {
		expect(await restore(deps())).toEqual({ kind: "none" });
		expect(synced).toBe(1);
		expect(calls).toEqual([]);
	});

	it("claims the subscription for this vault", async () => {
		current = { id: "t0", jws: "signed-0", expires: null, renews: true, retrying: false };
		expect(await restore(deps("99999 99999 99999 99999 99999"))).toEqual({
			kind: "subscribed",
			paidThrough: 1_000,
		});
	});
});

describe("deliverUnfinished", () => {
	it("hands billing each one, finishing those billing has, and keeps going past a failure", async () => {
		unfinished = [
			{ id: "a", jws: "signed-a" },
			{ id: "b", jws: "signed-b" },
			{ id: "c", jws: "signed-c" },
		];
		let n = 0;
		answer = () => {
			n++;
			return n === 2 ? { result: "no_account" } : { result: "credited", paidThrough: 5 };
		};
		expect(await deliverUnfinished(deps())).toBe(true);
		expect(finished).toEqual(["a", "c"]);
	});

	it("finishes nothing when billing can't be reached", async () => {
		unfinished = [{ id: "a", jws: "signed-a" }];
		billingDown = true;
		expect(await deliverUnfinished(deps())).toBe(false);
		expect(finished).toEqual([]);
	});
});
