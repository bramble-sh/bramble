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

// A 1Password export holds Personal, Shared and Work. Setup makes a vault of each one kept, all
// under the one master password and the one emergency code it shows.
test("an export with several vaults sets up a vault for each one kept, under one code", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await page.goto(optionsUrl(extensionId));
	await expect(page.locator("#root")).not.toBeEmpty();
	await pickExport(page, /1Password/, "onepassword-vaults.1pux");
	await expect(page.getByText(/This export has 3 vaults/)).toBeVisible();
	// The box is drawn over a hidden input, so the click goes to its label, as a user's would.
	await page.getByText("Shared", { exact: true }).click();
	await expect(page.getByRole("checkbox", { name: /Shared/ })).not.toBeChecked();
	await expect(page.getByText(/All 2 vaults get the master password/)).toBeVisible();
	await page.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await page.getByLabel("Confirm master password", { exact: true }).fill(STRONG_PW);
	await page.getByRole("button", { name: "Create vault", exact: true }).click();
	await expect(page.getByText("This code opens all 2 vaults you just made.")).toBeVisible();
	const code = (await page.locator("code").textContent())?.trim() ?? "";
	expect(code).not.toBe("");
	await page.getByRole("button", { name: /I've saved it/i }).click();
	await expect(page.getByRole("heading", { name: "Vaults ready" })).toBeVisible();
	await expect(page.getByText("Personal: 3 items")).toBeVisible();
	await expect(page.getByText("Work: 1 item")).toBeVisible();

	// The last one made is open; Shared was never made.
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Work");
	await expect(popup.getByText("Amazon").first()).toBeVisible();
	await lockToPicker(popup);
	await expect(popup.getByRole("button", { name: /Shared/ })).toHaveCount(0);

	// The first one opens with the same code.
	await popup.getByRole("button", { name: /Personal/ }).click();
	await popup.getByRole("button", { name: "Unlock with emergency code" }).click();
	await popup.getByLabel("Emergency code").fill(code);
	await popup.getByRole("button", { name: "Unlock", exact: true }).click();
	await expectUnlocked(popup);
	// An emergency-code unlock opens on the master password, to change it; the list is a step away.
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await expect(popup.getByText("GitHub").first()).toBeVisible();
	await expect(popup.getByText("Amazon")).toHaveCount(0);
});

// A Proton Pass export writes every vault the user owns: here Personal, Work, 家族, a second
// Personal, Old (only trash) and Travel (empty). Setup offers the four with something in them, and
// each file comes back under its own name, undone with its own vault's share id.
test("a Proton Pass export's vaults each become a vault, files and repeated names included", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await page.goto(optionsUrl(extensionId));
	await expect(page.locator("#root")).not.toBeEmpty();
	await pickExport(page, /Proton Pass/, "protonpass-vaults.zip");
	await expect(page.getByText(/This export has 4 vaults/)).toBeVisible();
	await expect(page.getByRole("checkbox", { name: /Personal/ })).toHaveCount(2);
	await expect(page.getByRole("checkbox", { name: /Old|Travel/ })).toHaveCount(0);
	await page.getByText("Work", { exact: true }).click();
	await expect(page.getByRole("checkbox", { name: /Work/ })).not.toBeChecked();
	await expect(page.getByText(/All 3 vaults get the master password/)).toBeVisible();
	await page.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await page.getByLabel("Confirm master password", { exact: true }).fill(STRONG_PW);
	await page.getByRole("button", { name: "Create vault", exact: true }).click();
	await expect(page.getByText("This code opens all 3 vaults you just made.")).toBeVisible();
	const code = (await page.locator("code").textContent())?.trim() ?? "";
	expect(code).not.toBe("");
	await page.getByRole("button", { name: /I've saved it/i }).click();
	await expect(page.getByRole("heading", { name: "Vaults ready" })).toBeVisible();
	await expect(page.getByText("Personal: 1 item")).toBeVisible();
	await expect(page.getByText("家族: 1 item")).toBeVisible();
	await expect(page.getByText("Personal: 2 items")).toBeVisible();

	// The second Personal, made last, is open, holding its own sample.pdf.
	const popup = await context.newPage();
	await popup.setViewportSize(POPOUT_SIZE);
	await popup.goto(`${popupUrl(extensionId)}?detached=1`);
	await expectUnlocked(popup);
	await expect(popup.getByText("Library").first()).toBeVisible();
	await expect(popup.getByText("Test", { exact: true })).toHaveCount(0);
	expect((await downloadAttachment(popup, "Forum", "sample.pdf")).toString()).toBe(
		"fake forum pdf",
	);
	await lockToPicker(popup);
	await expect(popup.getByRole("button", { name: /Personal/ })).toHaveCount(2);
	await expect(popup.getByRole("button", { name: /Work|Old|Travel/ })).toHaveCount(0);

	// 家族 opens with the same code, under its own name.
	await popup.getByRole("button", { name: /家族/ }).click();
	await popup.getByRole("button", { name: "Unlock with emergency code" }).click();
	await popup.getByLabel("Emergency code").fill(code);
	await popup.getByRole("button", { name: "Unlock", exact: true }).click();
	await expectUnlocked(popup);
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await expect(popup.getByTestId("active-vault-label")).toHaveText("家族");
	await expect(popup.getByText("Kenji's school portal").first()).toBeVisible();
});
