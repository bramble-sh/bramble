// The site functions off Pages (bramble-infra docs/stack.md): website/functions' own handlers,
// unchanged, behind a small HTTP server for Caddy. Each request is rebuilt on the public address
// Caddy forwards, so redirects point at bramble.sh, not at this container.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import * as checks from "../../../website/functions/api/checks.ts";
import * as ios from "../../../website/functions/ios/latest.json.ts";
import * as latest from "../../../website/functions/latest/[platform].ts";
import * as whatsNew from "../../../website/functions/whats-new/[target]/[version].ts";
import { fileKv, type Kv } from "./kv.ts";

type Env = { RELEASES_KV: Kv; GITHUB_TOKEN?: string };
type Handler = (context: {
	request: Request;
	env: Env;
	params: Record<string, string>;
	waitUntil(promise: Promise<unknown>): void;
}) => Promise<Response>;

// Pages keeps a request alive for what it hands to waitUntil (a cache refresh after a stale answer).
// A server that stays up just lets it finish.
function waitUntil(promise: Promise<unknown>): void {
	promise.catch((err) =>
		console.error(`site-fns: ${err instanceof Error ? err.message : String(err)}`),
	);
}

const ROUTES: [RegExp, string[], Handler][] = [
	[/^\/latest\/([^/]+)$/, ["platform"], latest.onRequest],
	[/^\/ios\/latest\.json$/, [], ios.onRequest],
	[/^\/whats-new\/([^/]+)\/([^/]+)$/, ["target", "version"], whatsNew.onRequest],
	[/^\/api\/checks$/, [], checks.onRequest],
];

function publicRequest(req: IncomingMessage): Request {
	const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
	const forwarded = req.headers["x-forwarded-host"];
	const host = (typeof forwarded === "string" ? forwarded : req.headers.host) ?? "localhost";
	const headers = new Headers();
	for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
	return new Request(`${proto}://${host}${req.url ?? "/"}`, { method: req.method, headers });
}

async function send(res: ServerResponse, response: Response, head: boolean): Promise<void> {
	res.writeHead(response.status, Object.fromEntries(response.headers));
	res.end(head ? undefined : Buffer.from(await response.arrayBuffer()));
}

export async function startServer(
	config: Record<string, string | undefined>,
): Promise<{ url: string; close(): Promise<void> }> {
	const env: Env = {
		RELEASES_KV: await fileKv(join(config.DATA_DIR ?? "/data", "kv.json")),
		...(config.GITHUB_TOKEN ? { GITHUB_TOKEN: config.GITHUB_TOKEN } : {}),
	};
	const server = createServer(async (req, res) => {
		try {
			const request = publicRequest(req);
			const { pathname } = new URL(request.url);
			if (pathname === "/healthz") return await send(res, new Response("ok"), false);
			for (const [pattern, names, handler] of ROUTES) {
				const match = pattern.exec(pathname);
				if (!match) continue;
				const params = Object.fromEntries(
					names.map((n, i) => [n, decodeURIComponent(match[i + 1] ?? "")]),
				);
				return await send(
					res,
					await handler({ request, env, params, waitUntil }),
					req.method === "HEAD",
				);
			}
			await send(res, Response.json({ error: "not found" }, { status: 404 }), false);
		} catch (err) {
			console.error(`site-fns: ${err instanceof Error ? err.message : String(err)}`);
			if (!res.headersSent)
				await send(res, Response.json({ error: "internal" }, { status: 500 }), false);
		}
	});
	await new Promise<void>((resolve) => server.listen(Number(config.PORT ?? 8080), resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return {
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}

if (import.meta.main) {
	const { url } = await startServer(process.env);
	console.log(`site-fns on ${url}`);
}
