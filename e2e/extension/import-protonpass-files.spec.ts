import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";
import {
	createVault,
	downloadAttachment,
	expectUnlocked,
	optionsUrl,
	POPOUT_SIZE,
	popupUrl,
} from "./helpers";

const dir = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(dir, "../../clients/extension/src/fixtures/imports/protonpass-files.zip");

// Proton names each file with a hash of its vault and file ids; the parser is unit-tested, but
// only this shows the files sealed onto their logins under the names they had in Proton.
test("imports a Proton Pass export's files and every website", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await createVault(page, extensionId);

	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	const card = page
		.locator("label")
		.filter({ hasText: /Proton Pass/ })
		.first();
	await card.locator('input[type="file"]').setInputFiles(FIXTURE);
	await expect(page.getByText(/· 2 attachments$/)).toBeVisible();
	await page.getByRole("button", { name: /Import 2 items/i }).click();
	await expect(page.getByText(/2 attachments came with them/i)).toBeVisible();

	const popup = await context.newPage();
	await popup.setViewportSize(POPOUT_SIZE);
	await popup.goto(`${popupUrl(extensionId)}?detached=1`);
	await expectUnlocked(popup);
	expect((await downloadAttachment(popup, "Test", "sample.pdf")).toString()).toBe(
		"fake sample pdf",
	);
	expect((await downloadAttachment(popup, "youtube.com", "README")).toString()).toBe("fake readme");

	// Each website keeps the rule it had: never autofill on the first, that host only on the second.
	await popup.getByText("youtube.com", { exact: true }).click();
	await popup.getByRole("button", { name: "Edit entry" }).click();
	const websites = popup.getByLabel("Website URL", { exact: true });
	await expect(websites.first()).toHaveValue("https://youtube.com/");
	const gears = popup.getByRole("button", { name: "Match detection" });
	await gears.first().click();
	await expect(popup.getByRole("radio", { name: /^Never/ })).toBeChecked();
	await gears.first().click();
	await gears.nth(1).click();
	await expect(popup.getByRole("radio", { name: /^On this host only/ })).toBeChecked();
});
