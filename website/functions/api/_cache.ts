// Upstream answers (GitHub's releases and check runs, Apple's listing), refreshed hourly unless a
// caller asks for sooner, and kept so a failed refresh serves the last good copy.
//
// Two layers, because the Cache API is per Cloudflare location: a location that had never served
// the route, and whose one upstream call failed, had nothing to fall back on and answered 503.
// KV is global, so any location that ever succeeded covers the rest. Off Cloudflare
// (services/site-fns) there is no Cache API and one location, and KV is a file.
//
// A copy past its time still answers at once, and the refresh finishes after the response.
// Reading every GitHub release takes about 3 s, and shields.io gives up on a badge about then.

/** The slice of a KV binding this uses, so the functions need no workers-types. */
type Kv = {
	get(key: string, type: "json"): Promise<unknown>;
	put(key: string, value: string): Promise<void>;
};

export type CacheEnv = { RELEASES_KV?: Kv };

/** The slice of a Pages context this uses. */
export type CacheContext = { env: CacheEnv; waitUntil(promise: Promise<unknown>): void };

type Entry<T> = { stored: number; value: T };

const FRESH_MS = 60 * 60 * 1000;
/** How long a location keeps its own copy, as the fallback of last resort. */
const STALE_SECONDS = 30 * 24 * 60 * 60;

/** `oldestMs`: a copy older than this waits for the refresh, and answers only if that fails. */
export async function edgeCached<T>(
	context: CacheContext,
	key: string,
	load: () => Promise<T>,
	freshMs = FRESH_MS,
	oldestMs = Number.POSITIVE_INFINITY,
): Promise<T | null> {
	const { env } = context;
	const isFresh = (e: Entry<unknown> | null): boolean => !!e && Date.now() - e.stored < freshMs;
	const cache = ((globalThis as { caches?: { default?: Cache } }).caches?.default ??
		null) as Cache | null;
	const request = new Request(`https://bramble.sh/__cache/${key}`);
	const hit = cache ? await cache.match(request) : undefined;
	const local = hit ? ((await hit.json()) as Entry<T>) : null;
	if (local && isFresh(local)) return local.value;

	const global = ((await env.RELEASES_KV?.get(key, "json").catch(() => null)) ??
		null) as Entry<T> | null;
	if (global && isFresh(global)) {
		await keepLocally(cache, request, global);
		return global.value;
	}

	const refresh = async (): Promise<T | null> => {
		try {
			const entry = { stored: Date.now(), value: await load() };
			await Promise.all([
				keepLocally(cache, request, entry),
				env.RELEASES_KV?.put(key, JSON.stringify(entry)),
			]);
			return entry.value;
		} catch (e) {
			console.error(`${key}: refresh failed: ${e instanceof Error ? e.message : String(e)}`);
			return null;
		}
	};

	const stale = [local, global]
		.filter((x): x is Entry<T> => !!x)
		.sort((a, b) => b.stored - a.stored)[0];
	if (!stale) return refresh();
	if (Date.now() - stale.stored > oldestMs) return (await refresh()) ?? stale.value;
	context.waitUntil(refresh());
	return stale.value;
}

function keepLocally(cache: Cache | null, request: Request, entry: Entry<unknown>): Promise<void> {
	if (!cache) return Promise.resolve();
	return cache.put(
		request,
		new Response(JSON.stringify(entry), {
			headers: { "Cache-Control": `public, max-age=${STALE_SECONDS}` },
		}),
	);
}
