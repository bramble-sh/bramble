import type { Page } from "@playwright/test";
import { fakeWebDav } from "../extension/fake-webdav";
import { gotoBackups, openSettings } from "../extension/helpers";
import { createVault, expect, PW, test } from "./fixtures";

// The phone holds a key for each open vault, and a call that names no vault finds it locked. The
// Backups screen saves and opens credentials with the open vault's key, also after it changes.
// Here for the mobile SPA this suite serves.

async function backUpNow(page: Page) {
	await gotoBackups(page);
	await page.getByRole("button", { name: "Back up now" }).first().click();
}

test("the phone backs up from Settings, before and after Rotate secret", async ({ mobile }) => {
	const { page } = mobile;
	const dav = await fakeWebDav();
	try {
		await createVault(page);
		await gotoBackups(page);
		await page.getByRole("button", { name: /Nextcloud/i }).click();
		await page.getByLabel("WebDAV URL").fill(dav.url);
		await page.getByLabel("Username").fill("alice");
		await page.getByLabel("Password", { exact: true }).fill("Correct-horse-9");
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByText(dav.url)).toBeVisible();
		await page.getByRole("button", { name: "Back up now" }).first().click();
		await expect.poll(() => dav.snapshots().length, { timeout: 30_000 }).toBe(1);

		await openSettings(page);
		await page.getByRole("button", { name: "Security", exact: true }).click();
		await page.getByRole("button", { name: /Rotate this vault's secret/i }).click();
		await page.getByRole("textbox", { name: "Master password" }).fill(PW);
		await page.getByRole("button", { name: /^Rotate secret$/i }).click();
		await page.getByRole("button", { name: /I've saved it/i }).click({ timeout: 60_000 });

		await backUpNow(page);
		await expect.poll(() => dav.snapshots().length, { timeout: 30_000 }).toBe(2);
		await expect(page.getByText(/can't open its saved credentials/)).toBeHidden();
	} finally {
		await dav.close();
	}
});
