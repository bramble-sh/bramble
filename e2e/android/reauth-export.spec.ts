import { STRONG_PW } from "../extension/helpers";
import { adb, adbShell, deleteActiveVault, expect, test, toCreateNew } from "./fixtures";

/**
 * A KeePass export on a REAL phone asks for the master password before anything leaves the app:
 * a wrong one opens no share sheet, the right one does. The share sheet is outside the WebView,
 * so `dumpsys activity` is what proves it opened, or didn't.
 *
 * MUTATES the device: creates its own vault and deletes it at the end.
 */

test.use({ actionTimeout: 20_000 });

const FILE_PW = "Br8-mbL-p0rt-Qk3-vT9";
const SETTLE_MS = 4_000;
const top = () => adbShell("dumpsys activity activities | grep topResumedActivity | head -1");

test("a KeePass export asks for the master password before the share sheet opens", async ({
	page,
}) => {
	test.setTimeout(240_000);
	let created = false;
	try {
		await toCreateNew(page);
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
		await expect.poll(top, { timeout: 60_000 }).toMatch(/intentresolver|Chooser/);
		adb(["shell", "input", "keyevent", "KEYCODE_BACK"]);
		await expect.poll(top).toMatch(/MainActivity/);
		await expect(modal.getByText(/^File saved\. Delete it once you're done with it/)).toBeVisible();
		await modal.getByRole("button", { name: "Done", exact: true }).click({ force: true });
		await expect(modal).toBeHidden();
	} finally {
		if (created) await deleteActiveVault(page, STRONG_PW);
	}
});
