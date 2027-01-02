#!/usr/bin/env node
// A copied secret leaves Firefox's clipboard when its time is up. The clear runs in the background
// page, which never has focus. Reading the clipboard back takes a permission Bramble doesn't ask
// for, so this runs a copy of the build whose manifest has it. Headless only: a visible Firefox
// uses the computer's own clipboard.
//
// Manual, not CI: it wants a stock Firefox (see driver.mjs). Build first:
//
//   pnpm --filter @vault/platform-extension build:firefox
//   FIREFOX_BINARY=/path/to/firefox node e2e/firefox/clipboard-clear.mjs

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const copy = mkdtempSync(path.join(tmpdir(), "bramble-clipboard-"));
cpSync(path.resolve(here, "../../clients/extension/dist-firefox"), copy, { recursive: true });
const manifestPath = path.join(copy, "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.permissions.push("clipboardRead");
writeFileSync(manifestPath, JSON.stringify(manifest));
process.env.BRAMBLE_EXTENSION = copy;
delete process.env.HEADED;
const { launch, OPENER_PAGE, serve, waitFor } = await import("./driver.mjs");

const ALARM = "vault:clipboard-clear";
const server = await serve({ "*": { body: OPENER_PAGE } });
const firefox = await launch();
let failed = 0;
try {
	const [tab] = (await firefox.contexts()).map((c) => c.context);
	const opener = `http://localhost:${server.port}/`;
	const page = await firefox.openExtensionPage(tab, opener, "options.html");
	const read = () => firefox.evaluate(page, "navigator.clipboard.readText()");
	await firefox.evaluate(page, `navigator.clipboard.writeText("s3cr3t").then(() => true)`);
	// Another tab in front, so no page of the add-on has focus either.
	await firefox.activate(tab);
	if ((await read()) !== "s3cr3t") throw new Error("the copy can't be read back");
	await firefox.evaluate(page, `browser.alarms.create("${ALARM}", { when: Date.now() }) ?? true`);
	const cleared = await waitFor(async () => (await read()) === "", "an empty clipboard").catch(
		() => false,
	);
	if (!cleared) failed++;
	console.log(`${cleared ? "pass" : "FAIL"}  a copied secret leaves the clipboard when its time is up`);
} catch (error) {
	failed++;
	console.error(error);
} finally {
	await firefox.quit();
	await server.close();
	rmSync(copy, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
