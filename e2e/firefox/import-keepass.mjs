#!/usr/bin/env node
// A KeePass database opens on Firefox, in a worker of the importing page's own. Firefox half of
// e2e/extension/import-keepass.spec.ts's "deriving the key in WASM".
//
// Manual, not CI: it wants a stock Firefox (see driver.mjs). Build first:
//
//   pnpm --filter @vault/platform-extension build:firefox
//   FIREFOX_BINARY=/path/to/firefox node e2e/firefox/import-keepass.mjs

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, literal, OPENER_PAGE, serve, waitFor } from "./driver.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(here, "../../clients/extension/src/fixtures/imports/kdbx4.kdbx");

const server = await serve({ "*": { body: OPENER_PAGE } });
const firefox = await launch();
let failed = 0;
const check = (ok, what) => {
	if (!ok) failed++;
	console.log(`${ok ? "pass" : "FAIL"}  ${what}`);
};
try {
	const [tab] = (await firefox.contexts()).map((c) => c.context);
	const opener = `http://localhost:${server.port}/`;
	await firefox.createVault(tab, opener);
	const options = await firefox.openExtensionPage(tab, opener, "options.html?screen=import");
	const run = (expression) => firefox.evaluate(options, expression);
	const text = () => run("document.body.innerText");
	await waitFor(async () => /KeePass \(\.kdbx\)/.test(await text()), "the import screen");

	// Hand the KeePass card the file, as its picker would.
	const b64 = readFileSync(FIXTURE).toString("base64");
	await run(`(() => {
		const card = [...document.querySelectorAll("label")].find((l) => /KeePass \\(\\.kdbx\\)/.test(l.textContent));
		const input = card.querySelector('input[type="file"]');
		const bytes = Uint8Array.from(atob(${literal(b64)}), (c) => c.charCodeAt(0));
		const files = new DataTransfer();
		files.items.add(new File([bytes], "kdbx4.kdbx"));
		input.files = files.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
		return true;
	})()`);
	const password = `document.querySelector('input[type="password"]')`;
	await waitFor(() => run(`!!${password}`), "the password step");
	await firefox.clickElement(options, password);
	await firefox.type(options, "123456");
	await firefox.clickElement(
		options,
		`[...document.querySelectorAll("button")].find((b) => /Open database/i.test(b.textContent) && !b.disabled)`,
	);
	const opened = await waitFor(
		async () => /Import \d+ items?/.test(await text()),
		"the preview",
		60_000,
	).catch(() => false);
	check(opened, "a KeePass database opens");
} catch (error) {
	failed++;
	console.error(error);
} finally {
	await firefox.quit();
	await server.close();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
