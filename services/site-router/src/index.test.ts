import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { type Env, isAppPath, route, toVisitor } from "./index.ts";

const env: Env = {
	APP_ORIGIN: "https://bramble-website-chc.pages.dev",
	MARKETING_ORIGIN: "https://bramble-marketing.pages.dev",
};

/** A stand-in for both Pages projects: records each request and answers from `answer`. */
function backends(answer: (url: URL, request: Request) => Response = () => new Response("ok")) {
	const seen: Request[] = [];
	const get = async (request: Request) => {
		seen.push(request);
		return answer(new URL(request.url), request);
	};
	return { seen, get };
}

describe("site router", () => {
	it("sends the help center, account, legal pages and app endpoints to the app side", () => {
		for (const path of [
			"/docs",
			"/docs.html",
			"/docs/add-a-device",
			"/docs/search.json",
			"/account",
			"/account/",
			"/account.html",
			"/account/paid",
			"/privacy",
			"/privacy.html",
			"/support",
			"/transparency",
			"/audit",
			"/code-signing",
			"/diagnose-linux.sh",
			"/install-cli.sh",
			"/desktop/latest.json",
			"/ios/latest.json",
			"/android/latest.json",
			"/whats-new/desktop/0.27.0",
			"/api/version/desktop",
			"/api/downloads/android",
			"/api/checks",
			"/latest/android",
			"/.well-known/apple-app-site-association",
			"/.well-known/matrix/server",
			"/_app/Layout.BaRiuuDm.css",
		]) {
			assert.ok(isAppPath(path), path);
		}
	});

	it("sends everything else to the marketing pages, near misses included", () => {
		for (const path of [
			"/",
			"/index.html",
			"/mailbox",
			"/donate",
			"/ethos",
			"/blog",
			"/blog/whats-new-2026-11-20",
			"/blog/releases.json",
			"/rss.xml",
			"/favicon.ico",
			"/site.webmanifest",
			"/robots.txt",
			"/funding.json",
			"/qr/monero.svg",
			"/_astro/index.Cq1x.css",
			"/docsearch",
			"/privacy-old",
			"/accounts",
			"/desktop",
			"/install-cli.shx",
			"/no-such-page",
		]) {
			assert.ok(!isAppPath(path), path);
		}
	});

	it("forwards the path, query, method, headers and body, but not the visitor's Host", async () => {
		const { seen, get } = backends();
		await route(
			new Request("https://bramble.sh/api/checks?x=1", {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Test": "kept" },
				body: '{"a":1}',
			}),
			env,
			get,
		);
		const [sent] = seen;
		assert.equal(sent?.url, "https://bramble-website-chc.pages.dev/api/checks?x=1");
		assert.equal(sent?.method, "POST");
		assert.equal(sent?.headers.get("X-Test"), "kept");
		assert.equal(sent?.headers.get("Host"), null);
		assert.equal(await sent?.text(), '{"a":1}');
		assert.equal(sent?.redirect, "manual");
	});

	it("passes the answer back as is, without the pages.dev noindex", async () => {
		const { get } = backends(
			() =>
				new Response("{}", {
					status: 200,
					headers: {
						"Access-Control-Allow-Origin": "*",
						"Cache-Control": "public, max-age=300",
						"X-Robots-Tag": "noindex",
					},
				}),
		);
		const res = await route(new Request("https://bramble.sh/ios/latest.json"), env, get);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
		assert.equal(res.headers.get("Cache-Control"), "public, max-age=300");
		assert.equal(res.headers.get("X-Robots-Tag"), null);
		assert.equal(await res.text(), "{}");
	});

	it("points a redirect to either pages.dev address back at the visitor's address", async () => {
		const { get } = backends(
			(url) =>
				new Response(null, {
					status: 302,
					headers: { Location: `${env.APP_ORIGIN}/blog/whats-new-2026-11-20${url.search}` },
				}),
		);
		const res = await route(
			new Request("https://www.bramble.sh/whats-new/desktop/0.27.0"),
			env,
			get,
		);
		assert.equal(res.status, 302);
		assert.equal(res.headers.get("Location"), "https://www.bramble.sh/blog/whats-new-2026-11-20");
	});

	it("leaves a relative or outside redirect alone", () => {
		const visitor = new URL("https://bramble.sh/privacy.html");
		assert.equal(toVisitor("/privacy", visitor, env), "/privacy");
		const github = "https://github.com/bramble-sh/bramble/releases";
		assert.equal(toVisitor(github, visitor, env), github);
		assert.equal(
			toVisitor(`${env.MARKETING_ORIGIN}/mailbox`, visitor, env),
			"https://bramble.sh/mailbox",
		);
	});

	it("shows the marketing pages' answer for an app path the app side doesn't have", async () => {
		const { seen, get } = backends((url) =>
			url.origin === env.APP_ORIGIN
				? new Response("not found", { status: 404 })
				: new Response("home page", { status: 200 }),
		);
		const res = await route(new Request("https://bramble.sh/docs/renamed-article"), env, get);
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "home page");
		assert.deepEqual(
			seen.map((r) => r.url),
			[`${env.APP_ORIGIN}/docs/renamed-article`, `${env.MARKETING_ORIGIN}/docs/renamed-article`],
		);
	});

	it("keeps a 404 from a post, rather than showing a page", async () => {
		const { seen, get } = backends(() => new Response("not found", { status: 404 }));
		const res = await route(
			new Request("https://bramble.sh/api/nothing", { method: "POST", body: "x" }),
			env,
			get,
		);
		assert.equal(res.status, 404);
		assert.equal(seen.length, 1);
	});

	it("answers bramble.sh and www.bramble.sh, and no other address", () => {
		const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
		assert.match(config, /"workers_dev": false/);
		const patterns = [...config.matchAll(/"pattern":\s*"([^"]+)"/g)].map((m) => m[1]);
		assert.deepEqual(patterns, ["bramble.sh", "www.bramble.sh"]);
	});

	it("sends every file in the app side's public folder to the app side", () => {
		const pages = new Set(["_headers", "_redirects", "_routes.json"]);
		const entries = readdirSync(new URL("../../../website/public", import.meta.url), {
			withFileTypes: true,
		}).filter((e) => !pages.has(e.name));
		for (const e of entries) {
			const path = e.isDirectory() ? `/${e.name}/x` : `/${e.name}`;
			assert.ok(isAppPath(path), `${path} would be answered by the marketing pages`);
		}
	});
});
