// Billing's way into accounts on the Node server: the contract in src/hosted/service.ts as JSON
// over HTTP, on its own port, which only the internal network reaches, and behind a token.
// POST /v1/accounts/<method> {"args": [...]} answers {"result": ...} or {"error": "<message>"},
// the message alone, as the Worker's RPC sends it.

import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { rootMessage } from "../core/errors.ts";
import type { AccountsRpc } from "../hosted/service.ts";

const id = z.string().min(1).max(200);
const time = z.number().int().nonnegative();

/** Each method's arguments, as the Worker's RPC types them: JSON carries no types, so a string
 * "false" or a numeric op is refused here rather than taken for something else. */
const ARGS: Record<keyof AccountsRpc, z.ZodType<unknown[]>> = {
	open: z.tuple([]),
	resolve: z.tuple([z.string().max(200)]),
	credit: z.tuple([id, z.number().int(), z.string().min(1).max(200)]),
	freeze: z.tuple([id, z.boolean()]),
	remove: z.tuple([id]),
	status: z.tuple([id]),
	// The renewal itself is checked by the service (RenewalSchema).
	setRenewal: z.tuple([id, z.unknown()]),
	// JSON has no undefined: an absent cursor or limit comes as null.
	list: z
		.tuple([id.nullish(), z.number().int().positive().nullish()])
		.or(z.tuple([id.nullish()]))
		.or(z.tuple([]))
		.transform((args) => args.map((a) => a ?? undefined)),
	summary: z.tuple([id]),
	stats: z.tuple([time, time]),
};

function sameToken(given: string, token: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function accountsApi(service: AccountsRpc, token: string) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		const header = c.req.header("authorization") ?? "";
		const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
		if (!sameToken(given, token)) return c.json({ error: "unauthorized" }, 401);
		await next();
	});
	app.post("/v1/accounts/:method", async (c) => {
		const method = c.req.param("method") as keyof AccountsRpc;
		if (!Object.hasOwn(ARGS, method)) return c.json({ error: "not_found" }, 404);
		const body = (await c.req.json().catch(() => null)) as { args?: unknown } | null;
		const args = ARGS[method].safeParse(body?.args);
		if (!args.success) return c.json({ error: "bad_request" }, 400);
		try {
			const run = service[method] as (...args: unknown[]) => Promise<unknown>;
			return c.json({ result: (await run(...args.data)) ?? null });
		} catch (err) {
			return c.json({ error: rootMessage(err) }, 500);
		}
	});
	app.notFound((c) => c.json({ error: "not_found" }, 404));
	return app;
}
