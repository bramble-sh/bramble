import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";
import {
	createVault,
	enableIdentities,
	entryRow,
	expectUnlocked,
	openPopup,
	optionsUrl,
} from "./helpers";

const dir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) =>
	path.join(dir, "../../clients/extension/src/fixtures/imports", name);

// The parser's own rules are unit-tested in nordpass.test.ts. What is only reachable here is the
// whole path: the provider card, the file read, the preview's counts, and tags reaching the vault.
test("imports a NordPass CSV export end to end", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await createVault(page, extensionId);

	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	const card = page
		.locator("label")
		.filter({ hasText: /NordPass/ })
		.first();
	await expect(card).toBeVisible();
	await card.locator('input[type="file"]').setInputFiles(fixture("nordpass.csv"));

	// 6 rows in, 5 entries out: 2 logins, a card, a note and the personal info as a note. The
	// sixth row is the folder itself.
	await expect(page.getByRole("button", { name: /Import 5 items/i })).toBeVisible();
	await expect(
		page.getByText(/2 item\(s\) were in a NordPass folder, imported as tags/i),
	).toBeVisible();

	await page.getByRole("button", { name: /Import 5 items/i }).click();
	await expect(page.getByRole("heading", { name: /Imported 5 items/i })).toBeVisible();

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.getByLabel(/Search vault/i).fill("#work");
	await expect(popup.getByText("2 items", { exact: true })).toBeVisible();
});

// docs/identities.md, "Importing and exporting".
test("brings NordPass's personal info in as an identity, with identities on", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await enableIdentities(popup);

	const page = await context.newPage();
	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	const card = page
		.locator("label")
		.filter({ hasText: /NordPass/ })
		.first();
	await card.locator('input[type="file"]').setInputFiles(fixture("nordpass.csv"));

	await expect(page.getByText(/1 Identity\b/)).toBeVisible();
	await page.getByRole("button", { name: /Import 5 items/i }).click();
	await expect(page.getByRole("heading", { name: /Imported 5 items/i })).toBeVisible();

	await popup.reload();
	await expectUnlocked(popup);
	await entryRow(popup, "Home").click();
	await expect(popup.getByText(/1 Main Street/)).toBeVisible();
});

test("names NordPass when its export is given to the Google card", async ({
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
	await card.locator('input[type="file"]').setInputFiles(fixture("nordpass.csv"));

	await expect(page.getByText(/looks like an export from NordPass/i)).toBeVisible();
});
