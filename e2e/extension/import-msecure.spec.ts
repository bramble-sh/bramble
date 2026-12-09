import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";
import { createVault, expectUnlocked, openPopup, optionsUrl } from "./helpers";

const dir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) =>
	path.join(dir, "../../clients/extension/src/fixtures/imports", name);

// The parser's own rules are unit-tested in msecure.test.ts. What is only reachable here is the
// whole path: the provider card, the file read, the preview's counts, and tags reaching the vault.
test("imports an mSecure CSV export end to end", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await createVault(page, extensionId);

	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	const card = page
		.locator("label")
		.filter({ hasText: /mSecure/ })
		.first();
	await expect(card).toBeVisible();
	await card.locator('input[type="file"]').setInputFiles(fixture("msecure.csv"));

	// 5 records in, 5 entries out: 2 logins, a card, and the Wi-Fi item and a note as notes.
	await expect(page.getByRole("button", { name: /Import 5 items/i })).toBeVisible();
	await page.getByRole("button", { name: /Import 5 items/i }).click();
	await expect(page.getByRole("heading", { name: /Imported 5 items/i })).toBeVisible();

	// "Personal,Shopping" is two tags on one item.
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	const search = popup.getByLabel(/Search vault/i);
	await search.fill("#personal");
	await expect(popup.getByText("3 items", { exact: true })).toBeVisible();
	await search.fill("#shopping");
	await expect(popup.getByText("1 item", { exact: true })).toBeVisible();
});

test("names mSecure when its export is given to the Google card", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);

	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	const card = page
		.locator("label")
		.filter({ hasText: /Google Password Manager/ })
		.first();
	await card.locator('input[type="file"]').setInputFiles(fixture("msecure.csv"));

	await expect(page.getByText(/looks like an export from mSecure/i)).toBeVisible();
});
