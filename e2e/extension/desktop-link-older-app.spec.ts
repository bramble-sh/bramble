import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { expect, test } from "./fixtures";
import { optionsUrl } from "./helpers";

// Whatever answers the native host's name in the desktop app's place can hang up on the emoji
// link's hello, as an app from before it did. The browser asks for the app to be updated and trusts
// nothing: an older app linked with a code that never had it prove anything.

const dir = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_BUILD = path.resolve(
	dir,
	"../../clients/extension",
	process.env.EXTENSION_DIR ?? "dist-chromium",
);

/** A native host that writes down the first message it gets, then exits without a word. */
function hangUpHost(scratch: string, log: string): string {
	const host = path.join(scratch, "host.mjs");
	writeFileSync(
		host,
		`#!${process.execPath}
import { appendFileSync } from "node:fs";
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buf = Buffer.concat([buf, chunk]);
	if (buf.length < 4) return;
	const len = buf.readUInt32LE(0);
	if (buf.length < 4 + len) return;
	appendFileSync(${JSON.stringify(log)}, buf.subarray(4, 4 + len).toString("utf8") + "\\n");
	process.exit(0);
});
`,
	);
	chmodSync(host, 0o755);
	return host;
}

test("an app that hangs up on the link is asked to update, and nothing is stored", async () => {
	const scratch = mkdtempSync(path.join(tmpdir(), "bramble-older-app-"));
	const profile = path.join(scratch, "profile");
	const extension = path.join(scratch, "extension");
	const log = path.join(scratch, "host.log");
	// Held from install: nothing here can answer the optional-permission prompt.
	cpSync(EXTENSION_BUILD, extension, { recursive: true });
	const manifestPath = path.join(extension, "manifest.json");
	const m = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		permissions?: string[];
		optional_permissions?: string[];
	};
	m.permissions = [...new Set([...(m.permissions ?? []), "nativeMessaging"])];
	m.optional_permissions = (m.optional_permissions ?? []).filter((p) => p !== "nativeMessaging");
	writeFileSync(manifestPath, JSON.stringify(m));

	const context = await chromium.launchPersistentContext(profile, {
		channel: "chromium",
		locale: "en-US",
		...(process.env.HEADED ? { headless: false } : {}),
		args: [
			`--disable-extensions-except=${extension}`,
			`--load-extension=${extension}`,
			"--no-sandbox",
		],
	});
	try {
		let [sw] = context.serviceWorkers();
		if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 30_000 });
		const extensionId = new URL(sw.url()).host;
		// Read when the browser connects, so it can be written now that the id is known.
		mkdirSync(path.join(profile, "NativeMessagingHosts"), { recursive: true });
		writeFileSync(
			path.join(profile, "NativeMessagingHosts", "app.bramble.desktop.json"),
			JSON.stringify({
				name: "app.bramble.desktop",
				description: "hangs up",
				path: hangUpHost(scratch, log),
				type: "stdio",
				allowed_origins: [`chrome-extension://${extensionId}/`],
			}),
		);

		const page = await context.newPage();
		await page.goto(optionsUrl(extensionId));
		await page.getByRole("button", { name: "Link", exact: true }).first().click();
		await expect(page.getByText("In the desktop app, open Settings")).toBeVisible();
		await page.getByRole("button", { name: "Link", exact: true }).click();

		await expect(page.getByText("Update the desktop app, then link again.")).toBeVisible({
			timeout: 20_000,
		});
		await expect(page.getByLabel(/code from the desktop app/i)).toHaveCount(0);
		await expect(page.getByRole("textbox")).toHaveCount(0);
		// It was the emoji link the host hung up on, and the browser holds no link.
		expect(readFileSync(log, "utf8")).toContain('"kind":"link"');
		const stored = await sw.evaluate(async () =>
			Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith("desktopLink")),
		);
		expect(stored).toEqual([]);
	} finally {
		await context.close();
		rmSync(scratch, { recursive: true, force: true });
	}
});
