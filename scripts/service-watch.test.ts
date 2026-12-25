// node --test scripts/service-watch.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	type AuditEntry,
	auditFindings,
	type Binding,
	childEnv,
	configFindings,
	type Live,
	moduleName,
	parseJsonc,
	routeCovers,
	SERVICES,
	type Service,
	uploadedMap,
	type WranglerConfig,
	watchedPattern,
} from "./service-watch.ts";

const mailbox = SERVICES.mailbox as Service;
const relay = SERVICES.relay as Service;
const router = SERVICES["site-router"] as Service;

const D1 = "3621c1aa-3235-49e2-9b4b-038e437bd486";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ZONE = "fedcba9876543210fedcba9876543210";

const config: WranglerConfig = {
	name: "bramble-mailbox",
	compatibility_date: "2026-10-26",
	routes: [{ pattern: "mailbox.bramble.sh", custom_domain: true }],
	workers_dev: false,
	preview_urls: false,
	d1_databases: [{ binding: "DB", database_name: "bramble-mailbox", database_id: D1 }],
	r2_buckets: [{ binding: "BODIES", bucket_name: "bramble-mailbox-bodies", jurisdiction: "eu" }],
	ratelimits: [{ name: "MAILBOX_LIMIT", namespace_id: "1001", simple: { limit: 600, period: 60 } }],
	triggers: { crons: ["17 * * * *"] },
	secrets: { required: ["ACCOUNT_KEY"] },
	vars: { RETENTION_MAX_DAYS: "365" },
	observability: { enabled: true, logs: { invocation_logs: false }, traces: { enabled: false } },
};

/** As the versions, settings, domains, routes and subdomain endpoints answered on 2026-12-01. */
const live = (): Live => ({
	runtime: { compatibility_date: "2026-10-26" },
	bindings: [
		{ name: "ACCOUNT_KEY", type: "secret_text" },
		{ name: "RETENTION_MAX_DAYS", text: "365", type: "plain_text" },
		{
			bucket_name: "bramble-mailbox-bodies",
			jurisdiction: "eu",
			name: "BODIES",
			type: "r2_bucket",
		},
		{ database_id: D1, id: D1, name: "DB", type: "d1" },
		{
			name: "MAILBOX_LIMIT",
			namespace_id: "1001",
			simple: { limit: 600, period: 60 },
			type: "ratelimit",
		},
	],
	settings: {
		logpush: false,
		tail_consumers: [],
		placement: {},
		observability: {
			enabled: true,
			logs: { invocation_logs: false },
			traces: { enabled: false },
		},
	},
	crons: ["17 * * * *"],
	domains: [
		{
			hostname: "example.org",
			service: "another-project",
			environment: "production",
			enabled: true,
		},
		{
			hostname: "mailbox.bramble.sh",
			service: "bramble-mailbox",
			environment: "production",
			enabled: true,
		},
		{
			hostname: "mailbox-sandbox.bramble.sh",
			service: "bramble-mailbox-sandbox",
			environment: "production",
		},
	],
	routes: [],
	subdomain: { enabled: false, previews_enabled: false },
});

const failures = (l: Live, c = config) =>
	configFindings(c, l, mailbox)
		.filter((x) => !x.ok)
		.map((x) => x.text);

describe("parseJsonc", () => {
	it("drops comments and trailing commas, not text inside strings", () => {
		const text = `{
			// a comment
			"url": "https://example.org/a//b", /* block */ "glob": "a/*b*/c",
			"quote": "say \\"hi\\" // still a string",
			"list": [1, 2,],
		}`;
		assert.deepEqual(parseJsonc(text), {
			url: "https://example.org/a//b",
			glob: "a/*b*/c",
			quote: 'say "hi" // still a string',
			list: [1, 2],
		});
	});

	it("reads the mailbox's wrangler.jsonc", () => {
		const c = parseJsonc(
			readFileSync(new URL("../services/mailbox/wrangler.jsonc", import.meta.url), "utf8"),
		) as WranglerConfig;
		assert.equal(c.name, "bramble-mailbox");
		assert.ok(c.d1_databases?.length);
	});
});

describe("configFindings", () => {
	it("passes the Worker as deployed", () => {
		assert.deepEqual(failures(live()), []);
		assert.equal(configFindings(config, live(), mailbox).length, 3);
	});

	it("names each binding that differs, appears or goes missing", () => {
		const l = live();
		l.bindings = l.bindings
			.filter((b) => b.name !== "ACCOUNT_KEY")
			.map((b) => (b.name === "RETENTION_MAX_DAYS" ? { ...b, text: "3650" } : b));
		l.bindings.push({ name: "BILLING", type: "service", service: "elsewhere" } as Binding);
		assert.deepEqual(failures(l), [
			"binding RETENTION_MAX_DAYS differs from wrangler.jsonc",
			"binding ACCOUNT_KEY is in wrangler.jsonc but not live",
			"binding BILLING (service) is live but not in wrangler.jsonc",
		]);
	});

	it("fails anything that would read its requests", () => {
		const l = live();
		l.settings = {
			...l.settings,
			tail_consumers: [{ service: "tail" }],
			logpush: true,
			observability: { enabled: true, logs: { invocation_logs: true }, traces: { enabled: true } },
		};
		assert.deepEqual(failures(l), [
			"a Tail Worker receives its events",
			"Logpush is on for the Worker",
			"invocation logs are on (they hold the URL)",
			"traces are on (they hold the URL)",
		]);
	});

	it("fails a route over its address, a second address, or the address given away", () => {
		const l = live();
		l.routes = [{ pattern: "*.bramble.sh/*", script: "interceptor" }];
		l.domains.push({
			hostname: "mb.example.org",
			service: "bramble-mailbox",
			environment: "production",
		});
		assert.deepEqual(failures(l), [
			"route *.bramble.sh/* covers mailbox.bramble.sh (to interceptor)",
			"this Worker also answers at mb.example.org",
		]);
		const moved = live();
		const domain = moved.domains[1];
		if (domain) domain.service = "interceptor";
		assert.deepEqual(failures(moved), [
			"mailbox.bramble.sh is not this Worker's custom domain alone",
		]);
	});

	it("fails a setting it doesn't compare, a changed cron and a workers.dev address", () => {
		const l = live();
		l.crons = [];
		l.subdomain = { enabled: true, previews_enabled: false };
		const c = { ...config, kv_namespaces: [] } as WranglerConfig;
		assert.deepEqual(failures(l, c), [
			"wrangler.jsonc sets kv_namespaces, which this check doesn't compare",
			"cron is none, not 17 * * * *",
			"its workers.dev address is not as wrangler.jsonc sets it",
		]);
	});
});

describe("configFindings for the relay", () => {
	// Since 2026-12-24 the relay runs on app1, and its Worker is only the forwarder for the address
	// older apps use (wrangler.forwarder.jsonc); self-hosters still deploy wrangler.jsonc.
	const relayConfig = parseJsonc(
		readFileSync(
			new URL("../services/nostr-relay/cf-worker/wrangler.forwarder.jsonc", import.meta.url),
			"utf8",
		),
	) as WranglerConfig;
	const vars = Object.entries(relayConfig.vars ?? {}).map(([name, text]) => ({
		name,
		type: "plain_text",
		text,
	}));
	/** The forwarder as the API answers for it: its key, its upstream, no custom domain. */
	const relayLive = (): Live => ({
		runtime: { compatibility_date: relayConfig.compatibility_date, migration_tag: "v2" },
		bindings: [...vars, { name: "FORWARDER_KEY", type: "secret_text" }],
		settings: {
			logpush: false,
			tail_consumers: [],
			placement: {},
			observability: {
				enabled: true,
				logs: { invocation_logs: false },
				traces: { enabled: false },
			},
		},
		crons: [],
		domains: [],
		routes: [],
		subdomain: { enabled: true, previews_enabled: false },
	});
	const relayFailures = (l: Live) =>
		configFindings(relayConfig, l, relay)
			.filter((x) => !x.ok)
			.map((x) => x.text);

	it("passes the forwarder at its workers.dev address alone, with its key", () => {
		assert.deepEqual(relayFailures(relayLive()), []);
	});

	it("fails a lost key, a secret it doesn't name, or an older migration", () => {
		const l = relayLive();
		l.bindings = l.bindings.filter((b) => b.name !== "FORWARDER_KEY");
		l.bindings.push({ name: "TURN_KEY_API_TOKEN", type: "secret_text" });
		l.runtime.migration_tag = "v1";
		assert.deepEqual(relayFailures(l), [
			"binding FORWARDER_KEY is in wrangler.jsonc but not live",
			"binding TURN_KEY_API_TOKEN (secret_text) is live but not in wrangler.jsonc",
			"Durable Object migration is v1, not v2",
		]);
	});

	it("fails relay.bramble.sh left on it, preview URLs on, and workers.dev off", () => {
		const l = relayLive();
		l.domains = [
			{
				hostname: "relay.bramble.sh",
				service: "bramble-relay",
				environment: "production",
				enabled: true,
			},
		];
		l.subdomain = { enabled: false, previews_enabled: true };
		assert.deepEqual(relayFailures(l), [
			"this Worker also answers at relay.bramble.sh",
			"its workers.dev address is not as wrangler.jsonc sets it",
			"preview URLs are not as wrangler.jsonc sets them",
		]);
	});

	it("watches its Durable Object namespaces and its workers.dev address", () => {
		const re = watchedPattern(relayConfig, relay, ["8944f8515d004491b89ea478b5c3ed4e"]);
		assert.ok(
			re.test(
				"/accounts/x/workers/durable_objects/namespaces/8944f8515d004491b89ea478b5c3ed4e/objects",
			),
		);
		assert.ok(re.test(`{"hostname":"bramble-relay.example.workers.dev"}`));
		assert.ok(re.test("/accounts/x/workers/scripts/bramble-relay/secrets"));
		assert.ok(!re.test("/accounts/x/workers/scripts/bramble-mailbox"));
	});
});

describe("configFindings for the site router", () => {
	const routerConfig = parseJsonc(
		readFileSync(new URL("../services/site-router/wrangler.jsonc", import.meta.url), "utf8"),
	) as WranglerConfig;
	/** As the API answers for bramble-site-router once service-deploy.yml has deployed it. */
	const routerLive = (): Live => ({
		runtime: { compatibility_date: routerConfig.compatibility_date },
		bindings: Object.entries(routerConfig.vars ?? {}).map(([name, text]) => ({
			name,
			type: "plain_text",
			text,
		})),
		settings: {
			logpush: false,
			tail_consumers: [],
			placement: {},
			observability: {
				enabled: false,
				logs: { invocation_logs: false },
				traces: { enabled: false },
			},
		},
		crons: [],
		domains: [
			{ hostname: "bramble.sh", service: "bramble-site-router", environment: "production" },
			{ hostname: "www.bramble.sh", service: "bramble-site-router", environment: "production" },
			{ hostname: "mailbox.bramble.sh", service: "bramble-mailbox", environment: "production" },
		],
		routes: [],
		subdomain: { enabled: false, previews_enabled: false },
	});
	const routerFailures = (l: Live) =>
		configFindings(routerConfig, l, router)
			.filter((x) => !x.ok)
			.map((x) => x.text);

	it("passes the router on bramble.sh and www.bramble.sh, with nothing logging its requests", () => {
		assert.deepEqual(routerFailures(routerLive()), []);
	});

	it("fails www.bramble.sh given to another Worker, or a route over bramble.sh", () => {
		const moved = routerLive();
		moved.domains = moved.domains.map((d) =>
			d.hostname === "www.bramble.sh" ? { ...d, service: "something-else" } : d,
		);
		assert.ok(routerFailures(moved).some((f) => f.includes("www.bramble.sh")));
		const routed = routerLive();
		routed.routes = [{ pattern: "bramble.sh/*", script: "something-else" }];
		assert.ok(routerFailures(routed).some((f) => f.includes("route bramble.sh/*")));
	});

	it("fails Workers Logs switched on", () => {
		const logged = routerLive();
		logged.settings = { ...logged.settings, observability: { enabled: true } };
		assert.ok(routerFailures(logged).some((f) => f.includes("Workers Logs")));
	});

	it("watches its script and both addresses, not the mailbox's or the website's Pages project", () => {
		const re = watchedPattern(routerConfig, router);
		for (const s of [
			"/accounts/x/workers/scripts/bramble-site-router/deployments",
			`{"hostname":"bramble.sh"}`,
			`{"hostname":"www.bramble.sh"}`,
		])
			assert.ok(re.test(s), s);
		for (const s of [
			`{"hostname":"mailbox.bramble.sh"}`,
			"/accounts/x/pages/projects/bramble-website",
		])
			assert.ok(!re.test(s), s);
	});
});

describe("routeCovers", () => {
	it("matches exact and wildcard hosts, on any path", () => {
		assert.ok(routeCovers("mailbox.bramble.sh/*", "mailbox.bramble.sh"));
		assert.ok(routeCovers("*.bramble.sh/v1/*", "mailbox.bramble.sh"));
		assert.ok(routeCovers("*bramble.sh/*", "mailbox.bramble.sh"));
		assert.ok(routeCovers("https://mailbox.bramble.sh/x", "mailbox.bramble.sh"));
		assert.ok(!routeCovers("relay.bramble.sh/*", "mailbox.bramble.sh"));
		assert.ok(!routeCovers("bramble.sh/*", "mailbox.bramble.sh"));
	});
});

describe("moduleName", () => {
	it("is the entry file's name, as wrangler names the bundle", () => {
		assert.equal(moduleName({ main: "src/index.ts" }), "index.js");
		assert.equal(moduleName({ main: "src/forwarder-worker.ts" }), "forwarder-worker.js");
		assert.equal(moduleName({}), "index.js");
	});
});

describe("uploadedMap", () => {
	it("rewrites sources from the output folder to the project, as wrangler uploads them", () => {
		const built = {
			version: 3,
			sourceRoot: "/tmp/out",
			sources: [
				"../work/node_modules/zod/index.js",
				"../work/services/mailbox/src/worker/index.ts",
			],
			sourcesContent: ["a", "b"],
			names: [],
			mappings: "AAAA",
		};
		assert.deepEqual(uploadedMap(built, "/tmp/out", "/tmp/work/services/mailbox"), {
			version: 3,
			file: "index.js",
			sources: ["../../node_modules/zod/index.js", "src/worker/index.ts"],
			sourcesContent: ["a", "b"],
			names: [],
			mappings: "AAAA",
		});
	});
});

describe("watchedPattern", () => {
	const re = watchedPattern(config, mailbox);
	it("matches the mailbox's script, database, bucket and address", () => {
		for (const s of [
			`/accounts/x/workers/scripts/bramble-mailbox/deployments`,
			`/accounts/x/d1/database/${D1}/query`,
			`/accounts/x/r2/buckets/bramble-mailbox-bodies`,
			`{"hostname":"mailbox.bramble.sh"}`,
		])
			assert.ok(re.test(s), s);
	});
	it("does not match the sandbox's", () => {
		for (const s of [
			"/accounts/x/workers/scripts/bramble-mailbox-sandbox",
			"/accounts/x/r2/buckets/bramble-mailbox-sandbox-bodies",
			`{"hostname":"mailbox-sandbox.bramble.sh"}`,
		])
			assert.ok(!re.test(s), s);
	});
});

describe("auditFindings", () => {
	const DEPLOY = "deploy-token-id";
	const at = (time: string) => Date.parse(time);
	const entry = (
		uri: string,
		over: {
			type?: string;
			method?: string;
			result?: string;
			time?: string;
			actor?: AuditEntry["actor"];
			resource?: unknown;
		} = {},
	): AuditEntry & { actor: { email?: string; ip_address?: string } } => ({
		action: {
			type: over.type ?? "update",
			result: over.result ?? "success",
			time: over.time ?? "2026-12-01T10:00:00Z",
		},
		actor: over.actor ?? { type: "user", context: "dash" },
		raw: {
			method: over.method ?? (over.type === "view" ? "GET" : "PUT"),
			uri: `${uri}?token=hidden`,
		},
		...(over.resource === undefined ? {} : { resource: over.resource }),
	});
	const person = {
		type: "user",
		context: "oauth",
		email: "someone@example.org",
		ip_address: "192.0.2.1",
	};
	const find = (entries: AuditEntry[]) =>
		auditFindings(entries, {
			watched: watchedPattern(config, mailbox),
			zoneId: ZONE,
			deployTokenId: DEPLOY,
			deployRuns: [{ from: at("2026-12-01T09:00:00Z"), to: at("2026-12-01T09:30:00Z") }],
			redact: (s) => s.replaceAll(ACCOUNT, "<account>").replaceAll(ZONE, "<zone>"),
			script: mailbox.script,
			boundBy: mailbox.boundBy,
		});
	const script = `/accounts/${ACCOUNT}/workers/scripts/bramble-mailbox`;

	it("lets an account token through inside a deploy run, and only there", () => {
		const account = { type: "account", context: "api_token" };
		const other = { ...account, token_id: "another-token", token_name: "other" };
		const inRun = "2026-12-01T09:10:00Z";
		assert.deepEqual(
			find([
				entry(`${script}/deployments`, { actor: account, time: inRun }),
				entry(`${script}/deployments`, { actor: { ...account, token_id: DEPLOY }, time: inRun }),
			]),
			[],
		);
		assert.deepEqual(
			find([
				entry(`${script}/deployments`, { actor: account, time: "2026-12-01T11:00:00Z" }),
				entry(`${script}/deployments`, { actor: other, time: inRun }),
			]),
			[
				"2026-12-01T11:00:00Z an account token, outside a deploy run: update PUT /accounts/<account>/workers/scripts/bramble-mailbox/deployments",
				`${inRun} account token "other": update PUT /accounts/<account>/workers/scripts/bramble-mailbox/deployments`,
			],
		);
	});

	it("reports a person's change without who they are", () => {
		const [line, ...rest] = find([entry(`${script}/content`, { actor: person })]);
		assert.equal(rest.length, 0);
		assert.equal(
			line,
			"2026-12-01T10:00:00Z a person (oauth): update PUT /accounts/<account>/workers/scripts/bramble-mailbox/content",
		);
		assert.ok(
			!line?.includes("someone") && !line?.includes("192.0.2.1") && !line?.includes("hidden"),
		);
	});

	it("reports reads of the stored data and started tails, not views of the Worker", () => {
		assert.deepEqual(
			find([
				entry(`${script}/settings`, { type: "view" }),
				entry(`/accounts/${ACCOUNT}/d1/database/${D1}/query`, { type: "view" }),
				entry(`${script}/tails`, { type: "view" }),
				entry(`${script}/tails`, { type: "view", method: "POST" }),
			]),
			[
				`2026-12-01T10:00:00Z a person (dash): view GET /accounts/<account>/d1/database/${D1}/query`,
				"2026-12-01T10:00:00Z a person (dash): view POST /accounts/<account>/workers/scripts/bramble-mailbox/tails",
			],
		);
	});

	it("reports zone rules, Logpush and Cloudflare staff; skips other Workers, the system and failures", () => {
		assert.deepEqual(
			find([
				entry(`/zones/${ZONE}/rulesets/abc/rules`),
				entry(`/accounts/${ACCOUNT}/logpush/jobs`, { type: "create" }),
				entry(`${script}/settings`, { actor: { type: "cloudflare_admin" } }),
				entry(`/zones/other-zone/rulesets/abc`),
				entry(`/accounts/${ACCOUNT}/workers/scripts/bramble-mailbox-sandbox`),
				entry(`/accounts/${ACCOUNT}/workers/scripts/another-project`),
				entry(`${script}/settings`, { actor: { type: "system" } }),
				entry(`${script}/settings`, { result: "failure" }),
			]),
			[
				"2026-12-01T10:00:00Z a person (dash): update PUT /zones/<zone>/rulesets/abc/rules",
				"2026-12-01T10:00:00Z a person (dash): create PUT /accounts/<account>/logpush/jobs",
				"2026-12-01T10:00:00Z Cloudflare staff: update PUT /accounts/<account>/workers/scripts/bramble-mailbox/settings",
			],
		);
	});
});

describe("auditFindings for a Worker bound to the mailbox", () => {
	const find = (uri: string, resource: unknown) =>
		auditFindings(
			[
				{
					action: { type: "create", result: "success", time: "2026-12-05T05:08:16Z" },
					actor: { type: "user", context: "oauth" },
					raw: { method: "POST", uri },
					resource,
				},
			],
			{
				watched: watchedPattern(config, mailbox),
				zoneId: ZONE,
				deployTokenId: "deploy-token-id",
				deployRuns: [],
				redact: (s) => s.replaceAll(ACCOUNT, "<account>"),
				script: mailbox.script,
				boundBy: mailbox.boundBy,
			},
		);
	const billing = `/accounts/${ACCOUNT}/workers/scripts/bramble-billing/versions`;
	const accounts = {
		type: "service",
		name: "ACCOUNTS",
		service: "bramble-mailbox",
		entrypoint: "Accounts",
		environment: "production",
	};
	const bindings = (...more: unknown[]) => ({
		id: "bramble-billing",
		type: "worker_script",
		request: {
			metadata: { bindings: [{ type: "d1", name: "DB", id: "other-db" }, accounts, ...more] },
		},
	});

	it("lets billing's deploy through when its Accounts binding is all it names", () => {
		assert.deepEqual(find(billing, bindings()), []);
		// The same, with the request kept as a string of JSON.
		assert.deepEqual(find(billing, { request: JSON.stringify(bindings().request) }), []);
		assert.deepEqual(find(`/accounts/${ACCOUNT}/workers/scripts/bramble-billing`, bindings()), []);
	});

	it("reports billing binding the mailbox's data or classes, or another of its entrypoints", () => {
		for (const more of [
			{ type: "d1", name: "MAILBOX_DB", id: D1 },
			{ type: "r2_bucket", name: "B", bucket_name: "bramble-mailbox-bodies" },
			{
				type: "durable_object_namespace",
				name: "DO",
				class_name: "Mailbox",
				script_name: "bramble-mailbox",
			},
			{ type: "service", name: "FRONT", service: "bramble-mailbox" },
			{ type: "service", name: "X", service: "bramble-mailbox", entrypoint: "Admin" },
			{ type: "tail_consumer", service: "bramble-mailbox" },
		])
			assert.equal(find(billing, bindings(more)).length, 1, JSON.stringify(more));
	});

	it("reports any other Worker bound to the mailbox", () => {
		assert.deepEqual(
			find(`/accounts/${ACCOUNT}/workers/scripts/another-project/versions`, bindings()),
			[
				"2026-12-05T05:08:16Z a person (oauth): create POST /accounts/<account>/workers/scripts/another-project/versions",
			],
		);
	});
});

describe("childEnv", () => {
	it("keeps both tokens from the build's install scripts", () => {
		process.env.CLOUDFLARE_API_TOKEN = "cf-secret";
		process.env.GH_TOKEN = "gh-secret";
		const env = childEnv();
		assert.equal(env.CLOUDFLARE_API_TOKEN, undefined);
		assert.equal(env.GH_TOKEN, undefined);
		assert.equal(env.CI, "true");
		assert.equal(env.PATH, process.env.PATH);
	});
});
