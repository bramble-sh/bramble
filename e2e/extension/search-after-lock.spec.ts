import type { BrowserContext } from "@playwright/test";
import { expect, test } from "./fixtures";
import { backgroundWorker, createVault, lock, openPopup, seedExampleLogin } from "./helpers";

const SEARCHED = "north-branch";

/** The keys in session storage whose value holds what was typed. */
async function keysHolding(context: BrowserContext, text: string): Promise<string[]> {
	const sw = await backgroundWorker(context);
	return sw.evaluate(async (needle) => {
		const all = await chrome.storage.session.get(null);
		return Object.keys(all).filter((key) => JSON.stringify(all[key]).includes(needle));
	}, text);
}

// The popup notes its screen, search text and all, so that one closed and opened again resumes there.
// One window only: they share the note, and a second one opening writes its own over it.
for (const elsewhere of [false, true]) {
	test(`locking ${elsewhere ? "elsewhere" : "in the popup"} drops what was typed in the search box`, async ({
		context,
		extensionId,
	}) => {
		await createVault(await context.newPage(), extensionId);
		const popup = await context.newPage();
		await openPopup(popup, extensionId);
		await seedExampleLogin(popup);

		await popup.getByLabel("Search vault").fill(SEARCHED);
		await expect.poll(() => keysHolding(context, SEARCHED)).toEqual(["popup.route"]);
		if (elsewhere) await popup.evaluate(() => chrome.runtime.sendMessage({ type: "CRYPTO_LOCK" }));
		else await lock(popup);
		await expect(popup.getByLabel("Master password", { exact: true })).toBeVisible();
		expect(await keysHolding(context, SEARCHED)).toEqual([]);
	});
}
