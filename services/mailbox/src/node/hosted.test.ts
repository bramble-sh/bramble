import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEADERS } from "@vault/core/src/sync/mailbox/protocol.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeRemoteDevice } from "../test/harness.ts";
import { windowLimiter } from "./limits.ts";
import { startServer } from "./server.ts";

// The Node server in hosted mode (ACCOUNT_KEY set): mailboxes belong to paid accounts, as on the
// Worker, and billing reaches accounts through an internal API on its own port with a token.

const TOKEN = "t".repeat(40);
let dataDir: string;
let server: Awaited<ReturnType<typeof startServer>>;

const ENV = () => ({
	PORT: "0",
	ACCOUNTS_PORT: "0",
	DATA_DIR: dataDir,
	ACCOUNT_KEY_FILE: join(dataDir, "account_key"),
	ACCOUNTS_TOKEN: TOKEN,
	ACCOUNT_QUOTA_BYTES: "1000000",
	ACCOUNT_MAX_MAILBOXES: "2",
});

async function call(method: string, args: unknown[] = [], token = TOKEN) {
	const res = await fetch(`${server.accountsUrl}/v1/accounts/${method}`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body: JSON.stringify({ args }),
	});
	return { status: res.status, body: (await res.json()) as { result?: unknown; error?: string } };
}

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "mailbox-hosted-"));
	await writeFile(join(dataDir, "account_key"), randomBytes(32).toString("base64"));
	server = await startServer(ENV());
});
afterEach(async () => {
	await server.close();
	await rm(dataDir, { recursive: true, force: true });
});

describe("hosted mode", () => {
	it("needs an account for a mailbox, and posts only once the account is paid", async () => {
		const device = await makeRemoteDevice(() => server.url);
		const id = randomBytes(32).toString("base64url");
		const none = await device.request("POST", `/v1/mailboxes/${id}`, { members: [device.sigKey] });
		expect(none.status).toBe(402);

		const opened = await call("open");
		const { number, accountId } = opened.body.result as { number: string; accountId: string };
		const created = await device.request(
			"POST",
			`/v1/mailboxes/${id}`,
			{ members: [device.sigKey] },
			{ headers: { [HEADERS.account]: number } },
		);
		expect(created.status).toBe(200);

		const status = await fetch(`${server.url}/v1/accounts/status`, {
			headers: { [HEADERS.account]: number },
		});
		expect(status.status).toBe(200);
		expect(((await status.json()) as { paidThrough: number }).paidThrough).toBe(0);

		const credited = await call("credit", [accountId, 30, "sale:test"]);
		expect((credited.body.result as { applied: boolean }).applied).toBe(true);
		expect(
			((await call("status", [accountId])).body.result as { paidThrough: number }).paidThrough,
		).toBeGreaterThan(Date.now());
		expect((await call("resolve", [number])).body.result).toBe(accountId);
	});

	it("keeps the internal API to its own port, its token, and the contract's methods", async () => {
		expect((await call("open", [], "wrong".repeat(8))).status).toBe(401);
		expect((await call("constructor")).status).toBe(404);
		expect((await call("nonsense")).status).toBe(404);
		const publicSide = await fetch(`${server.url}/v1/accounts/open`, {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
			body: "{}",
		});
		expect(publicSide.status).toBe(404);
	});

	it("takes each method's arguments only as the contract types them", async () => {
		const { accountId } = (await call("open")).body.result as { accountId: string };
		// A numeric op would be another op than the string billing keeps; "false" isn't false.
		expect((await call("credit", [accountId, 30, 12345])).status).toBe(400);
		expect((await call("credit", [accountId, "30", "sale:x"])).status).toBe(400);
		// More days than any purchase or refund: a date the apps couldn't read.
		expect((await call("credit", [accountId, 40_000, "sale:x"])).status).toBe(500);
		expect((await call("status", [accountId])).body.result).toEqual({
			paidThrough: 0,
			frozen: false,
		});
		expect((await call("freeze", [accountId, "false"])).status).toBe(400);
		expect((await call("stats", [0])).status).toBe(400);
		expect((await call("status")).status).toBe(400);
		// What billing's client sends for list() with nothing: nulls.
		const page = await call("list", [null, null]);
		expect(page.status).toBe(200);
		expect((page.body.result as { accounts: unknown[] }).accounts).toHaveLength(1);
		expect((await call("list", [null, 0])).status).toBe(400);
	});

	it("wants the token as a bearer token, nothing else", async () => {
		const res = await fetch(`${server.accountsUrl}/v1/accounts/open`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: TOKEN },
			body: JSON.stringify({ args: [] }),
		});
		expect(res.status).toBe(401);
	});

	it("limits a request that names no address by its socket, not under one shared key", async () => {
		const ask = (address?: string) =>
			fetch(`${server.url.replace("localhost", "127.0.0.1")}/v1/accounts/status`, {
				headers: {
					[HEADERS.account]: "00000 00000 00000 00000 00000",
					...(address ? { "x-forwarded-for": address } : {}),
				},
			});
		// Sixty lookups a minute per address: the bare requests use up their socket's allowance,
		// which is the socket's address's (as the proxy would have named it), and one from
		// somewhere else still gets its own.
		let last = 0;
		for (let i = 0; i < 61; i++) last = (await ask()).status;
		expect(last).toBe(429);
		const asSocket = [(await ask("127.0.0.1")).status, (await ask("::ffff:127.0.0.1")).status];
		expect(asSocket).toContain(429);
		expect((await ask("203.0.113.9")).status).not.toBe(429);
	});

	it("a requester that isn't the proxy can't name its own address", async () => {
		await server.close();
		server = await startServer({ ...ENV(), TRUST_PROXY: "192.0.2.1" });
		let last = 0;
		for (let i = 0; i < 61; i++) {
			last = (
				await fetch(`${server.url}/v1/accounts/status`, {
					headers: {
						[HEADERS.account]: "00000 00000 00000 00000 00000",
						"x-forwarded-for": `203.0.113.${i}`,
					},
				})
			).status;
		}
		expect(last).toBe(429);
	});

	it("asking an account's status doesn't use up its attaches", async () => {
		const { number } = (await call("open")).body.result as { number: string };
		const status = async (i: number) =>
			(
				await fetch(`${server.url}/v1/accounts/status`, {
					headers: { [HEADERS.account]: number, "x-forwarded-for": `203.0.113.${i}` },
				})
			).status;
		const asked = await Promise.all(Array.from({ length: 61 }, (_, i) => status(i)));
		expect(asked.filter((s) => s === 429)).toHaveLength(1);
		const device = await makeRemoteDevice(() => server.url);
		const created = await device.request(
			"POST",
			`/v1/mailboxes/${randomBytes(32).toString("base64url")}`,
			{ members: [device.sigKey] },
			{ headers: { [HEADERS.account]: number } },
		);
		expect(created.status).toBe(200);
	});

	it("reading one mailbox's inbox is limited apart from the rest of its requests", async () => {
		const device = await makeRemoteDevice(() => server.url);
		const id = randomBytes(32).toString("base64url");
		const { number } = (await call("open")).body.result as { number: string };
		await device.request(
			"POST",
			`/v1/mailboxes/${id}`,
			{ members: [device.sigKey] },
			{ headers: { [HEADERS.account]: number } },
		);
		const get = async (what: string) =>
			(await device.request("GET", `/v1/mailboxes/${id}/${what}`)).status;
		const reads: number[] = [];
		for (let i = 0; i < 25; i++)
			reads.push(...(await Promise.all(Array.from({ length: 10 }, () => get("inbox")))));
		expect(reads.filter((status) => status === 200).length).toBeLessThanOrEqual(240);
		expect(reads).toContain(429);
		expect(await get("members")).toBe(200);
	});

	it("an error crosses as its message alone, never the query and its values", async () => {
		const res = await call("credit", ["no-such-account", 30, "sale:x"]);
		expect(res.status).toBe(500);
		expect(Object.keys(res.body)).toEqual(["error"]);
		expect(res.body.error).not.toMatch(/insert|select|update|no-such-account|sale:x/i);
	});
});

describe("the rate limit", () => {
	it("allows `limit` a window per key, then refuses until the window turns", async () => {
		let now = 0;
		const allow = windowLimiter(2, 60_000, () => now);
		expect([await allow("a"), await allow("a"), await allow("a"), await allow("b")]).toEqual([
			true,
			true,
			false,
			true,
		]);
		now = 60_000;
		expect(await allow("a")).toBe(true);
	});
});
