// Billing's way into accounts on the Node server: the contract in src/hosted/service.ts as JSON
// over HTTP, on its own port, which only the internal network reaches, and behind a token.
// POST /v1/accounts/<method> {"args": [...]} answers {"result": ...} or {"error": "<message>"},
// the message alone, as the Worker's RPC sends it.

import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { rootMessage } from "../core/errors.ts";
import type { AccountsRpc } from "../hosted/service.ts";

const METHODS: ReadonlySet<keyof AccountsRpc> = new Set([
	"open",
	"resolve",
	"credit",
	"freeze",
	"remove",
	"status",
	"setRenewal",
	"list",
	"summary",
	"stats",
]);

function sameToken(given: string, token: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function accountsApi(service: AccountsRpc, token: string) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		const given = c.req.header("authorization")?.replace(/^Bearer /, "") ?? "";
		if (!sameToken(given, token)) return c.json({ error: "unauthorized" }, 401);
		await next();
	});
	app.post("/v1/accounts/:method", async (c) => {
		const method = c.req.param("method") as keyof AccountsRpc;
		if (!METHODS.has(method)) return c.json({ error: "not_found" }, 404);
		const body = (await c.req.json().catch(() => null)) as { args?: unknown } | null;
		if (!Array.isArray(body?.args)) return c.json({ error: "bad_request" }, 400);
		try {
			const run = service[method] as (...args: unknown[]) => Promise<unknown>;
			return c.json({ result: (await run(...body.args)) ?? null });
		} catch (err) {
			return c.json({ error: rootMessage(err) }, 500);
		}
	});
	app.notFound((c) => c.json({ error: "not_found" }, 404));
	return app;
}
