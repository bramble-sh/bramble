import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SAVE_COOLDOWN_MS } from "../../packages/core/src/backup/schedule";
import { expect, test } from "./fixtures";
import {
	addLogin,
	backgroundWorker,
	createVault,
	entryRow,
	expectUnlocked,
	gotoBackups,
	lock,
	openPopup,
	optionsUrl,
	pickBackup,
	STRONG_PW,
	selectVault,
	toVaultList,
	unlock,
} from "./helpers";
import { fillS3Form, mc, S3, s3Keys } from "./it-servers";

// Backing up after each save, against a real S3 server: what a save sends, that "Latest only"
// replaces the one before it, and that a deletion on its own leaves the last backup as it was.
//
//   docker compose up -d minio minio-init
//   pnpm --filter @vault/platform-extension run build:chromium
//   BRAMBLE_IT=1 pnpm exec playwright test backup-on-save-minio

test.describe("backing up after each save, on S3", () => {
	test.skip(
		!process.env.BRAMBLE_IT,
		"needs MinIO: `docker compose up -d minio minio-init`, then BRAMBLE_IT=1",
	);
	test.setTimeout(180_000);

	test("the latest save is what's kept, and a deleted entry is still in it", async ({
		context,
		extensionId,
	}) => {
		// Its own per run, so repeats and parallel workers don't count each other's.
		const folder = `e2e-on-save-${randomUUID()}`;
		await createVault(await context.newPage(), extensionId);
		const popup = await context.newPage();
		await openPopup(popup, extensionId);
		await expectUnlocked(popup);
		await gotoBackups(popup);
		await fillS3Form(popup, folder);
		await popup.getByLabel("Backups to keep").selectOption("1");
		await popup.getByRole("button", { name: "Save", exact: true }).click();
		await popup.getByLabel("Frequency").selectOption("off");
		await expect(popup.getByText(/Only the latest backup is kept/)).toBeVisible();
		await popup.getByRole("button", { name: "Back up after each save" }).click();

		const sw = await backgroundWorker(context);
		const state = () =>
			sw.evaluate(async () => {
				const all = await chrome.storage.local.get(null);
				const of = (name: string) => all[Object.keys(all).find((k) => k.startsWith(name)) ?? ""];
				const [target] = (of("backup.targets:") ?? []) as {
					lastBackupAt?: number;
					lastError?: string;
				}[];
				return { ...target, savedAt: of("backup.savedAt:") as number | undefined };
			});
		const coolDown = () =>
			sw.evaluate(async (cooldown) => {
				const all = await chrome.storage.local.get(null);
				const key = Object.keys(all).find((k) => k.startsWith("backup.targets:"));
				if (!key) throw new Error("no backup targets stored");
				const targets = all[key] as { lastBackupAt: number }[];
				await chrome.storage.local.set({
					[key]: targets.map((t) => ({ ...t, lastBackupAt: t.lastBackupAt - cooldown })),
				});
			}, SAVE_COOLDOWN_MS);

		await expect.poll(async () => (await state()).lastBackupAt, { timeout: 30_000 }).toBeTruthy();
		const [empty] = s3Keys(folder);
		expect(s3Keys(folder)).toHaveLength(1);

		await coolDown();
		const cooled = (await state()).lastBackupAt as number;
		await toVaultList(popup);
		await addLogin(popup, "Kept in the backup");
		await expect
			.poll(async () => (await state()).lastBackupAt, { timeout: 30_000 })
			.toBeGreaterThan(cooled);
		const kept = s3Keys(folder);
		expect(kept).toHaveLength(1);
		expect(kept).not.toEqual([empty]);

		await coolDown();
		await entryRow(popup, "Kept in the backup").click();
		await popup.getByRole("button", { name: "Delete entry" }).click();
		await popup.getByRole("button", { name: "Delete", exact: true }).click();
		await expect(entryRow(popup, "Kept in the backup")).toHaveCount(0);
		// An unlock sends whatever is waiting. Had the deletion been, the next save would now sit out
		// a new cooldown instead of going up.
		await lock(popup);
		await unlock(popup);
		const file = path.join(mkdtempSync(path.join(tmpdir(), "bramble-on-save-")), "backup.bramble");
		writeFileSync(file, mc(`mc cat local/${S3.bucket}/${folder}/${kept[0]}`));
		await addLogin(popup, "Saved after it");
		// The new one goes up before the old one is deleted, so there are two for a moment.
		await expect
			.poll(() => s3Keys(folder).filter((key) => key !== kept[0]), { timeout: 30_000 })
			.toHaveLength(1);
		await expect.poll(() => s3Keys(folder)).toHaveLength(1);

		const restore = await context.newPage();
		await restore.goto(`${optionsUrl(extensionId)}?screen=restore`);
		await pickBackup(restore, file);
		await restore.locator('input[type="password"]').first().fill(STRONG_PW);
		await restore.getByRole("button", { name: /Restore vault/i }).click();
		await expect(restore.getByRole("heading", { name: /Vault added/i })).toBeVisible({
			timeout: 60_000,
		});
		await popup.reload();
		await popup.getByRole("button", { name: /Choose a different vault/i }).click();
		await selectVault(popup, /Vault 2/);
		await expect(entryRow(popup, "Kept in the backup")).toBeVisible();
	});
});
