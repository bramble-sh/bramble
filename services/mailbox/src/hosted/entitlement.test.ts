import { randomBytes } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../core/app.ts";
import { arrivingBytes, DELIVERY_BYTES, ROW_BYTES } from "../core/quota.ts";
import {
	activate,
	createMailbox,
	gatedBodies,
	inbox,
	makeDevice,
	makeServer,
	postMessage,
	type TestDevice,
	type TestServer,
} from "../test/harness.ts";
import {
	type AccountKey,
	accountKey,
	accountUsedBytes,
	credit,
	freeze,
	openAccount,
} from "./accounts.ts";
import { accountEntitlement } from "./entitlement.ts";

// Moving a mailbox to another account, with what it holds: the account it goes to has to have room
// for it, and paid time if it holds anything.

const SIZE = 1000;
const ONE = SIZE + ROW_BYTES + DELIVERY_BYTES;
let key: AccountKey;
let gate: ReturnType<typeof gatedBodies>;
let server: TestServer;

beforeAll(async () => {
	key = await accountKey(randomBytes(32).toString("base64"));
});
beforeEach(() => {
	gate = gatedBodies();
	const made = makeServer({ wrapBodies: gate.wrap });
	const arriving = arrivingBytes();
	const deps = {
		...made.deps,
		arriving,
		entitlement: accountEntitlement(
			made.deps.db,
			async () => key,
			{ quotaBytes: 2 * ONE, maxMailboxes: 5 },
			made.deps.now,
			arriving,
		),
	};
	server = { ...made, deps, app: createApp(deps) };
});

const withAccount = (number: string) => ({ headers: { "x-bramble-account": number } });

async function account(paid = true) {
	const { db, now } = server.deps;
	const opened = await openAccount(db, key, now());
	if (paid) await credit(db, opened.accountId, 30, opened.accountId, now());
	return opened;
}

/** A mailbox on `number`'s account holding `n` messages. */
async function holding(number: string, n: number) {
	const [a, b] = [await makeDevice(server), await makeDevice(server)];
	const id = await createMailbox(a, [b], undefined, withAccount(number));
	await activate(id, b);
	for (let i = 0; i < n; i++) expect((await post(a, id)).res.status).toBe(200);
	return { a, b, id };
}

const post = (from: TestDevice, id: string) => postMessage(from, id, { bytes: randomBytes(SIZE) });
const move = async (from: TestDevice, id: string, number: string) =>
	(await from.request("PUT", `/v1/mailboxes/${id}/account`, undefined, withAccount(number))).status;
const used = (accountId: string) => accountUsedBytes(server.deps.db, accountId);

describe("moving a mailbox to another account", () => {
	it("needs room there for what it holds, and stays where it was without it", async () => {
		const [from, to] = [await account(), await account()];
		const { a, b, id } = await holding(from.number, 2);
		await holding(to.number, 1);
		expect(await move(a, id, to.number)).toBe(507);
		expect([await used(from.accountId), await used(to.accountId)]).toEqual([2 * ONE, ONE]);
		expect((await inbox(b, id)).messages).toHaveLength(2);
	});

	it("goes where it fits, and its bytes with it", async () => {
		const [from, to] = [await account(), await account()];
		const { a, id } = await holding(from.number, 1);
		await holding(to.number, 1);
		expect(await move(a, id, to.number)).toBe(204);
		expect([await used(from.accountId), await used(to.accountId)]).toEqual([0, 2 * ONE]);
	});

	it("goes to an account without paid time only once it holds nothing", async () => {
		const [from, unpaid, frozen] = [await account(), await account(false), await account()];
		await freeze(server.deps.db, frozen.accountId, true);
		const full = await holding(from.number, 1);
		const empty = await holding(from.number, 0);
		expect(await move(full.a, full.id, unpaid.number)).toBe(507);
		expect(await move(full.a, full.id, frozen.number)).toBe(507);
		expect(await move(empty.a, empty.id, unpaid.number)).toBe(204);
	});

	it("attaches to the account it's already on, however full or lapsed that is", async () => {
		const on = await account();
		const { a, id } = await holding(on.number, 2);
		server.clock.now += 31 * 86_400_000;
		expect(await move(a, id, on.number)).toBe(204);
	});

	it("takes along what is still arriving", async () => {
		const [from, to] = [await account(), await account()];
		const { a, id } = await holding(from.number, 0);
		await holding(to.number, 2);
		gate.hold();
		const slow = post(a, id);
		await gate.entered();
		expect(await move(a, id, to.number)).toBe(507);
		gate.release();
		expect((await slow).res.status).toBe(200);
		expect(await used(to.accountId)).toBe(2 * ONE);
	});

	it("several at once can't pass the quota together", async () => {
		const to = await account();
		const boxes = [];
		for (let i = 0; i < 4; i++) boxes.push(await holding((await account()).number, 1));
		await Promise.all(boxes.map(({ a, id }) => move(a, id, to.number)));
		expect(await used(to.accountId)).toBeLessThanOrEqual(2 * ONE);
	});
});

describe("bytes still arriving", () => {
	it("count against the account, whichever of its mailboxes they are for", async () => {
		const on = await account();
		const [one, two] = [await holding(on.number, 0), await holding(on.number, 0)];
		gate.hold();
		const slow = [post(one.a, one.id), post(one.a, one.id)];
		await vi.waitFor(() => expect(server.deps.arriving.of([one.id])).toBe(2 * ONE));
		expect((await post(two.a, two.id)).res.status).toBe(507);
		gate.release();
		for (const p of slow) expect((await p).res.status).toBe(200);
	});
});
