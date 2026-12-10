import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "./fixtures";
import {
	createVault,
	gotoBackups,
	lock,
	openExampleLogin,
	optionsUrl,
	POPOUT_SIZE,
	popupUrl,
	STRONG_PW,
	seedExampleLogin,
	selectVault,
	unlock,
} from "./helpers";

// File attachments through the real extension: the view parks the picked file in IndexedDB, the
// offscreen document seals it with the wasm streams into the vault's store, and opening runs the
// same way back to a download. Each hop crosses an extension context, which is exactly what the
// unit suites stub out, so this is the one place the whole path is shown to connect.

// Three sealed chunks, the last one short: enough to catch a boundary or final-flag slip.
const CHUNK = 256 * 1024;
const BODY = Buffer.from(Uint8Array.from({ length: 2 * CHUNK + 4321 }, (_, i) => (i * 31) % 251));

test("attaches a file, then opens it byte for byte after a lock", async ({
	context,
	extensionId,
}) => {
	// The detached window, where a file picker survives.
	const popup = await openExampleLogin(context, extensionId, { detached: true });

	await popup.locator('input[type="file"]').setInputFiles({
		name: "tax return 2026.pdf",
		mimeType: "application/pdf",
		buffer: BODY,
	});
	// The name is sealed, so seeing it means the record's metadata opened again.
	await expect(popup.getByText("tax return 2026.pdf")).toBeVisible();

	// An entry's screen has its own header: locking is on the list's.
	await popup.getByRole("button", { name: "Go back" }).click();
	await lock(popup);
	await unlock(popup);
	await popup.getByText("Example Login").click();
	await expect(popup.getByText("tax return 2026.pdf")).toBeVisible();

	const downloading = popup.waitForEvent("download");
	await popup.getByRole("button", { name: "Open attachment" }).click();
	const download = await downloading;
	expect(download.suggestedFilename()).toBe("tax return 2026.pdf");
	const saved = readFileSync((await download.path()) as string);
	expect(saved.equals(BODY)).toBe(true);

	// Removing asks first, in place: Cancel keeps it, the confirming click removes it.
	await popup.getByRole("button", { name: "Remove attachment" }).click();
	await popup.getByRole("group").getByRole("button", { name: "Cancel" }).click();
	await expect(popup.getByText("tax return 2026.pdf")).toBeVisible();
	await popup.getByRole("button", { name: "Remove attachment" }).click();
	await popup.getByRole("group").getByRole("button", { name: "Remove" }).click();
	await expect(popup.getByText("tax return 2026.pdf")).toHaveCount(0);
});

test("the attached popup hands attaching over to its own window", async ({
	context,
	extensionId,
}) => {
	const popup = await openExampleLogin(context, extensionId);

	await expect(
		popup.getByRole("button", { name: "Popout to window to attach files" }),
	).toBeVisible();
	await expect(popup.locator('input[type="file"]')).toHaveCount(0);
});

/** The vault list with one login, in the toolbar popup or its detached window. */
async function listWithExampleLogin(
	context: Parameters<typeof openExampleLogin>[0],
	extensionId: string,
	detached: boolean,
) {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await popup.setViewportSize(POPOUT_SIZE);
	await popup.goto(`${popupUrl(extensionId)}${detached ? "?detached=1" : ""}`);
	await expect(popup.locator("#root")).not.toBeEmpty();
	await seedExampleLogin(popup);
	return popup;
}

test("attaches a file from the list's menu (#260)", async ({ context, extensionId }) => {
	const popup = await listWithExampleLogin(context, extensionId, true);

	await popup.getByRole("button", { name: "More options" }).click();
	const choosing = popup.waitForEvent("filechooser");
	await popup.getByRole("button", { name: "Attach a file" }).click();
	await (await choosing).setFiles({
		name: "receipt.pdf",
		mimeType: "application/pdf",
		buffer: BODY,
	});
	await expect(popup.getByText("Attached receipt.pdf")).toBeVisible();

	await popup.getByRole("button", { name: "Open Example Login" }).click();
	await expect(popup.getByText("receipt.pdf", { exact: true })).toBeVisible();
});

test("the attached popup's menu attaches in a window, on that login", async ({
	context,
	extensionId,
}) => {
	const popup = await listWithExampleLogin(context, extensionId, false);

	await popup.getByRole("button", { name: "More options" }).click();
	await popup.getByRole("button", { name: "Attach a file" }).click();
	// The window arrives as a new page; its url is empty at creation, so poll for it.
	await expect
		.poll(() => context.pages().filter((p) => p.url().includes("detached=1")).length, {
			timeout: 20_000,
		})
		.toBe(1);
	const window = context.pages().find((p) => p.url().includes("detached=1"))!;
	await expect(window.getByText("Attach a file")).toBeVisible();
	await expect(window.getByText("Example Login").first()).toBeVisible();
});

test("duplicates a login from the list's menu (#259)", async ({ context, extensionId }) => {
	const popup = await listWithExampleLogin(context, extensionId, true);

	await popup.getByRole("button", { name: "More options" }).click();
	await popup.getByRole("button", { name: "Duplicate" }).click();
	await expect(popup.getByLabel("Name", { exact: true })).toHaveValue("Example Login (copy)");
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(popup.getByRole("button", { name: "Open Example Login (copy)" })).toBeVisible();
	await expect(
		popup.getByRole("button", { name: "Open Example Login", exact: true }),
	).toBeVisible();
});

// A backup of a vault with attachments is one ZIP carrying the files. Export it from one vault,
// restore it as a second, and the file must open from the second vault's own store.
test("an exported backup carries the attachment into the vault it restores", async ({
	context,
	extensionId,
}) => {
	const popup = await openExampleLogin(context, extensionId, { detached: true });
	await popup.locator('input[type="file"]').setInputFiles({
		name: "deed.pdf",
		mimeType: "application/pdf",
		buffer: BODY,
	});
	await expect(popup.getByText("deed.pdf")).toBeVisible();

	await popup.getByRole("button", { name: "Go back" }).click();
	await gotoBackups(popup);
	const exporting = popup.waitForEvent("download");
	await popup.getByRole("button", { name: "Export an encrypted backup" }).click();
	const backup = await (await exporting).path();
	// A ZIP, not the bare vault blob: the attachment made it into the file.
	expect(
		readFileSync(backup as string)
			.subarray(0, 2)
			.toString(),
	).toBe("PK");

	const restore = await context.newPage();
	await restore.goto(`${optionsUrl(extensionId)}?screen=restore`);
	await restore.locator('input[type="file"]').setInputFiles(backup as string);
	await expect(restore.getByText(/as a new vault/i)).toBeVisible();
	await restore.locator('input[type="password"]').first().fill(STRONG_PW);
	await restore.getByRole("button", { name: /Restore vault/i }).click();
	await expect(restore.getByRole("heading", { name: /Vault added/i })).toBeVisible();
	await expect(restore.getByText(/isn't in this backup/)).toHaveCount(0);

	// Open the restored vault and read the file back out of its own store. Restoring locked this
	// popup, and it reads the vault list when it opens, so reopen it as a user would.
	await popup.reload();
	await popup.getByRole("button", { name: /Choose a different vault/i }).click();
	await selectVault(popup, /Vault 2/);
	await popup.getByText("Example Login").click();
	await expect(popup.getByText("deed.pdf")).toBeVisible();
	const downloading = popup.waitForEvent("download");
	await popup.getByRole("button", { name: "Open attachment" }).click();
	const saved = readFileSync((await (await downloading).path()) as string);
	expect(saved.equals(BODY)).toBe(true);
});

// A backup that went up without its attachments (made while the vault was locked, from a list
// that was wrong) still restores, and says what it is missing while the file is still to hand.
test("restoring a backup without the attachments its vault lists says so", async ({
	context,
	extensionId,
}) => {
	const popup = await openExampleLogin(context, extensionId, { detached: true });
	await popup.locator('input[type="file"]').setInputFiles({
		name: "deed.pdf",
		mimeType: "application/pdf",
		buffer: BODY,
	});
	await expect(popup.getByText("deed.pdf")).toBeVisible();
	await popup.getByRole("button", { name: "Go back" }).click();
	await gotoBackups(popup);
	const exporting = popup.waitForEvent("download");
	await popup.getByRole("button", { name: "Export an encrypted backup" }).click();
	const archive = (await (await exporting).path()) as string;
	// Just the vault, as a backup without its attachments would be.
	const bare = path.join(mkdtempSync(path.join(tmpdir(), "bramble-bare-")), "bare.bramble");
	writeFileSync(bare, execFileSync("unzip", ["-p", archive, "vault.bramble"]));

	const note = "1 attachment the vault lists isn't in this backup";
	const restore = await context.newPage();
	await restore.goto(`${optionsUrl(extensionId)}?screen=restore`);
	await restore.locator('input[type="file"]').setInputFiles(bare);
	await restore.locator('input[type="password"]').first().fill(STRONG_PW);
	await restore.getByRole("button", { name: /Restore vault/i }).click();
	await expect(restore.getByRole("heading", { name: /Vault added/i })).toBeVisible();
	await expect(restore.getByText(note, { exact: false })).toBeVisible();

	// Restoring from Add a vault, which otherwise moves straight on, stops to say so too.
	const adding = await context.newPage();
	await adding.goto(optionsUrl(extensionId));
	await adding.getByRole("button", { name: /Restore from backup/i }).click();
	await adding.locator('input[type="file"]').setInputFiles(bare);
	await adding.locator('input[type="password"]').first().fill(STRONG_PW);
	await adding.getByRole("button", { name: /Restore vault/i }).click();
	await expect(adding.getByText(note, { exact: false })).toBeVisible();
	await expect(adding.getByRole("button", { name: "Done" })).toBeVisible();
});
