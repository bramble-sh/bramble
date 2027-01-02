import { STRONG_PW } from "../extension/helpers";
import { adb, adbShell, deleteActiveVault, expect, test, toCreateForm } from "./fixtures";

/**
 * A KeePass export on a REAL phone asks for the master password before anything leaves the app:
 * a wrong one opens no save dialog, the right one does. That is Android's own save dialog
 * (DocumentsUI), since its share sheet has no reliable "save to device" target. Backing out of it
 * saves nothing, so the export dialog stays on its form rather than say "File saved". The save
 * dialog is outside the WebView, so `dumpsys activity` is what proves it opened, or didn't.
 *
 * MUTATES the device: creates its own vault and deletes it at the end. Saves no file.
 */

test.use({ actionTimeout: 20_000 });

const FILE_PW = "Br8-mbL-p0rt-Qk3-vT9";
const SETTLE_MS = 4_000;
const top = () => adbShell("dumpsys activity activities | grep topResumedActivity | head -1");
// DocumentsUI's picker: com.android.documentsui, or com.google.android.documentsui on a phone with
// Google's apps.
const SAVE_DIALOG = /documentsui/;

/** Back out of the save dialog without saving. One Back may only hide the keyboard, or climb out
 * of the folder the dialog reopened in (it opens where this app last saved), so this presses until
 * the app is on top again: one at a time, and only while the dialog is, since a Back that reached
 * the app would step it out of Settings. */
async function backOutOfSaveDialog(): Promise<void> {
	for (let i = 0; i < 6 && SAVE_DIALOG.test(top()); i++) {
		adb(["shell", "input", "keyevent", "KEYCODE_BACK"]);
		await new Promise((r) => setTimeout(r, 1_500));
	}
	await expect.poll(top).toMatch(/MainActivity/);
}

test("a KeePass export asks for the master password before the save dialog opens", async ({
	page,
}) => {
	test.setTimeout(240_000);
	let created = false;
	try {
		await toCreateForm(page);
		await page.getByLabel("Vault name").fill(`e2e-${Date.now().toString(36)}`);
		await page.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
		// Enter, not the button: with the keyboard up, a forced tap can land beside it.
		await page.getByLabel("Confirm master password").fill(STRONG_PW);
		await page.getByLabel("Confirm master password").press("Enter");
		await page.getByRole("button", { name: /I've saved it/i }).click({ force: true });
		await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 60_000,
		});
		created = true;

		await page.getByRole("button", { name: "Settings" }).click({ force: true });
		await page.getByRole("button", { name: "Backups", exact: true }).click({ force: true });
		await page.getByRole("button", { name: "Export as KeePass" }).click({ force: true });
		const modal = page.getByRole("dialog");
		const master = modal.getByLabel("Master password", { exact: true });
		await master.fill(`${STRONG_PW}-wrong`);
		await modal.getByLabel("Password for the file", { exact: true }).fill(FILE_PW);
		await modal.getByLabel("Confirm password", { exact: true }).fill(FILE_PW);
		const exportButton = modal.getByRole("button", { name: "Export", exact: true });
		await exportButton.click({ force: true });

		await expect(modal.getByText("Incorrect master password")).toBeVisible();
		await new Promise((r) => setTimeout(r, SETTLE_MS));
		expect(top()).toMatch(/MainActivity/);

		await master.fill(STRONG_PW);
		await exportButton.click({ force: true });
		await expect.poll(top, { timeout: 60_000 }).toMatch(SAVE_DIALOG);
		// Backing out saves nothing, so nothing may say "File saved": the form is still there, and
		// Export writes the file again and opens the dialog again.
		await backOutOfSaveDialog();
		await expect(exportButton).toBeEnabled();
		await expect(modal.getByText(/^File saved/)).toHaveCount(0);
		await exportButton.click({ force: true });
		await expect.poll(top, { timeout: 60_000 }).toMatch(SAVE_DIALOG);
		await backOutOfSaveDialog();
		await expect(exportButton).toBeEnabled();
		await modal.getByRole("button", { name: "Cancel", exact: true }).click({ force: true });
		await expect(modal).toBeHidden();
	} finally {
		if (created) await deleteActiveVault(page, STRONG_PW);
	}
});
