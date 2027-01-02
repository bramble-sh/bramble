import type { Page } from "@playwright/test";
import { fakeWebDav } from "./fake-webdav";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	createVault,
	expectUnlocked,
	gotoBackups,
	lock,
	openPopup,
	openSettings,
	STRONG_PW,
	unlock,
} from "./helpers";

// A backup's credentials are sealed under the vault's key. Rotate secret seals them again under the
// new one, and credentials the vault can't open are asked for rather than skipped without a word.

type Stored = { lastBackupAt?: number; lastError?: string; creds: { ciphertext: string } };

async function rotate(page: Page) {
	await openSettings(page);
	await page.getByRole("button", { name: "Security", exact: true }).click();
	await page.getByRole("button", { name: /Rotate this vault's secret/i }).click();
	await page.getByRole("textbox", { name: "Master password" }).fill(STRONG_PW);
	await page.getByRole("button", { name: /^Rotate secret$/i }).click();
	await page.getByRole("button", { name: /I've saved it/i }).click({ timeout: 60_000 });
}

test("a backup still runs after Rotate secret, and says when its credentials don't open", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(180_000);
	const dav = await fakeWebDav();
	try {
		await createVault(await context.newPage(), extensionId);
		const popup = await context.newPage();
		await openPopup(popup, extensionId);
		await expectUnlocked(popup);
		await gotoBackups(popup);
		await popup.getByRole("button", { name: /Nextcloud/i }).click();
		await popup.getByLabel("WebDAV URL").fill(dav.url);
		await popup.getByLabel("Username").fill("alice");
		await popup.getByLabel("Password", { exact: true }).fill("Correct-horse-9");
		await popup.getByLabel(/Backup folder/i).fill("backups");
		await popup.getByRole("button", { name: "Save", exact: true }).click();

		const sw = await backgroundWorker(context);
		const stored = () =>
			sw.evaluate(async () => {
				const all = await chrome.storage.local.get(null);
				const name = Object.keys(all).find((k) => k.startsWith("backup.targets:"));
				return name ? (all[name] as Stored[])[0] : undefined;
			});
		/** Make the target due, optionally with other credentials in it. */
		const due = (ciphertext?: string) =>
			sw.evaluate(async (other) => {
				const all = await chrome.storage.local.get(null);
				const name = Object.keys(all).find((k) => k.startsWith("backup.targets:"));
				if (!name) throw new Error("no backup targets stored");
				const [t] = all[name] as Stored[];
				const creds = other ? { ...t.creds, ciphertext: other } : t.creds;
				await chrome.storage.local.set({
					[name]: [{ ...t, creds, lastBackupAt: undefined, lastVaultHash: undefined }],
				});
			}, ciphertext);
		// An unlock starts the scheduled run, in the background. It is over once it has stamped its
		// success.
		const backsUp = async (count: number) => {
			await lock(popup);
			await unlock(popup);
			await expect.poll(() => dav.snapshots().length, { timeout: 60_000 }).toBe(count);
			await expect
				.poll(async () => (await stored())?.lastBackupAt, { timeout: 30_000 })
				.toBeTruthy();
		};
		await backsUp(1);
		const before = (await stored())?.creds.ciphertext;

		await rotate(popup);
		await expect.poll(async () => (await stored())?.creds.ciphertext).not.toBe(before);
		await due();
		await backsUp(2);
		expect((await stored())?.lastError).toBeUndefined();

		// Credentials under the old key, as an earlier version left them.
		await due(before);
		await lock(popup);
		await unlock(popup);
		await expect
			.poll(async () => (await stored())?.lastError, { timeout: 60_000 })
			.toBe("backup/foreign-creds");
		expect(dav.snapshots()).toHaveLength(2);
		await gotoBackups(popup);
		await expect(popup.getByText(/This vault can't open its saved credentials/)).toBeVisible();
	} finally {
		await dav.close();
	}
});
