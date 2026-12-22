// Android store-listing fastlane metadata. English (en-US) is the hand-authored source of
// truth for the Android listing; the other locales are AI-translated from it, idempotently (an
// existing target file is left alone, so manual edits and prior translations win). This mirrors the
// iOS adapter (fastlane.mjs); the difference is that Android's English is written FOR Android
// (e.g. "your browser", "fingerprint or face") rather than projected from the iOS listing.
//
// Run via `pnpm i18n:native` (translation needs Ollama running, or a DEEPSEEK_API_KEY).
// Editing the English is enough: the next run re-translates the locales that came from it.
//
//   en-US/title.txt               the listing's name, which F-Droid search reads: seeded from English
//                                 once, then each locale's own ("Bramble: Passwort-Manager")
//   en-US/short_description.txt   Play summary (<=80 chars), translated
//   en-US/full_description.txt    translated
//   en-US/changelogs/current.txt  hand-authored, en-US only (snapshotted to <versionCode>.txt at
//                                 release; the client falls back to en-US for other locales)
// A target is rewritten only when the English it was translated from changed (source-hash.mjs).

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ANDROID_FASTLANE_DIR, fdroidDir, repo } from "./locales.mjs";
import { forEachLocale, translateText } from "./ollama.mjs";
import { flushSources, recordSource, sourceChanged } from "./source-hash.mjs";

const SOURCE = "en-US";
const SEARCH = "title.txt";
const TXT = ["title.txt", "short_description.txt", "full_description.txt"];
const ICON_SRC = repo(
	"clients/mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon~ios-marketing.png",
);

export async function run() {
	console.log("• Android fastlane metadata");
	const src = join(ANDROID_FASTLANE_DIR, SOURCE);
	if (!existsSync(src)) {
		console.log("  no en-US source — author it first");
		return;
	}
	await forEachLocale(async (locale) => {
		const { name } = locale;
		const dir = fdroidDir(locale);
		const dst = join(ANDROID_FASTLANE_DIR, dir);
		mkdirSync(dst, { recursive: true });
		let wrote = 0;
		for (const file of TXT) {
			const from = join(src, file);
			const target = join(dst, file);
			if (!existsSync(from)) continue;
			const en = readFileSync(from, "utf8");
			if (file === SEARCH) {
				if (!existsSync(target)) {
					writeFileSync(target, en);
					wrote++;
				}
				continue;
			}
			// Present AND still matching the English it came from: leave it (a manual fix wins).
			if (existsSync(target) && !sourceChanged(target, en)) continue;
			writeFileSync(target, await translateText(name, en));
			recordSource(target, en);
			wrote++;
		}
		console.log(`  ${dir}: ${wrote ? `wrote ${wrote} file(s)` : "up to date"}`);
	});
	flushSources();
	// Icon (once). A listing without one falls back to the APK launcher icon.
	const iconDst = join(ANDROID_FASTLANE_DIR, SOURCE, "images", "icon.png");
	if (!existsSync(iconDst) && existsSync(ICON_SRC)) {
		mkdirSync(join(ANDROID_FASTLANE_DIR, SOURCE, "images"), { recursive: true });
		copyFileSync(ICON_SRC, iconDst);
		console.log("  en-US/images/icon.png: seeded from the App Store marketing icon");
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run();
