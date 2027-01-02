// The mailbox on Node: the shared app over SQLite and a directory of bodies, with the sweep once at
// start and hourly after. Self-hosted, every mailbox may post; hosted (ACCOUNT_KEY set), mailboxes
// belong to paid accounts as on the Worker, and billing reaches them on a second, internal port.

import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Http2Bindings, type HttpBindings, serve } from "@hono/node-server";
import { type AppDeps, createApp } from "../core/app.ts";
import { HttpError } from "../core/auth.ts";
import { selfHostedEntitlement } from "../core/entitlement.ts";
import { arrivingBytes } from "../core/quota.ts";
import { sweep } from "../core/sweep.ts";
import { accountKey, accountStatus, addressHash, resolveAccount } from "../hosted/accounts.ts";
import { accountEntitlement } from "../hosted/entitlement.ts";
import { accountsService } from "../hosted/service.ts";
import { accountsApi } from "./accounts-api.ts";
import { ConfigError, errorCode, parseConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { diskBodies } from "./disk-bodies.ts";
import { windowLimiter } from "./limits.ts";

const SWEEP_EVERY_MS = 3_600_000;

/** The Worker's thresholds (services/mailbox/wrangler.jsonc), per minute. */
const MAILBOX_PER_MINUTE = 600;
const ACCOUNT_PER_MINUTE = 60;
const ADDRESS_PER_MINUTE = 1200;
/** This server's own: a sync round reads the inbox a few times, and collects with other requests. */
const INBOX_PER_MINUTE = 240;

type Fetch = (request: Request, env: HttpBindings | Http2Bindings) => Response | Promise<Response>;

function listen(fetch: Fetch, port: number, hostname?: string) {
	return new Promise<{ server: ReturnType<typeof serve>; port: number }>((resolve, reject) => {
		const s = serve({ fetch, port, ...(hostname ? { hostname } : {}) }, (info) =>
			resolve({ server: s, port: info.port }),
		);
		s.once("error", reject);
	});
}

/** Only the proxy may name the requester's address. A request that didn't come through it, or names
 * none, is limited as its socket's peer, not under one key every such request would share. */
function withAddress(header: string, trusts: (address: string) => boolean, fetch: Fetch): Fetch {
	return (request, env) => {
		const peer = env.incoming.socket.remoteAddress ?? "unknown";
		if (trusts(peer) && request.headers.get(header)?.trim()) return fetch(request, env);
		const headers = new Headers(request.headers);
		headers.set(header, peer);
		return fetch(new Request(request, { headers }), env);
	};
}

/** What runs, as the deploy set it (BRAMBLE_IMAGE, BRAMBLE_COMMIT): the hosted mailbox's public
 * check holds it against the deploy log (docs/hosted-service-transparency.md). Nulls without. */
function withVersion(env: Record<string, string | undefined>, fetch: Fetch): Fetch {
	const body = JSON.stringify({
		image: env.BRAMBLE_IMAGE || null,
		commit: env.BRAMBLE_COMMIT || null,
	});
	return (request, bindings) => {
		if (request.method !== "GET" || new URL(request.url).pathname !== "/version")
			return fetch(request, bindings);
		return new Response(body, {
			headers: {
				"content-type": "application/json",
				"cache-control": "no-store",
				"access-control-allow-origin": "*",
			},
		});
	};
}

export async function startServer(env: Record<string, string | undefined>): Promise<{
	url: string;
	/** Hosted only: billing's accounts API. */
	accountsUrl: string | null;
	close(): Promise<void>;
}> {
	const config = parseConfig(env);
	try {
		await mkdir(config.dataDir, { recursive: true });
		// A directory owned by someone else (a bind mount the container's user can't write) is a
		// setup mistake to name, not a database error to dump.
		await access(config.dataDir, constants.W_OK);
	} catch (err) {
		throw new ConfigError("DATA_DIR", "Can't write to", errorCode(err));
	}
	const { db, close: closeDb } = openDb(join(config.dataDir, "mailbox.db"));
	const bodies = diskBodies(join(config.dataDir, "bodies"));
	const { hosted } = config;
	const key = hosted ? () => accountKey(hosted.accountKey) : null;
	const arriving = arrivingBytes();
	const deps: AppDeps = {
		db,
		bodies,
		arriving,
		// A self-hosted mailbox has no billing: posting is never gated.
		entitlement: selfHostedEntitlement(db, config.quotaBytes),
		now: Date.now,
		config: {
			retentionMaxDays: config.retentionMaxDays,
			token: config.token,
			frozen: config.frozen,
		},
	};
	if (hosted && key) {
		const perAccount = windowLimiter(ACCOUNT_PER_MINUTE, 60_000);
		const perMailbox = windowLimiter(MAILBOX_PER_MINUTE, 60_000);
		const perAddress = windowLimiter(ADDRESS_PER_MINUTE, 60_000);
		Object.assign(deps, {
			entitlement: accountEntitlement(
				db,
				key,
				{ quotaBytes: hosted.quotaBytes, maxMailboxes: hosted.maxMailboxes, limit: perAccount },
				Date.now,
				arriving,
			),
			accounts: {
				async status(number: string) {
					const accountId = await resolveAccount(db, await key(), number);
					if (!accountId) return null;
					// Keyed by the id: the number is a secret and goes nowhere it isn't needed.
					// Apart from admission's, so asking can't use up what a new device needs.
					if (!(await perAccount(`status:${accountId}`))) throw new HttpError(429, "rate_limited");
					return accountStatus(db, accountId, hosted.quotaBytes);
				},
			},
			limit: perMailbox,
			limitInbox: windowLimiter(INBOX_PER_MINUTE, 60_000),
			limitAddress: async (address: string) =>
				perAccount(`address:${await addressHash(await key(), address)}`),
			limitRequests: async (address: string) => perAddress(await addressHash(await key(), address)),
			addressHeader: hosted.addressHeader,
		} satisfies Partial<AppDeps>);
	}

	const runSweep = () =>
		sweep(deps).catch((err: unknown) => {
			console.error(`mailbox sweep failed: ${err instanceof Error ? err.message : String(err)}`);
		});
	await runSweep();
	const timer = setInterval(runSweep, SWEEP_EVERY_MS);
	timer.unref();

	const app = createApp(deps);
	const { server, port } = await listen(
		withVersion(
			env,
			hosted ? withAddress(hosted.addressHeader, hosted.trustsProxy, app.fetch) : app.fetch,
		),
		config.port,
	);
	const url = `http://localhost:${port}`;
	console.log(`mailbox listening on ${url}`);
	const internal =
		hosted && key
			? await listen(
					accountsApi(
						accountsService(db, key, bodies, Date.now, () => config.frozen),
						hosted.accountsToken,
					).fetch,
					hosted.accountsPort,
					hosted.accountsHost,
				)
			: null;
	const accountsUrl = internal ? `http://localhost:${internal.port}` : null;
	if (accountsUrl) console.log(`accounts API listening on ${accountsUrl}`);

	// In-flight requests finish, idle connections go now, and anything still open after 8 seconds
	// is cut. Both servers stop, and the database closes, even when one of them fails to.
	const stop = (s: ReturnType<typeof serve>) =>
		new Promise<void>((resolve, reject) => {
			s.close((err) => (err ? reject(err) : resolve()));
			if ("closeIdleConnections" in s) s.closeIdleConnections();
			setTimeout(() => {
				if ("closeAllConnections" in s) s.closeAllConnections();
			}, 8_000).unref();
		});
	return {
		url,
		accountsUrl,
		async close() {
			clearInterval(timer);
			try {
				const stopped = await Promise.allSettled([
					stop(server),
					...(internal ? [stop(internal.server)] : []),
				]);
				const failed = stopped.find((r) => r.status === "rejected");
				if (failed) throw (failed as PromiseRejectedResult).reason;
			} finally {
				closeDb();
			}
		},
	};
}
