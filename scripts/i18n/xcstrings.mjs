// String Catalog (.xcstrings) adapter, for the iOS and macOS AutoFill extensions. A catalog is
// JSON: each key holds per-language "localizations". We fill missing target-language entries from the
// source value. No-ops until the Swift UI is migrated off hardcoded Text() to a
// String Catalog (see notes in the i18n plan). Idempotent.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { SOURCE, XCSTRINGS } from "./locales.mjs";
import { forEachLocale, translateBatch } from "./ollama.mjs";
import { termsFor } from "./po.mjs";

const unit = (value) => ({ stringUnit: { state: "translated", value } });

export async function run() {
	for (const path of XCSTRINGS) await runOne(path);
}

async function runOne(catalog) {
	console.log(`• String Catalog ${catalog}`);
	if (!existsSync(catalog)) {
		console.log("  no Localizable.xcstrings yet (migrate Swift UI first) — skipping");
		return;
	}
	const cat = JSON.parse(readFileSync(catalog, "utf8"));
	const src = cat.sourceLanguage ?? SOURCE;
	const keys = Object.keys(cat.strings ?? {});

	await forEachLocale(async ({ code, name }) => {
		// A key needs translating when it has no localization for this locale.
		const pending = keys.filter((k) => {
			const loc = cat.strings[k].localizations ?? {};
			return !loc[code];
		});
		if (!pending.length) {
			console.log(`  ${code}: up to date`);
			return;
		}
		// Source text is the key itself unless an explicit source localization exists.
		const sources = pending.map(
			(k) => cat.strings[k].localizations?.[src]?.stringUnit?.value ?? k,
		);
		console.log(`  ${code}: translating ${pending.length}…`);
		// Core's words too, or a sheet calls a passkey what the app never does ("Usar una passkey").
		const translated = await translateBatch([name, termsFor(code)].filter(Boolean).join(". "), sources);
		pending.forEach((k, i) => {
			const entry = cat.strings[k];
			entry.localizations = entry.localizations ?? {};
			entry.localizations[code] = unit(translated[i]);
		});
		console.log(`  ${code}: wrote ${pending.length}`);
	});
	writeFileSync(catalog, `${JSON.stringify(cat, null, 2)}\n`);
}
