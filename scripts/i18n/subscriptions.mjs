// App Store subscription text (SUBSCRIPTIONS_DIR): translated from en-US the way the listing is,
// and again whenever the English it came from changes (source-hash.mjs), so a manual fix survives
// until then. Each language calls the mailbox what the app does there, read from its catalog.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_STORE_LOCALES, PO_CATALOG, SUBSCRIPTIONS_DIR, subscriptionLimit } from "./locales.mjs";
import { fitToLimit, forEachLocale, translateText } from "./ollama.mjs";
import { flushSources, recordSource, sourceChanged } from "./source-hash.mjs";

export async function run() {
	console.log("• App Store subscriptions");
	const src = join(SUBSCRIPTIONS_DIR, "en-US");
	if (!existsSync(src)) {
		console.log("  no en-US source — skipping");
		return;
	}
	const files = readdirSync(src).filter((f) => f.endsWith(".txt"));
	await forEachLocale(async ({ code, name, appStore }) => {
		const dir = join(SUBSCRIPTIONS_DIR, appStore);
		mkdirSync(dir, { recursive: true });
		const mailbox = catalogEntry(code, "Mailbox");
		let wrote = 0;
		for (const file of files) {
			const target = join(dir, file);
			const en = readFileSync(join(src, file), "utf8");
			if (existsSync(target) && !sourceChanged(target, en)) continue;
			const limit = subscriptionLimit(file);
			let value = await translateText(
				name,
				en.trim(),
				`This is the ${file.endsWith(".description.txt") ? "description" : "display name"} of ` +
					`an auto-renewing App Store subscription to Bramble Mailbox, the app's encrypted ` +
					`sync service, shown when buying it and in the subscription settings. At most ` +
					`${limit} characters.` +
					(mailbox ? ` The app calls the mailbox "${mailbox}"; use that word for it.` : ""),
			);
			if (value.length > limit) value = await fitToLimit(name, value, limit, "text");
			writeFileSync(target, value);
			recordSource(target, en);
			wrote++;
		}
		console.log(`  ${appStore}: ${wrote ? `wrote ${wrote} file(s)` : "up to date"}`);
	}, APP_STORE_LOCALES);
	flushSources();
}

function catalogEntry(code, msgid) {
	const po = PO_CATALOG(code);
	if (!existsSync(po)) return undefined;
	const match = readFileSync(po, "utf8").match(new RegExp(`^msgid "${msgid}"\\nmsgstr "(.+)"$`, "m"));
	return match?.[1];
}
