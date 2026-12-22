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
	server = await startServer({
		PORT: "0",
		ACCOUNTS_PORT: "0",
		DATA_DIR: dataDir,
		ACCOUNT_KEY_FILE: join(dataDir, "account_key"),
		ACCOUNTS_TOKEN: TOKEN,
		ACCOUNT_QUOTA_BYTES: "1000000",
		ACCOUNT_MAX_MAILBOXES: "2",
	});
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
