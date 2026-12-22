// node --test scripts/asc-subscriptions.test.ts
//
// The subscriptions' App Store text: what the repo holds per language, and what has to be sent so
// App Store Connect says the same.

import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { type Local, plan, type Remote, readLocal, token } from "./asc-subscriptions.ts";
import { APP_STORE_LOCALES } from "./i18n/locales.mjs";

const SIX = "app.bramble.mobile.mailbox.6months";
const YEAR = "app.bramble.mobile.mailbox.1year";
const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tree(locales: string[], override: Record<string, string> = {}): string {
	const root = mkdtempSync(join(tmpdir(), "asc-subscriptions-"));
	dirs.push(root);
	for (const locale of locales) {
		mkdirSync(join(root, locale));
		const files: Record<string, string> = {
			"group.txt": `Mailbox ${locale}`,
			"mailbox.6months.name.txt": `6 months ${locale}`,
			"mailbox.6months.description.txt": `Sync ${locale}`,
			"mailbox.1year.name.txt": `1 year ${locale}`,
			"mailbox.1year.description.txt": `Sync ${locale}`,
		};
		for (const [file, text] of Object.entries(files))
			writeFileSync(join(root, locale, file), override[`${locale}/${file}`] ?? `${text}\n`);
	}
	return root;
}
const translated = ["en-US", ...APP_STORE_LOCALES.map((l: { appStore: string }) => l.appStore)];

describe("readLocal", () => {
	it("reads every language, and a mirror says what its source does", () => {
		const local = readLocal(tree(translated));
		assert.deepEqual([...local.keys()].sort(), [...translated, "es-MX", "pt-PT"].sort());
		assert.deepEqual(local.get("de-DE"), {
			group: "Mailbox de-DE",
			products: new Map([
				[YEAR, { name: "1 year de-DE", description: "Sync de-DE" }],
				[SIX, { name: "6 months de-DE", description: "Sync de-DE" }],
			]),
		});
		assert.equal(local.get("es-MX")?.group, "Mailbox es-ES");
		assert.equal(local.get("pt-PT")?.products.get(SIX)?.name, "6 months pt-BR");
	});

	it("refuses a language that lacks a file", () => {
		const root = tree(translated);
		rmSync(join(root, "ko", "mailbox.1year.description.txt"));
		assert.throws(() => readLocal(root), /ko\/mailbox\.1year\.description\.txt is missing/);
	});

	it("refuses text over Apple's cap", () => {
		const root = tree(translated, { "fr-FR/mailbox.6months.description.txt": "x".repeat(46) });
		assert.throws(
			() => readLocal(root),
			/fr-FR\/mailbox\.6months\.description\.txt is 46 characters, over 45/,
		);
		const name = tree(translated, { "it/mailbox.1year.name.txt": "x".repeat(31) });
		assert.throws(() => readLocal(name), /it\/mailbox\.1year\.name\.txt is 31 characters, over 30/);
	});
});

describe("plan", () => {
	const local: Local = new Map([
		[
			"en-US",
			{
				group: "Bramble Mailbox",
				products: new Map([[SIX, { name: "Mailbox, 6 months", description: "Sync" }]]),
			},
		],
		[
			"de-DE",
			{
				group: "Bramble-Postfach",
				products: new Map([[SIX, { name: "Postfach, 6 Monate", description: "Sync" }]]),
			},
		],
	]);
	const remote = (): Remote => ({
		groupId: "g1",
		group: new Map([["en-US", { id: "gl-en", name: "Bramble Mailbox" }]]),
		products: new Map([
			[
				SIX,
				{
					id: "s6",
					localizations: new Map([
						["en-US", { id: "sl-en", name: "Mailbox, 6 months", description: "Old" }],
						["de-DE", { id: "sl-de", name: "Postfach, 6 Monate", description: "Sync" }],
					]),
				},
			],
		]),
	});

	it("adds what's missing, updates what differs and leaves what matches", () => {
		assert.deepEqual(plan(local, remote()), [
			{
				label: `en-US ${SIX}: update`,
				method: "PATCH",
				path: "/v1/subscriptionLocalizations/sl-en",
				body: {
					data: {
						type: "subscriptionLocalizations",
						id: "sl-en",
						attributes: { name: "Mailbox, 6 months", description: "Sync" },
					},
				},
			},
			{
				label: "de-DE group: add",
				method: "POST",
				path: "/v1/subscriptionGroupLocalizations",
				body: {
					data: {
						type: "subscriptionGroupLocalizations",
						attributes: { locale: "de-DE", name: "Bramble-Postfach" },
						relationships: {
							subscriptionGroup: { data: { type: "subscriptionGroups", id: "g1" } },
						},
					},
				},
			},
		]);
	});

	it("renames the group and adds a subscription's missing language", () => {
		const r = remote();
		r.group.set("en-US", { id: "gl-en", name: "Mailbox" });
		r.group.set("de-DE", { id: "gl-de", name: "Bramble-Postfach" });
		r.products.get(SIX)?.localizations.delete("de-DE");
		r.products.get(SIX)?.localizations.set("en-US", {
			id: "sl-en",
			name: "Mailbox, 6 months",
			description: "Sync",
		});
		assert.deepEqual(
			plan(local, r).map((op) => [op.label, op.method, op.path]),
			[
				["en-US group: update", "PATCH", "/v1/subscriptionGroupLocalizations/gl-en"],
				[`de-DE ${SIX}: add`, "POST", "/v1/subscriptionLocalizations"],
			],
		);
		assert.deepEqual(plan(local, r)[1].body, {
			data: {
				type: "subscriptionLocalizations",
				attributes: { locale: "de-DE", name: "Postfach, 6 Monate", description: "Sync" },
				relationships: { subscription: { data: { type: "subscriptions", id: "s6" } } },
			},
		});
	});

	it("sends nothing when App Store Connect already matches", () => {
		const r = remote();
		r.group.set("de-DE", { id: "gl-de", name: "Bramble-Postfach" });
		r.products.get(SIX)?.localizations.set("en-US", {
			id: "sl-en",
			name: "Mailbox, 6 months",
			description: "Sync",
		});
		assert.deepEqual(plan(local, r), []);
	});

	it("refuses a subscription App Store Connect doesn't have", () => {
		const r = remote();
		r.products.delete(SIX);
		assert.throws(() => plan(local, r), /mailbox\.6months isn't in App Store Connect/);
	});
});

describe("token", () => {
	it("is an ES256 JWT for the App Store Connect API that the key's public half verifies", () => {
		const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
		const key = {
			keyId: "KEY123",
			issuerId: "issuer-1",
			key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		};
		const jwt = token(key, 1_700_000_000_000);
		const [header, payload, signature] = jwt.split(".");
		const json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
		assert.deepEqual(json(header), { alg: "ES256", kid: "KEY123", typ: "JWT" });
		assert.deepEqual(json(payload), {
			iss: "issuer-1",
			iat: 1_700_000_000,
			exp: 1_700_000_900,
			aud: "appstoreconnect-v1",
		});
		assert.ok(
			verify(
				"sha256",
				Buffer.from(`${header}.${payload}`),
				{ key: publicKey, dsaEncoding: "ieee-p1363" },
				Buffer.from(signature, "base64url"),
			),
		);
	});
});
