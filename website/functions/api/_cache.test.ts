// node --test website/functions/api/_cache.test.ts

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { edgeCached } from "./_cache.ts";

const HOUR = 60 * 60 * 1000;

/** The location's Cache API, which Node doesn't have. */
const memoryCache = () => {
	const bodies = new Map<string, string>();
	return {
		async match(request: Request) {
			const body = bodies.get(request.url);
			return body === undefined ? undefined : new Response(body);
		},
		async put(request: Request, response: Response) {
			bodies.set(request.url, await response.text());
		},
	};
};

const memoryKv = (initial: Record<string, unknown> = {}) => {
	const values = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
	return {
		values,
		async get(key: string, _type: "json") {
			const value = values.get(key);
			return value === undefined ? null : JSON.parse(value);
		},
		async put(key: string, value: string) {
			values.set(key, value);
		},
	};
};

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

const context = (kv: ReturnType<typeof memoryKv>) => {
	const pending: Promise<unknown>[] = [];
	return { env: { RELEASES_KV: kv }, waitUntil: (p: Promise<unknown>) => pending.push(p), pending };
};

beforeEach(() => {
	(globalThis as { caches?: unknown }).caches = { default: memoryCache() };
});

describe("edgeCached", () => {
	// A copy older than an hour used to wait for GitHub's whole release list (about 3 s), and
	// shields.io gives up sooner, so the README badges read "inaccessible".
	it("answers with a stale copy at once and refreshes after the response", {
		timeout: 1000,
	}, async () => {
		const kv = memoryKv({ releases: { stored: Date.now() - 2 * HOUR, value: "old" } });
		const ctx = context(kv);
		const github = deferred<string>();

		assert.equal(await edgeCached(ctx, "releases", () => github.promise), "old");
		assert.equal(ctx.pending.length, 1);

		github.resolve("new");
		await Promise.all(ctx.pending);
		assert.equal(JSON.parse(kv.values.get("releases") ?? "null").value, "new");
		assert.equal(
			await edgeCached(ctx, "releases", () => Promise.reject(new Error("not asked"))),
			"new",
		);
	});

	it("keeps the stale copy when the refresh fails", { timeout: 1000 }, async (t) => {
		const logged = t.mock.method(console, "error", () => {});
		const kv = memoryKv({ releases: { stored: Date.now() - 2 * HOUR, value: "old" } });
		const ctx = context(kv);

		const answer = await edgeCached(ctx, "releases", () => Promise.reject(new Error("github 403")));
		await Promise.all(ctx.pending);

		assert.equal(answer, "old");
		assert.equal(JSON.parse(kv.values.get("releases") ?? "null").value, "old");
		assert.equal(logged.mock.callCount(), 1);
	});

	// Hourly checks read "Not checked recently" past 4 hours, and the first visitor after a quiet
	// night got the copy the last visitor left.
	it("waits for the refresh when the copy is older than the caller will answer with", {
		timeout: 1000,
	}, async () => {
		const kv = memoryKv({ checks: { stored: Date.now() - 5 * HOUR, value: "old" } });
		const ctx = context(kv);

		assert.equal(await edgeCached(ctx, "checks", async () => "new", HOUR / 4, HOUR), "new");
		assert.equal(ctx.pending.length, 0);
		assert.equal(JSON.parse(kv.values.get("checks") ?? "null").value, "new");
	});

	it("answers with that copy when the refresh fails", { timeout: 1000 }, async (t) => {
		t.mock.method(console, "error", () => {});
		const kv = memoryKv({ checks: { stored: Date.now() - 5 * HOUR, value: "old" } });
		const ctx = context(kv);

		const answer = await edgeCached(
			ctx,
			"checks",
			() => Promise.reject(new Error("github 403")),
			HOUR / 4,
			HOUR,
		);
		assert.equal(answer, "old");
	});

	it("still answers at once with a copy younger than that", { timeout: 1000 }, async () => {
		const kv = memoryKv({ checks: { stored: Date.now() - HOUR / 2, value: "old" } });
		const ctx = context(kv);
		const github = deferred<string>();

		assert.equal(await edgeCached(ctx, "checks", () => github.promise, HOUR / 4, HOUR), "old");
		assert.equal(ctx.pending.length, 1);
		github.resolve("new");
		await Promise.all(ctx.pending);
	});

	it("waits for the first read when nothing is stored", async () => {
		const kv = memoryKv();
		const ctx = context(kv);

		assert.equal(await edgeCached(ctx, "releases", async () => "new"), "new");
		assert.equal(ctx.pending.length, 0);
		assert.equal(JSON.parse(kv.values.get("releases") ?? "null").value, "new");
	});

	it("answers null when nothing is stored and the read fails", async (t) => {
		t.mock.method(console, "error", () => {});
		const ctx = context(memoryKv());

		assert.equal(
			await edgeCached(ctx, "releases", () => Promise.reject(new Error("github 500"))),
			null,
		);
	});
});
