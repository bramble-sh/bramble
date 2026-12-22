// The App Store text of the in-app subscriptions, from fastlane/subscriptions/ (en-US is the
// source, `pnpm i18n:native` translates it) to App Store Connect:
//
//   fastlane subscriptions              # or: node scripts/asc-subscriptions.ts
//   fastlane subscriptions dry_run:true # or: node scripts/asc-subscriptions.ts --dry-run
//
// Writes the group's display name and each subscription's name and description in every
// language, creating or updating each localization. One App Store Connect has and the repo
// doesn't is left alone. The subscriptions themselves, their prices and their levels are made in
// App Store Connect; this only writes their words. Same API key and unlock as `fastlane metadata`.

import { sign } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AscApiKey, ascApiKey } from "./asc-api-key.ts";
import {
	APP_STORE_LOCALES,
	APP_STORE_MIRRORS,
	SUBSCRIPTIONS_DIR,
	subscriptionLimit,
} from "./i18n/locales.mjs";

const BUNDLE_ID = "app.bramble.mobile";
const API = "https://api.appstoreconnect.apple.com";

export type Words = { name: string; description: string };
/** Per App Store locale: the group's display name, and the words of each product id. */
export type Local = Map<string, { group: string; products: Map<string, Words> }>;
type Localization<T> = T & { id: string };
export type Remote = {
	groupId: string;
	group: Map<string, Localization<{ name: string }>>;
	products: Map<string, { id: string; localizations: Map<string, Localization<Words>> }>;
};
export type Op = { label: string; method: "POST" | "PATCH"; path: string; body: unknown };

/** Reads every locale's text; a missing file or one over Apple's cap is an error, not a gap. */
export function readLocal(dir = SUBSCRIPTIONS_DIR): Local {
	const src = join(dir, "en-US");
	const files = readdirSync(src).filter((f) => f.endsWith(".txt"));
	const productIds = files
		.filter((f) => f.endsWith(".name.txt"))
		.map((f) => `${BUNDLE_ID}.${f.slice(0, -".name.txt".length)}`);
	const read = (locale: string, file: string): string => {
		const path = join(dir, locale, file);
		if (!existsSync(path)) throw new Error(`${locale}/${file} is missing; run pnpm i18n:native`);
		const text = readFileSync(path, "utf8").trim();
		if (!text) throw new Error(`${locale}/${file} is empty`);
		if (text.length > subscriptionLimit(file))
			throw new Error(
				`${locale}/${file} is ${text.length} characters, over ${subscriptionLimit(file)}`,
			);
		return text;
	};
	const mirrors = new Map(APP_STORE_MIRRORS.map((m) => [m.appStore, m.from]));
	const locales = ["en-US", ...APP_STORE_LOCALES.map((l) => l.appStore), ...mirrors.keys()];
	const local: Local = new Map();
	for (const locale of locales) {
		const from = mirrors.get(locale) ?? locale;
		local.set(locale, {
			group: read(from, "group.txt"),
			products: new Map(
				productIds.map((id) => {
					const product = id.slice(BUNDLE_ID.length + 1);
					return [
						id,
						{
							name: read(from, `${product}.name.txt`),
							description: read(from, `${product}.description.txt`),
						},
					];
				}),
			),
		});
	}
	return local;
}

/** What to send so App Store Connect says what the repo does; nothing for what already matches. */
export function plan(local: Local, remote: Remote): Op[] {
	const ops: Op[] = [];
	for (const [locale, words] of local) {
		const group = remote.group.get(locale);
		if (!group) {
			ops.push({
				label: `${locale} group: add`,
				method: "POST",
				path: "/v1/subscriptionGroupLocalizations",
				body: {
					data: {
						type: "subscriptionGroupLocalizations",
						attributes: { locale, name: words.group },
						relationships: {
							subscriptionGroup: { data: { type: "subscriptionGroups", id: remote.groupId } },
						},
					},
				},
			});
		} else if (group.name !== words.group) {
			ops.push({
				label: `${locale} group: update`,
				method: "PATCH",
				path: `/v1/subscriptionGroupLocalizations/${group.id}`,
				body: {
					data: {
						type: "subscriptionGroupLocalizations",
						id: group.id,
						attributes: { name: words.group },
					},
				},
			});
		}
		for (const [productId, want] of words.products) {
			const product = remote.products.get(productId);
			if (!product) throw new Error(`${productId} isn't in App Store Connect; make it there first`);
			const have = product.localizations.get(locale);
			if (!have) {
				ops.push({
					label: `${locale} ${productId}: add`,
					method: "POST",
					path: "/v1/subscriptionLocalizations",
					body: {
						data: {
							type: "subscriptionLocalizations",
							attributes: { locale, ...want },
							relationships: { subscription: { data: { type: "subscriptions", id: product.id } } },
						},
					},
				});
			} else if (have.name !== want.name || have.description !== want.description) {
				ops.push({
					label: `${locale} ${productId}: update`,
					method: "PATCH",
					path: `/v1/subscriptionLocalizations/${have.id}`,
					body: { data: { type: "subscriptionLocalizations", id: have.id, attributes: want } },
				});
			}
		}
	}
	return ops;
}

/** An App Store Connect API token: ES256, 15 minutes (Apple allows up to 20). */
export function token(key: AscApiKey, now = Date.now()): string {
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const iat = Math.floor(now / 1000);
	const input = `${part({ alg: "ES256", kid: key.keyId, typ: "JWT" })}.${part({
		iss: key.issuerId,
		iat,
		exp: iat + 15 * 60,
		aud: "appstoreconnect-v1",
	})}`;
	const signature = sign("sha256", Buffer.from(input), { key: key.key, dsaEncoding: "ieee-p1363" });
	return `${input}.${signature.toString("base64url")}`;
}

type Resource = { id: string; attributes: Record<string, string> };

function client(bearer: string) {
	return async (method: string, path: string, body?: unknown): Promise<{ data: Resource[] }> => {
		const res = await fetch(`${API}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${bearer}`,
				...(body ? { "content-type": "application/json" } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		if (!res.ok) {
			const text = await res.text();
			let detail = text;
			try {
				detail = JSON.parse(text)
					.errors.map((e: { detail?: string; title?: string }) => e.detail ?? e.title)
					.join("; ");
			} catch {}
			throw new Error(`${method} ${path}: ${res.status} ${detail}`);
		}
		return res.json();
	};
}

async function fetchRemote(
	api: ReturnType<typeof client>,
	productIds: readonly string[],
): Promise<Remote> {
	const apps = await api("GET", `/v1/apps?filter[bundleId]=${BUNDLE_ID}`);
	const app = apps.data.find((a) => a.attributes.bundleId === BUNDLE_ID);
	if (!app) throw new Error(`no app ${BUNDLE_ID} in App Store Connect`);
	const found = new Map<string, { id: string; groupId: string }>();
	for (const group of (await api("GET", `/v1/apps/${app.id}/subscriptionGroups?limit=200`)).data) {
		const subs = await api("GET", `/v1/subscriptionGroups/${group.id}/subscriptions?limit=200`);
		for (const sub of subs.data)
			found.set(sub.attributes.productId, { id: sub.id, groupId: group.id });
	}
	const missing = productIds.filter((id) => !found.has(id));
	if (missing.length)
		throw new Error(`not in App Store Connect yet: ${missing.join(", ")}; make them there first`);
	const groups = new Set(productIds.map((id) => found.get(id)?.groupId));
	if (groups.size !== 1) throw new Error(`${productIds.join(", ")} should share one group`);
	const [groupId] = groups as Set<string>;
	const byLocale = <T>(list: Resource[], pick: (a: Resource["attributes"]) => T) =>
		new Map(list.map((r) => [r.attributes.locale, { id: r.id, ...pick(r.attributes) }]));
	const group = byLocale(
		(await api("GET", `/v1/subscriptionGroups/${groupId}/subscriptionGroupLocalizations?limit=200`))
			.data,
		(a) => ({ name: a.name }),
	);
	const products: Remote["products"] = new Map();
	for (const productId of productIds) {
		const { id } = found.get(productId) as { id: string };
		const list = await api("GET", `/v1/subscriptions/${id}/subscriptionLocalizations?limit=200`);
		products.set(productId, {
			id,
			localizations: byLocale(list.data, (a) => ({ name: a.name, description: a.description })),
		});
	}
	return { groupId, group, products };
}

async function main(): Promise<void> {
	const dryRun = process.argv.includes("--dry-run");
	const fail = (message: string): never => {
		console.error(message);
		process.exit(1);
	};
	const local = readLocal();
	const key = ascApiKey(fail) ?? fail("no App Store Connect API key; see docs/release-signing.md");
	const api = client(token(key));
	const productIds = [...(local.get("en-US")?.products.keys() ?? [])];
	const ops = plan(local, await fetchRemote(api, productIds));
	if (!ops.length) {
		console.log("App Store Connect already has this text in every language.");
		return;
	}
	for (const op of ops) {
		if (!dryRun) await api(op.method, op.path, op.body);
		console.log(`${dryRun ? "would " : ""}${op.label}`);
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main().catch((e) => {
		console.error((e as Error).message);
		process.exit(1);
	});
}
