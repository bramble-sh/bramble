// Lingui's own message compiler, the one `lingui compile` runs on every translation. A message it
// can't compile is left out of that locale's compiled catalog, and since release builds keep only
// each message's id, the user then sees the bare id ("UuuMCm") instead of the sentence.
// `lingui compile` only prints a warning and still exits 0, so the checks call the compiler
// themselves: i18n-check.mjs on every catalog, ollama.mjs on each translation as it arrives.

import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

let compile;

/**
 * Lingui's compiler, loaded on first use rather than when this file loads: release.ts imports it
 * through the translation code, and the release jobs that only sign or publish install no
 * packages. Resolved from @lingui/cli's own folder, where pnpm puts the version it compiles with:
 * the package isn't a dependency of the scripts themselves, and @lingui/cli exports no
 * package.json. `require` of an ES module is synchronous in Node 22.12 and later, so messageError
 * stays a plain function.
 */
function compiler() {
	if (!compile) {
		const cli = realpathSync(
			fileURLToPath(new URL("../../node_modules/@lingui/cli", import.meta.url)),
		);
		compile = createRequire(`${cli}/`)("@lingui/message-utils/compileMessage").compileMessageOrThrow;
	}
	return compile;
}

/** Why Lingui can't compile `message`, or null when it can. */
export function messageError(message) {
	// Outside the try: a compiler that can't load is an error of its own, not a broken message.
	const run = compiler();
	try {
		run(message);
		return null;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

/**
 * Whether a translation stops at a quotation mark it opened: the model wrote a quote it didn't
 * escape, and everything after it was lost. German closes a quotation with “, which opens one
 * everywhere else.
 */
export function cutShort(source, translation) {
	const end = translation.trimEnd();
	if (/[„«]$/.test(end) || (end.endsWith("“") && !end.includes("„"))) return true;
	const odd = (s) => s.split('"').length % 2 === 0;
	return end.endsWith('"') && odd(end) && !odd(source);
}
