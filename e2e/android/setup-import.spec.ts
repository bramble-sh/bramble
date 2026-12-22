import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, toCreateNew } from "./fixtures";

// Setup's "Restore or import" in the Android app: the shared screen e2e/extension/setup-import.spec.ts
// drives, here over the app's native storage, crypto and vault registry. A Proton Pass export with
// six vaults sets up a vault for each one kept, under one master password and one emergency code.
// It makes three vaults; on a device with others it leaves them be.

const dir = path.dirname(fileURLToPath(import.meta.url));
const EXPORT = path.join(dir, "../../clients/extension/src/fixtures/imports/protonpass-vaults.zip");
const PW = "Zx9-mQ2-vLp7-wK4-tR8";

test("an export's vaults each become a vault on Android, under one code", async ({ page }) => {
	await page.reload();
	await page.locator("#root").waitFor();
	// First run offers it on the welcome screen; with a vault, it is a tab of adding one.
	const welcome = page.getByRole("button", { name: "Restore or import", exact: true });
	const lock = page.getByRole("button", { name: "Lock vault", exact: true });
	const picker = page.getByRole("button", {
		name: /Choose a different vault|Create (new|another) vault/i,
	});
	await expect(welcome.or(lock).or(picker).first()).toBeVisible();
	if (!(await welcome.isVisible())) await toCreateNew(page);
	await page.getByRole("button", { name: "Restore or import", exact: true }).click();

	const card = page
		.locator("label")
		.filter({ hasText: /Proton Pass/ })
		.first();
	await card.locator('input[type="file"]').setInputFiles(EXPORT);
	await expect(page.getByText(/This export has 4 vaults/)).toBeVisible({ timeout: 30_000 });
	await expect(page.getByRole("checkbox", { name: /Personal/ })).toHaveCount(2);
	await page.getByText("Work", { exact: true }).click();
	await expect(page.getByRole("checkbox", { name: /Work/ })).not.toBeChecked();
	await page.getByLabel("Master password", { exact: true }).fill(PW);
	await page.getByLabel("Confirm master password", { exact: true }).fill(PW);
	await page.getByRole("button", { name: "Create vault", exact: true }).click();
	await expect(page.getByText("This code opens all 3 vaults you just made.")).toBeVisible({
		timeout: 60_000,
	});
	const code = (await page.locator("code").textContent())?.trim() ?? "";
	expect(code).not.toBe("");
	await page.getByRole("button", { name: /I've saved it/i }).click();
	await expect(page.getByRole("heading", { name: "Vaults ready" })).toBeVisible();
	await expect(page.getByText("Personal: 1 item")).toBeVisible();
	await expect(page.getByText("家族: 1 item")).toBeVisible();
	await expect(page.getByText("Personal: 2 items")).toBeVisible();
	await page.getByRole("button", { name: "Done", exact: true }).click();

	// The last one made is open, holding its own entries and its file.
	await expect(page.getByText("Library").first()).toBeVisible();
	await expect(page.getByText("Test", { exact: true })).toHaveCount(0);
	await page.getByText("Forum", { exact: true }).click();
	await expect(page.getByText("sample.pdf")).toBeVisible();

	// 家族 opens with the one code. A repeated run's is the newest, last on the picker.
	await page.getByRole("button", { name: "Go back", exact: true }).click();
	await page.getByRole("button", { name: "Lock vault", exact: true }).click();
	const choose = page.getByRole("button", { name: /Choose a different vault/i });
	const family = page.getByRole("button", { name: /家族/ }).last();
	await expect(choose.or(family).first()).toBeVisible();
	if (await choose.isVisible()) await choose.click();
	await expect(page.getByRole("button", { name: /Work/ })).toHaveCount(0);
	await family.click();
	await page.getByRole("button", { name: "Unlock with emergency code" }).click();
	await page.getByLabel("Emergency code").fill(code);
	await page.getByRole("button", { name: "Unlock", exact: true }).last().click();
	await page.getByRole("button", { name: "Go to vault" }).click();
	await expect(page.getByText("Kenji's school portal").first()).toBeVisible();
});
