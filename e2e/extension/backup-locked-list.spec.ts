import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { fakeWebDav } from "./fake-webdav";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	createVault,
	expectUnlocked,
	gotoBackups,
	lock,
	openExampleLogin,
	openPopup,
	unlock,
} from "./helpers";

// A locked vault's backup takes the attachments to carry from the list cached at its last unlock,
// which sits in the extension's storage. The list counts only as the app wrote it: emptied there,
// the vault waits for an unlock rather than going up without its attachments.

const BODY = Buffer.from(Uint8Array.from({ length: 64 * 1024 }, (_, i) => (i * 31) % 251));

/** The attachments in a snapshot the server holds. */
function blobsIn(snapshot: Buffer): string[] {
	const file = path.join(mkdtempSync(path.join(tmpdir(), "bramble-locked-")), "snapshot.bramble");
	writeFileSync(file, snapshot);
	return execFileSync("unzip", ["-Z1", file])
		.toString()
		.split("\n")
		.filter((name) => name.startsWith("blobs/"));
}

async function addNextcloud(popup: Page, url: string, folder: string) {
	await gotoBackups(popup);
	await popup.getByRole("button", { name: /Nextcloud/i }).click();
	await popup.getByLabel("WebDAV URL").fill(url);
	await popup.getByLabel("Username").fill("alice");
	await popup.getByLabel("Password", { exact: true }).fill("Correct-horse-9");
	await popup.getByLabel(/Backup folder/i).fill(folder);
	await popup.getByRole("button", { name: "Save", exact: true }).click();
}

test("a locked vault's backup carries the attachments only the list the app wrote names", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(240_000);
	const dav = await fakeWebDav();
	const snapshots = () => dav.snapshots().filter((name) => name.startsWith("/dav/backups/"));
	try {
		const popup = await openExampleLogin(context, extensionId, { detached: true });
		await popup.locator('input[type="file"]').setInputFiles({
			name: "deed.pdf",
			mimeType: "application/pdf",
			buffer: BODY,
		});
		await expect(popup.getByText("deed.pdf")).toBeVisible();
		await popup.getByRole("button", { name: "Go back" }).click();
		await addNextcloud(popup, dav.url, "backups");

		// An unlock starts the scheduled run, which also keeps the vault's attachment list.
		await lock(popup);
		await unlock(popup);
		await expect.poll(() => snapshots().length, { timeout: 60_000 }).toBe(1);
		expect(blobsIn(dav.file(snapshots()[0]!)!)).toHaveLength(1);
		const sw = await backgroundWorker(context);
		const vaultIds = () =>
			sw.evaluate(async () => {
				const reg = (await chrome.storage.local.get("vault.registry"))["vault.registry"] as {
					vaults: { id: string }[];
				};
				return reg.vaults.map((v) => v.id);
			});
		const target = (id: string) =>
			sw.evaluate(async (vaultId) => {
				const key = `backup.targets:${vaultId}`;
				return ((await chrome.storage.local.get(key))[key] as Record<string, unknown>[])?.[0];
			}, id);
		// One run goes at a time, and it is over once it has stamped its success.
		const [first] = await vaultIds();
		await expect
			.poll(async () => (await target(first!))?.lastBackupAt, { timeout: 30_000 })
			.toBeTruthy();

		// The first vault locked, and a second one open.
		await lock(popup);
		await createVault(await context.newPage(), extensionId);
		const [, second] = await vaultIds();

		// A target carried over from the old device-wide list was sealed under whichever vault was
		// open then, which is how a locked vault's backup can still go up: here, under the second.
		const other = await context.newPage();
		await openPopup(other, extensionId);
		await expectUnlocked(other);
		await addNextcloud(other, dav.url, "elsewhere");
		await expect.poll(async () => (await target(second!))?.creds).toBeTruthy();
		const creds = (await target(second!))!.creds;
		// Due again, then the second vault's unlock starts the scheduled run.
		const runLocked = async () => {
			await sw.evaluate(
				async ([vaultId, sealed]) => {
					const key = `backup.targets:${vaultId}`;
					const targets = (await chrome.storage.local.get(key))[key] as Record<string, unknown>[];
					await chrome.storage.local.set({
						[key]: targets.map((t) => ({
							...t,
							creds: sealed,
							lastBackupAt: undefined,
							lastVaultHash: undefined,
						})),
					});
				},
				[first!, creds] as const,
			);
			await lock(other);
			await unlock(other);
		};

		// Its list as the app kept it: the backup goes up with the attachment.
		await runLocked();
		await expect.poll(() => snapshots().length, { timeout: 60_000 }).toBe(2);
		expect(blobsIn(dav.file(snapshots()[1]!)!)).toHaveLength(1);
		for (const id of [first!, second!]) {
			await expect
				.poll(async () => (await target(id))?.lastBackupAt, { timeout: 30_000 })
				.toBeTruthy();
		}

		// The list emptied in storage: the vault waits for an unlock, and nothing more goes up.
		await sw.evaluate(async (vaultId) => {
			const key = `backup.attachments:${vaultId}`;
			const list = (await chrome.storage.local.get(key))[key] as Record<string, unknown>;
			await chrome.storage.local.set({ [key]: { ...list, hashes: [] } });
		}, first!);
		await runLocked();
		await expect
			.poll(async () => (await target(first!))?.waiting, { timeout: 60_000 })
			.toEqual({ reason: "locked" });
		expect(snapshots()).toHaveLength(2);
	} finally {
		await dav.close();
	}
});
