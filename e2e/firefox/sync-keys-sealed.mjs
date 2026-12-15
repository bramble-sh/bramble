#!/usr/bin/env node
// The Firefox half of sync/keys-at-rest.spec.ts: the event page seals this device's sync keys under
// the vault's key, signs nothing while the vault is locked, and opens them again after an unlock.
//
// Manual, not CI: it wants a stock Firefox (see driver.mjs). Build first:
//
//   pnpm --filter @vault/platform-extension build:firefox
//   FIREFOX_BINARY=/path/to/firefox node e2e/firefox/sync-keys-sealed.mjs

import { launch, literal, OPENER_PAGE, STRONG_PW, serve, waitFor } from "./driver.mjs";

const server = await serve({ "*": { body: OPENER_PAGE } });
const opener = `http://localhost:${server.port}/`;
const browser = await launch();
const failures = [];
const check = (ok, what) => {
	console.log(`${ok ? "pass" : "FAIL"}  ${what}`);
	if (!ok) failures.push(what);
};

try {
	const tab = (await browser.contexts())[0].context;
	await browser.createVault(tab, opener);
	const page = await browser.openExtensionPage(tab, opener, "options.html");
	const send = (type, payload) =>
		browser.evaluate(page, `browser.runtime.sendMessage(${literal({ type, payload })})`);
	const sign = () => send("SYNC_SIGN_ENTRY", { canonical: "entry" });

	const device = await send("SYNC_DEVICE_PUBKEY");
	const signing = await send("SYNC_SIGNING_PUBKEY");
	check(device?.ok && signing?.ok, "both keys made");

	const stored = await browser.evaluate(page, "browser.storage.local.get(null)");
	const record = (prefix) =>
		Object.entries(stored).find(([k]) => k.startsWith(`${prefix}:`))?.[1] ?? {};
	for (const [prefix, publicKey] of [
		["sync.deviceKeypair", device?.data],
		["sync.signingKey", signing?.data],
	]) {
		const r = record(prefix);
		check(
			r.publicKey === publicKey &&
				Array.isArray(r.sealed) &&
				r.sealed.length === 1 &&
				Object.keys(r).length === 2,
			`${prefix} is stored sealed, with nothing else beside its public key`,
		);
	}
	check((await sign())?.ok === true, "signs while unlocked");

	const popup = await browser.openExtensionPage(tab, opener, "popup.html");
	const lockButton = `document.querySelector('[aria-label="Lock vault"]')`;
	await waitFor(() => browser.evaluate(popup, `!!${lockButton}`), "the open vault");
	await browser.clickElement(popup, lockButton);
	await waitFor(
		() => browser.evaluate(popup, `!!document.querySelector('input[type="password"]')`),
		"the unlock form",
	);
	check((await sign())?.ok === false, "refuses to sign while locked");

	await browser.clickElement(popup, `document.querySelector('input[type="password"]')`);
	await browser.type(popup, STRONG_PW);
	await browser.clickElement(
		popup,
		`[...document.querySelectorAll("button")].find((b) => /^Unlock( Vault)?$/.test(b.textContent.trim()))`,
	);
	await waitFor(() => browser.evaluate(popup, `!!${lockButton}`), "the unlocked vault", 30_000);
	check((await sign())?.ok === true, "signs again after an unlock");
} finally {
	await browser.quit();
	await server.close();
}

if (failures.length) {
	console.error(`${failures.length} failed`);
	process.exit(1);
}
console.log("all passed");
