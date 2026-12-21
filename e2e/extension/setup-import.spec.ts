import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	createVault,
	downloadAttachment,
	expectUnlocked,
	lockToPicker,
	openPopup,
	optionsUrl,
	POPOUT_SIZE,
	popupUrl,
	STRONG_PW,
	seedExampleLogin,
	selectVault,
} from "./helpers";

const dir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) =>
	path.join(dir, "../../clients/extension/src/fixtures/imports", name);

/** The setup screen's "Restore or import" tab, with another app's export picked from it. */
async function pickExport(page: Page, app: RegExp, file: string) {
	await page.getByRole("button", { name: "Restore or import", exact: true }).click();
	const card = page.locator("label").filter({ hasText: app }).first();
	await card.locator('input[type="file"]').setInputFiles(fixture(file));
}

/** The master password for the vault the import creates, then its emergency code. */
async function createWith(page: Page) {
	await page.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await page.getByLabel("Confirm master password", { exact: true }).fill(STRONG_PW);
	await page.getByRole("button", { name: "Create vault", exact: true }).click();
	await page.getByRole("button", { name: /I've saved it/i }).click();
	await expect(page.getByRole("heading", { name: /Vault ready/i })).toBeVisible();
}

// Someone arriving from another manager sets up their first vault from its export: the file is
// read before the vault exists, and the vault is created already holding it, files included.
test("a first vault is created holding another app's export, attachments included", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await page.goto(optionsUrl(extensionId));
	await expect(page.locator("#root")).not.toBeEmpty();
	await pickExport(page, /1Password/, "onepassword-files.1pux");
	await expect(page.getByText(/· 2 attachments$/)).toBeVisible();
	await createWith(page);
	await expect(page.getByText("Imported 2 items", { exact: true })).toBeVisible();

	const popup = await context.newPage();
	await popup.setViewportSize(POPOUT_SIZE);
	await popup.goto(`${popupUrl(extensionId)}?detached=1`);
	await expectUnlocked(popup);
	expect((await downloadAttachment(popup, "Bank", "statement.pdf")).toString()).toBe(
		"fake bank statement",
	);
});

// Adding a vault while another is open: the import goes into the vault it created, never the one
// that was open when the file was read. createVault returns before the app has moved to the new
// vault, and a write made then lands in the old one.
test("an export imported as an added vault lands in that vault, not the open one", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await popup.close();

	const page = await context.newPage();
	await page.goto(optionsUrl(extensionId));
	await expect(page.getByRole("heading", { name: /Add a vault/i })).toBeVisible();
	await pickExport(page, /KeePass \(\.kdbx\)/, "kdbx4.kdbx");
	await page
		.getByLabel(/password/i)
		.first()
		.fill("123456");
	await page.getByRole("button", { name: /Open database/i }).click();
	await expect(page.getByText(/items ready to import/i)).toBeVisible({ timeout: 30_000 });
	await page.getByLabel(/Vault name/i).fill("KeePass");
	await createWith(page);

	const added = await context.newPage();
	await openPopup(added, extensionId);
	await expectUnlocked(added);
	await expect(added.getByTestId("active-vault-label")).toHaveText("KeePass");
	await expect(added.getByText("GitHub").first()).toBeVisible();
	await expect(added.getByText("Example Login")).toHaveCount(0);

	await lockToPicker(added);
	await selectVault(added, /Vault 1/);
	await expect(added.getByText("Example Login")).toBeVisible();
	await expect(added.getByText("GitHub")).toHaveCount(0);
});
