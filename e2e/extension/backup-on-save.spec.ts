import type { BrowserContext } from "@playwright/test";
import { SAVE_COOLDOWN_MS } from "../../packages/core/src/backup/schedule";
import { fakeWebDav } from "./fake-webdav";
import { expect, test } from "./fixtures";
import {
	addLogin,
	backgroundWorker,
	createVault,
	expectUnlocked,
	gotoBackups,
	lock,
	openPopup,
	toVaultList,
} from "./helpers";

// A target can back up after each save instead of waiting for its schedule, or for an unlock.
// Uploads are at least SAVE_COOLDOWN_MS apart, and a save made sooner is queued on an alarm.

interface Target {
	lastBackupAt?: number;
	lastError?: string;
}

/** A new vault with a Nextcloud target, its frequency Off. */
async function openWithTarget(context: BrowserContext, extensionId: string, url: string) {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await gotoBackups(popup);
	await popup.getByRole("button", { name: /Nextcloud/i }).click();
	await popup.getByLabel("WebDAV URL").fill(url);
	await popup.getByLabel("Username").fill("alice");
	await popup.getByLabel("Password", { exact: true }).fill("Correct-horse-9");
	await popup.getByRole("button", { name: "Save", exact: true }).click();
	await popup.getByLabel("Frequency").selectOption("off");
	const sw = await backgroundWorker(context);
	return {
		popup,
		sw,
		stored: () =>
			sw.evaluate(async () => {
				const all = await chrome.storage.local.get(null);
				const key = Object.keys(all).find((k) => k.startsWith("backup.targets:"));
				return ((key ? all[key] : []) as Target[])[0];
			}),
		/** The cooldown over, as it is for a save made later. */
		coolDown: () =>
			sw.evaluate(async (cooldown) => {
				const all = await chrome.storage.local.get(null);
				const key = Object.keys(all).find((k) => k.startsWith("backup.targets:"));
				if (!key) throw new Error("no backup targets stored");
				const targets = all[key] as { lastBackupAt: number }[];
				await chrome.storage.local.set({
					[key]: targets.map((t) => ({ ...t, lastBackupAt: t.lastBackupAt - cooldown })),
				});
			}, SAVE_COOLDOWN_MS),
	};
}

test("a target set to back up after each save does, and queues one made too soon", async ({
	context,
	extensionId,
}) => {
	const dav = await fakeWebDav();
	try {
		const { popup, sw, stored, coolDown } = await openWithTarget(context, extensionId, dav.url);
		// Only a schedule is ever due.
		const due = popup.getByText("Due backups run when you unlock Bramble.");
		await expect(due).toBeHidden();
		await popup.getByLabel("Frequency").selectOption("weekly");
		await expect(due).toBeVisible();
		await popup.getByLabel("Frequency").selectOption("off");
		const onSave = popup.getByRole("button", { name: "Back up after each save" });
		await expect(onSave).toHaveAttribute("aria-pressed", "false");
		await expect(popup.getByText(/Only the last 30 are kept/)).toBeVisible();
		await onSave.click();
		await expect(onSave).toHaveAttribute("aria-pressed", "true");

		// Turning it on takes in the vault as it is. A run is over once it has stamped its success.
		await expect.poll(async () => (await stored())?.lastBackupAt, { timeout: 30_000 }).toBeTruthy();
		expect(dav.snapshots()).toHaveLength(1);

		await toVaultList(popup);
		await addLogin(popup, "Too soon");
		const queuedFor = () =>
			sw.evaluate(async () => (await chrome.alarms.get("backup:after-save"))?.scheduledTime);
		await expect.poll(queuedFor).toBe((await stored())!.lastBackupAt! + SAVE_COOLDOWN_MS);
		expect(dav.snapshots()).toHaveLength(1);

		await coolDown();
		await addLogin(popup, "Later");
		await expect.poll(() => dav.snapshots().length, { timeout: 30_000 }).toBe(2);
	} finally {
		await dav.close();
	}
});

// Auto-lock and the cooldown are both 15 minutes by default, so a save made right after a backup
// goes up just as the vault locks. Unrecorded, it would go up again at the next unlock, and no
// prune would ever delete the first copy.
test("a backup the vault locks during is finished and recorded", async ({
	context,
	extensionId,
}) => {
	const dav = await fakeWebDav();
	try {
		const { popup, stored, coolDown } = await openWithTarget(context, extensionId, dav.url);
		await popup.getByRole("button", { name: "Back up after each save" }).click();
		await expect.poll(async () => (await stored())?.lastBackupAt, { timeout: 30_000 }).toBeTruthy();
		await coolDown();
		const before = (await stored())!.lastBackupAt!;

		const release = dav.holdUploads();
		const uploads = () => dav.requests.filter((r) => r.method === "PUT").length;
		const started = uploads();
		await toVaultList(popup);
		await addLogin(popup, "Saved, then locked");
		await expect.poll(uploads, { timeout: 30_000 }).toBe(started + 1);
		await lock(popup);
		release();

		await expect.poll(() => dav.snapshots().length).toBe(2);
		await expect.poll(async () => (await stored())?.lastBackupAt).toBeGreaterThan(before);
		expect((await stored())?.lastError).toBeUndefined();
	} finally {
		await dav.close();
	}
});
