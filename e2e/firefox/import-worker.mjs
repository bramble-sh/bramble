#!/usr/bin/env node
// An import file is read in a worker on Firefox too: the worker starts (not the fallback on the
// page), a passkey's key is converted through the page, a parser's refusal reaches the user as it
// is, and another page of the add-on answers while a long file is read. Firefox half of
// e2e/extension/import-worker.spec.ts.
//
// Manual, not CI: it wants a stock Firefox (see driver.mjs). Build first:
//
//   pnpm --filter @vault/platform-extension build:firefox
//   FIREFOX_BINARY=/path/to/firefox node e2e/firefox/import-worker.mjs

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, literal, OPENER_PAGE, serve, waitFor } from "./driver.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
	readFileSync(path.resolve(here, "../../clients/extension/src/fixtures/imports", name)).toString(
		"base64",
	);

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

	/** A fresh import screen, its workers counted as they say they're ready. */
	async function importScreen() {
		const page = await firefox.openExtensionPage(tab, opener, "options.html?screen=import");
		const run = (expression) => firefox.evaluate(page, expression);
		await waitFor(async () => /Proton Pass/.test(await run("document.body.innerText")), "import");
		await run(`(() => {
			window.__ready = 0;
			const W = window.Worker;
			window.Worker = class extends W {
				constructor(url, options) {
					super(url, options);
					this.addEventListener("message", (e) => { if (e.data?.ready === true) window.__ready++; });
				}
			};
			return true;
		})()`);
		/** Hand the card whose text matches `card` the File that `file` (page code) makes. */
		const pick = (card, file) =>
			run(`(() => {
				const row = [...document.querySelectorAll("label")].find((l) => ${card}.test(l.textContent));
				const input = row.querySelector('input[type="file"]');
				const files = new DataTransfer();
				files.items.add(${file});
				input.files = files.files;
				input.dispatchEvent(new Event("change", { bubbles: true }));
				return true;
			})()`);
		const fromFixture = (name) =>
			`new File([Uint8Array.from(atob(${literal(fixture(name))}), (c) => c.charCodeAt(0))], ${literal(name)})`;
		const shows = (re, what, timeout = 30_000) =>
			waitFor(async () => re.test(await run("document.body.innerText")), what, timeout).catch(
				() => false,
			);
		return { page, run, pick, fromFixture, shows };
	}

	{
		const s = await importScreen();
		await s.pick("/Google Password Manager/", s.fromFixture("google.csv"));
		check(await s.shows(/Import \d+ items?/, "the preview"), "a CSV reaches the preview");
		check((await s.run("window.__ready")) === 1, "it was read in a worker");
		await firefox.close(s.page);
	}
	{
		const s = await importScreen();
		await s.pick("/Proton Pass/", s.fromFixture("protonpass-passkeys.zip"));
		check(
			await s.shows(/Import \d+ items?/, "the preview"),
			"a Proton export with passkeys reaches the preview",
		);
		check((await s.run("window.__ready")) === 1, "it was read in a worker");
		await firefox.close(s.page);
	}
	{
		const s = await importScreen();
		await s.pick("/Google Password Manager/", s.fromFixture("not-a-password-export.csv"));
		check(
			await s.shows(/doesn't look like an export from Google Password Manager/, "the refusal"),
			"a parser's refusal is shown as it is",
		);
		await firefox.close(s.page);
	}
	{
		// 64 Enpass items under a 300,000-folder chain: seconds of parsing, a small preview.
		const s = await importScreen();
		const other = await firefox.openExtensionPage(tab, opener, "popup.html");
		await waitFor(() => firefox.evaluate(other, "document.readyState === 'complete'"), "popup");
		await s.pick(
			"/Enpass/",
			`(() => {
				const depth = 300000;
				const folders = Array.from({ length: depth }, (_, i) => ({ uuid: "f" + i, parent_uuid: i === 0 ? "" : "f" + (i - 1), title: "L" + i }));
				const items = Array.from({ length: 64 }, (_, i) => ({
					uuid: "u" + i, title: "Deep " + i, category: "login", template_type: "login.default",
					trashed: 0, archived: 0, folders: ["f" + (depth - 1)],
					fields: [{ type: "password", label: "Password", value: "pw", sensitive: 1, deleted: 0, uid: 1 }],
				}));
				return new File([JSON.stringify({ folders, items })], "deep.json", { type: "application/json" });
			})()`,
		);
		const started = Date.now();
		let slowest = 0;
		let shown = false;
		while (!shown && Date.now() - started < 60_000) {
			const t = Date.now();
			shown = /Import 64 items/.test(await s.run("document.body.innerText"));
			await firefox.evaluate(other, "document.title");
			slowest = Math.max(slowest, Date.now() - t);
		}
		console.log(`      ${Date.now() - started} ms to the preview, slowest answer ${slowest} ms`);
		check(shown, "a long file reaches the preview");
		check(slowest < 1_000, "another page of the add-on answers meanwhile");
	}
} catch (error) {
	failed++;
	console.error(error);
} finally {
	await firefox.quit();
	await server.close();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
