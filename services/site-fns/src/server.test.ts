// The site functions off Pages: website/functions' own handlers behind a small Node server, the
// KV cache in a file. Outside calls (GitHub, Apple, the blog index) are stubbed.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileKv } from "./kv.ts";
import { startServer } from "./server.ts";

let dir: string;
let base: string;
let close: () => Promise<void>;
let outside: string[] = [];
let answer: (url: string) => Response = () => new Response("down", { status: 503 });
const realFetch = globalThis.fetch;

before(async () => {
	dir = await mkdtemp(join(tmpdir(), "site-fns-"));
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.startsWith(base)) return realFetch(input, init);
		outside.push(url);
		return answer(url);
	}) as typeof fetch;
	({ url: base, close } = await startServer({ PORT: "0", DATA_DIR: dir }));
});
after(async () => {
	await close();
	globalThis.fetch = realFetch;
	await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
	outside = [];
	answer = () => new Response("down", { status: 503 });
});

/** As Caddy forwards a visitor's request: the public host and scheme in headers. */
const get = (path: string) =>
	fetch(`${base}${path}`, {
		redirect: "manual",
		headers: { "X-Forwarded-Host": "bramble.sh", "X-Forwarded-Proto": "https" },
	});

test("what's new sends the apps to the release's post, on the public address", async () => {
	answer = (url) =>
		url === "https://bramble.sh/blog/releases.json"
			? Response.json({ "0.28.0-desktop": "/blog/whats-new-2026-12-20-site-icons" })
			: new Response("no", { status: 404 });
	const res = await get("/whats-new/desktop/0.28.0");
	assert.equal(res.status, 302);
	assert.equal(
		res.headers.get("location"),
		"https://bramble.sh/blog/whats-new-2026-12-20-site-icons",
	);
});

test("an unknown platform is the function's own 404, and an unknown path is the server's", async () => {
	const res = await get("/latest/nope");
	assert.equal(res.status, 404);
	assert.deepEqual(await res.json(), { error: "unknown platform" });
	assert.equal((await get("/elsewhere")).status, 404);
	assert.deepEqual(outside, []);
});

test("the iOS listing is read from Apple once, then served from the cache", async () => {
	answer = (url) =>
		url.startsWith("https://itunes.apple.com/lookup")
			? Response.json({
					results: [{ version: "1.30.0", trackViewUrl: "https://apps.apple.com/x" }],
				})
			: new Response("no", { status: 404 });
	const first = await get("/ios/latest.json");
	assert.equal(first.status, 200);
	assert.equal(((await first.json()) as { version?: string }).version, "1.30.0");
	answer = () => new Response("down", { status: 503 });
	const second = await get("/ios/latest.json");
	assert.equal(((await second.json()) as { version?: string }).version, "1.30.0");
	assert.equal(outside.filter((u) => u.includes("itunes")).length, 1);
});

test("checks with GitHub unreachable and nothing cached answer 503", async () => {
	const res = await get("/api/checks");
	assert.equal(res.status, 503);
});

test("the cache survives a restart", async () => {
	const a = await fileKv(join(dir, "kv-test.json"));
	await a.put("k", JSON.stringify({ stored: 1, value: "v" }));
	const b = await fileKv(join(dir, "kv-test.json"));
	assert.deepEqual(await b.get("k", "json"), { stored: 1, value: "v" });
	assert.equal(await b.get("missing", "json"), null);
});

test("the README's badges answer as on Pages, and an unknown one is the function's 404", async () => {
	const version = await get("/api/version/nope");
	assert.equal(version.status, 404);
	assert.deepEqual(await version.json(), { error: "unknown platform" });
	const downloads = await get("/api/downloads/nope");
	assert.equal(downloads.status, 404);
	// With GitHub down and nothing cached, a badge that says so, not an error.
	const unavailable = await get("/api/version/desktop");
	assert.equal(unavailable.status, 200);
	assert.match(await unavailable.text(), /unavailable/);
});

test("a name every object has is not a platform", async () => {
	for (const name of ["constructor", "__proto__", "toString"])
		for (const path of ["/api/version", "/api/downloads", "/latest"]) {
			const res = await get(`${path}/${name}`);
			assert.equal(res.status, 404, `${path}/${name}`);
			assert.deepEqual(await res.json(), { error: "unknown platform" });
		}
	assert.deepEqual(outside, []);
});

test("a malformed escape in a path names nothing: 404, not 500", async () => {
	const res = await get("/latest/%zz");
	assert.equal(res.status, 404);
	assert.deepEqual(outside, []);
});

test("a failed write doesn't fail the writes after it", async () => {
	const kv = await fileKv(join(dir, "no-such-folder", "kv.json"));
	await assert.rejects(kv.put("a", "1"));
	const ok = await fileKv(join(dir, "kv-ok.json"));
	await ok.put("a", "1");
	// The same store, once its folder exists, writes again.
	const { mkdir } = await import("node:fs/promises");
	await mkdir(join(dir, "no-such-folder"));
	await kv.put("b", "2");
	const reread = await fileKv(join(dir, "no-such-folder", "kv.json"));
	assert.equal(await reread.get("b", "json"), 2);
});
