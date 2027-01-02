import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	addLogin,
	addVirtualAuthenticator,
	backgroundWorker,
	createVault,
	enableTwoFactor,
	entryRow,
	gotoBackups,
	lock,
	openPopup,
	openSetup,
	pickBackup,
	STRONG_PW,
	unlock,
} from "./helpers";

// Two-factor for backups in the built extension: turned on in Settings with a key file and a
// security key, exported, and restored where the vault was never seen. The security key is CDP's,
// which lives on one page, so the restore runs in the page that added it.

const SWITCH = "Two-factor for backups";

/** Press what saves a file, and return where it landed. */
async function saved(page: Page, button: string): Promise<string> {
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		page.getByRole("button", { name: button, exact: true }).click(),
	]);
	const file = path.join(
		mkdtempSync(path.join(tmpdir(), "bramble-two-factor-")),
		download.suggestedFilename(),
	);
	await download.saveAs(file);
	return file;
}

async function turnOnWithKeyFile(page: Page): Promise<string> {
	await page.getByRole("button", { name: SWITCH, exact: true }).click();
	await page.getByRole("button", { name: /^Key file/ }).click();
	const file = await saved(page, "Save file");
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Check your key file" });
	await dialog.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await dialog.getByTestId("key-file-input").setInputFiles(file);
	await dialog.getByRole("button", { name: "Continue", exact: true }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(page.getByRole("button", { name: SWITCH, exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	return file;
}

async function restore(page: Page, extensionId: string, backup: string) {
	await openSetup(page, extensionId, "Restore or import");
	await pickBackup(page, backup);
	await page.getByLabel("Backup's master password").fill(STRONG_PW);
}
const pressRestore = (page: Page) =>
	page.getByRole("button", { name: "Restore vault", exact: true }).click();

test("a backup made with two-factor on restores with either second factor, and the vault itself opens as before", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await enableTwoFactor(setup);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true, transport: "usb" });
	await openPopup(popup, extensionId, { detached: true });
	await addLogin(popup, "Kept Login");
	await gotoBackups(popup);
	const keyFile = await turnOnWithKeyFile(popup);

	await popup.getByRole("button", { name: "Add another", exact: true }).click();
	await popup.getByRole("button", { name: "Security key", exact: true }).click();
	const form = popup.getByRole("dialog", { name: "Add a security key" });
	await form.getByLabel("Key name (optional)").fill("Blue key");
	await form.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await form.getByRole("button", { name: "Add key", exact: true }).click();
	await expect(popup.getByRole("listitem").filter({ hasText: "Blue key" })).toBeVisible();

	const backup = await saved(popup, "Export an encrypted backup");
	await lock(popup);
	await unlock(popup);
	await expect(entryRow(popup, "Kept Login")).toBeVisible();

	// A device that has never seen the vault.
	await setup.close();
	const sw = await backgroundWorker(context);
	await sw.evaluate(() => chrome.storage.local.clear());
	await restore(popup, extensionId, backup);
	await popup.getByRole("button", { name: "Use key file instead", exact: true }).click();
	await pressRestore(popup);
	await expect(popup.getByText("Choose your key file.")).toBeVisible();
	await popup.getByTestId("key-file-input").setInputFiles(keyFile);
	await pressRestore(popup);
	await expect(popup.getByRole("heading", { name: /Vault unlocked/i })).toBeVisible();

	await sw.evaluate(() => chrome.storage.local.clear());
	await restore(popup, extensionId, backup);
	await enableTwoFactor(popup);
	await pressRestore(popup);
	await expect(popup.getByRole("heading", { name: /Vault unlocked/i })).toBeVisible();

	// Only its backups ask for one: the vault takes its password alone, as before.
	await openPopup(popup, extensionId, { detached: true });
	await expect(entryRow(popup, "Kept Login")).toBeVisible();
	await lock(popup);
	await unlock(popup);
	await expect(entryRow(popup, "Kept Login")).toBeVisible();
	await gotoBackups(popup);
	await expect(popup.getByRole("button", { name: SWITCH, exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(popup.getByRole("listitem").filter({ hasText: "Blue key" })).toBeVisible();
	await expect(popup.getByText(/^Waiting/)).toHaveCount(0);
});

test("the popup goes on in a window for a key file, which a file picker would close it for", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await enableTwoFactor(setup);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await gotoBackups(popup);
	await popup.getByRole("button", { name: SWITCH, exact: true }).click();
	const [opened] = await Promise.all([
		context.waitForEvent("page"),
		popup.getByRole("button", { name: /^Key file/ }).click(),
	]);
	await expect(opened.getByRole("dialog", { name: "Save your key file" })).toBeVisible();
});
