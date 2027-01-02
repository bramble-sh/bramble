#!/usr/bin/env node
// Add a security key in Firefox, then lock and unlock with it, against a real key. Playwright's
// Firefox has no virtual authenticator, so this is the only check of Firefox's security-key path.
// See docs/security-keys-desktop-firefox.md.
//
// Manual, not CI: it needs a stock Firefox 150+ (152+ and macOS 26.4+ on a Mac), a FIDO2 key with
// a PIN, and a person to enter the PIN and touch the key three times (create, read, unlock).
// Headed, because the OS dialog needs a real window. Build first:
//
//   pnpm --filter @vault/platform-extension build:firefox
//   HEADED=1 FIREFOX_BINARY=/path/to/firefox node e2e/firefox/security-key.mjs
//
// A Firefox started from a background process has no OS focus, and WebAuthn then fails at once
// with "CredentialsContainer request is not allowed". On a Mac the script raises the window first;
// elsewhere, click into it when asked.

import { execSync } from "node:child_process";
import {
	EXT_ORIGIN,
	launch,
	literal,
	OPENER_PAGE,
	STRONG_PW,
	serve,
	sleep,
	waitFor,
} from "./driver.mjs";

if (!process.env.HEADED) {
	console.error("Run with HEADED=1: the key's dialog needs a real window.");
	process.exit(2);
}

const server = await serve({ "*": { body: OPENER_PAGE } });
const firefox = await launch();
let failed = 0;
const check = (ok, what) => {
	if (!ok) failed++;
	console.log(`${ok ? "pass" : "FAIL"}  ${what}`);
};

/** Bring the test Firefox to the front on a Mac; WebAuthn refuses an unfocused document. */
function raise() {
	if (process.platform !== "darwin") return;
	try {
		const pid = execSync("pgrep -n -f -- '--no-remote --remote-debugging-port'").toString().trim();
		execSync(
			`osascript -e 'tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true'`,
		);
	} catch {
		console.log("      could not raise Firefox: click into its window");
	}
}

const button = (name) =>
	`[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === ${literal(name)} || b.getAttribute("aria-label") === ${literal(name)})`;

try {
	const [tab] = (await firefox.contexts()).map((c) => c.context);
	const opener = `http://localhost:${server.port}/`;
	await firefox.createVault(tab, opener);

	// The pop-out is a real window, so the ceremony runs in place there; the toolbar popup would
	// hand it to one anyway.
	const options = await firefox.openExtensionPage(tab, opener, "options.html");
	const vaultId = await firefox.evaluate(
		options,
		`browser.storage.session.get("vault.activeId").then((r) => r["vault.activeId"])`,
	);
	await firefox.evaluate(
		options,
		`browser.runtime.sendMessage({ type: "POPOUT_OPEN", payload: { handoff: ${JSON.stringify({ path: "/settings?tab=security", vaultId })} } })`,
	);
	const popout = (
		await waitFor(
			async () =>
				(await firefox.contexts()).find((c) => c.url.startsWith(`${EXT_ORIGIN}/popup.html?detached`)),
			"the pop-out",
		)
	).context;
	const text = () => firefox.evaluate(popout, "document.body.innerText");
	await waitFor(async () => /Additional unlock methods/i.test(await text()), "the Security tab in the pop-out");

	await firefox.clickElement(popout, button("Add"));
	await waitFor(() => firefox.evaluate(popout, `!!${button("Security key")}`), "Security key");
	await firefox.clickElement(popout, `document.querySelector('input[placeholder^="Name this key"]')`);
	await firefox.type(popout, "Firefox YubiKey");
	// Adding a key asks for the master password again.
	await firefox.clickElement(popout, `document.querySelector('[role="dialog"] input[type="password"]')`);
	await firefox.type(popout, STRONG_PW);
	raise();
	await waitFor(() => firefox.evaluate(popout, "document.hasFocus()"), "window focus", 60_000);
	console.log(">>> Adding the key: enter its PIN, touch it, then touch it again.");
	await firefox.clickElement(popout, button("Security key"));
	const added = await waitFor(
		async () => /Firefox YubiKey/.test(await text()) && !/Tap your key/.test(await text()),
		"the new key in the list",
		180_000,
	).catch(() => false);
	check(added, "the key is added");
	if (!added) console.log(await text());

	const labels = await firefox.evaluate(
		popout,
		`browser.storage.local.get("pref.securityKeyLabels").then((r) => Object.values(r["pref.securityKeyLabels"] ?? {}))`,
	);
	check(
		labels.some((l) => l.label === "Firefox YubiKey" && l.kind === "securityKey" && l.uv === true),
		"its label says the PIN was used",
	);

	await firefox.clickElement(popout, button("Lock vault"));
	await waitFor(() => firefox.evaluate(popout, `!!${button("Tap to unlock")}`), "the unlock screen");
	await sleep(500);
	raise();
	console.log(">>> Unlocking: enter the key's PIN and touch it.");
	await firefox.clickElement(popout, button("Tap to unlock"));
	const unlocked = await waitFor(
		() => firefox.evaluate(popout, `!!${button("Lock vault")}`),
		"the vault to unlock",
		120_000,
	).catch(() => false);
	check(unlocked, "the key unlocks the vault");
	if (!unlocked) console.log(await text());
} catch (error) {
	failed++;
	console.error(error);
} finally {
	await firefox.quit();
	await server.close();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
