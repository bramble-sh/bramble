import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "@playwright/test";
import {
	personSlotPayload,
	twoFactorPayloads,
} from "../../packages/core/src/vault/two-factor-slot";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	SLOT_KIND_TWO_FACTOR,
} from "../../packages/core/src/vault-format";
import { expect, test } from "./fixtures";
import {
	entryRow,
	expectUnlocked,
	lock,
	openPopup,
	openSetup,
	pickBackup,
	unlock,
} from "./helpers";

// A vault that takes its master password together with a key file, in the built extension: the
// restore, the unlock and the emergency code. The files were made outside Bramble
// (clients/extension/src/fixtures/two-factor/README.md).
const FIXTURES = path.join(import.meta.dirname, "../../clients/extension/src/fixtures/two-factor");
const made = JSON.parse(readFileSync(path.join(FIXTURES, "vault.json"), "utf8")) as {
	password: string;
	oldPassword: string;
	emergencyCode: string;
	login: { name: string };
	keyFile: string;
};

const NEW_PW = "Qp4-nH8-sWd2-yT6-kM3";

const useKeyFile = (page: Page) =>
	page.getByRole("button", { name: "Use key file instead", exact: true }).click();
const giveKeyFile = (page: Page, text = made.keyFile) =>
	page
		.getByTestId("key-file-input")
		.setInputFiles({ name: "bramble.key", mimeType: "text/plain", buffer: Buffer.from(text) });
const pressUnlock = (page: Page) => page.locator('button[type="submit"]').click();

test("a two-factor backup restores and unlocks with its key file, or its emergency code", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await openSetup(setup, extensionId, "Restore or import");
	await pickBackup(setup, path.join(FIXTURES, "backup.bramble"));
	await setup.getByLabel("Backup's master password").fill(made.password);
	await useKeyFile(setup);
	await setup.getByRole("button", { name: "Restore vault", exact: true }).click();
	await expect(setup.getByText("Choose your key file.")).toBeVisible();
	await giveKeyFile(setup);
	await setup.getByRole("button", { name: "Restore vault", exact: true }).click();
	await expect(setup.getByRole("heading", { name: /Vault unlocked/i })).toBeVisible();

	const popup = await context.newPage();
	await openPopup(popup, extensionId, { detached: true });
	await expect(entryRow(popup, made.login.name)).toBeVisible();
	await lock(popup);

	await popup.getByLabel("Master password", { exact: true }).fill(made.password);
	await useKeyFile(popup);
	await giveKeyFile(popup, "a photo, not a key file");
	await pressUnlock(popup);
	await expect(popup.getByText(/isn't a Bramble key file/)).toBeVisible();
	await popup.getByRole("button", { name: "Remove key file", exact: true }).click();
	await giveKeyFile(popup);
	await pressUnlock(popup);
	await expect(entryRow(popup, made.login.name)).toBeVisible();
	await lock(popup);

	await popup.getByRole("button", { name: "Unlock with emergency code" }).click();
	await popup.getByLabel("Emergency code").fill(made.emergencyCode);
	await popup.getByRole("button", { name: "Unlock", exact: true }).click();
	await expectUnlocked(popup);
	await lock(popup);

	// The attached popup would close under the file picker, so it opens a window for it. On Linux,
	// where CI runs, it closes under a key's prompt too (#281), so the whole unlock goes to one.
	const linux = process.platform === "linux";
	const attached = await context.newPage();
	await openPopup(attached, extensionId);
	if (!linux) await useKeyFile(attached);
	const toWindow = linux ? "Unlock in a window" : "Choose key file";
	const [opened] = await Promise.all([
		context.waitForEvent("page"),
		attached.getByRole("button", { name: toWindow, exact: true }).click(),
	]);
	await expect(opened.getByLabel("Master password", { exact: true })).toBeVisible();
});

/** Restore a backup as the first vault with its emergency code, then open the app on it. */
async function restoreWithCode(context: BrowserContext, extensionId: string, file: string) {
	const setup = await context.newPage();
	await openSetup(setup, extensionId, "Restore or import");
	await pickBackup(setup, path.join(FIXTURES, file));
	const useCode = setup.getByRole("button", { name: "Use emergency code instead", exact: true });
	const codeField = setup.getByLabel("Emergency code");
	await expect(useCode.or(codeField)).toBeVisible();
	if (await useCode.isVisible()) await useCode.click();
	await codeField.fill(made.emergencyCode);
	await setup.getByRole("button", { name: "Restore vault", exact: true }).click();
	await expect(setup.getByRole("heading", { name: /Vault unlocked/i })).toBeVisible();
	const popup = await context.newPage();
	await openPopup(popup, extensionId, { detached: true });
	return popup;
}

// The restore runs in a tab and the app opens after it, so what opened the backup has to reach the
// app: whoever used the code has probably lost the password.
test("a backup restored with its emergency code asks for a master password", async ({
	context,
	extensionId,
}) => {
	const popup = await restoreWithCode(context, extensionId, "backup-code-only.bramble");
	await expect(popup.getByText(/You can set a master password here/)).toBeVisible();
	await popup.getByRole("button", { name: "Require master password to unlock" }).click();
	await popup.getByLabel("Emergency code", { exact: true }).fill(made.emergencyCode);
	await popup.getByLabel("New password", { exact: true }).fill(NEW_PW);
	await popup.getByLabel("Confirm new password").fill(NEW_PW);
	await popup.getByRole("button", { name: "Set password", exact: true }).click();
	await expect(popup.getByText("Master password set.")).toBeVisible();
	await lock(popup);
	await unlock(popup, NEW_PW);
	await expectUnlocked(popup);
});

test("a two-factor backup restored with its emergency code takes a new password beside its key file", async ({
	context,
	extensionId,
}) => {
	const popup = await restoreWithCode(context, extensionId, "backup.bramble");
	await expect(popup.getByText(/If you've forgotten your master password/)).toBeVisible();
	await popup.getByRole("button", { name: "Change", exact: true }).click();
	await popup.getByLabel("Current emergency code").fill(made.emergencyCode);
	await popup.getByLabel("New password", { exact: true }).fill(NEW_PW);
	await popup.getByLabel("Confirm new password").fill(NEW_PW);
	await popup.getByRole("button", { name: "Update password", exact: true }).click();
	await expect(popup.getByText("Master password updated.")).toBeVisible();
	await lock(popup);
	await popup.getByLabel("Master password", { exact: true }).fill(NEW_PW);
	await useKeyFile(popup);
	await giveKeyFile(popup);
	await pressUnlock(popup);
	await expectUnlocked(popup);
});

// Two people's passwords open the one vault: Sam's needs a key file beside it, and Robin's doesn't.
test("a vault two people open asks for a second factor only once a password alone didn't do", async ({
	context,
	extensionId,
}) => {
	const blob = decodeVaultBlob(readFileSync(path.join(FIXTURES, "old-password.bramble")));
	const sams = personSlotPayload({
		personId: new Uint8Array(16).fill(1),
		payloads: twoFactorPayloads(blob),
	});
	const slots = blob.slots.filter((s) => s.kind !== SLOT_KIND_TWO_FACTOR);
	slots.push({ kind: SLOT_KIND_TWO_FACTOR, payload: sams });
	const file = test.info().outputPath("family.bramble");
	writeFileSync(file, encodeVaultBlob({ ...blob, slots }));
	const SAM = made.oldPassword;
	const ROBIN = made.password;
	const alsoNeeds = /Incorrect master password, or it also needs your second factor/;

	const setup = await context.newPage();
	await openSetup(setup, extensionId, "Restore or import");
	await pickBackup(setup, file);
	await setup.getByLabel("Backup's master password").fill(SAM);
	await setup.getByRole("button", { name: "Restore vault", exact: true }).click();
	await expect(setup.getByText(alsoNeeds)).toBeVisible();
	await useKeyFile(setup);
	await giveKeyFile(setup);
	await setup.getByRole("button", { name: "Restore vault", exact: true }).click();
	await expect(setup.getByRole("heading", { name: /Vault unlocked/i })).toBeVisible();

	const popup = await context.newPage();
	await openPopup(popup, extensionId, { detached: true });
	await expect(entryRow(popup, made.login.name)).toBeVisible();
	await lock(popup);
	await expect(popup.getByRole("button", { name: "Use key file instead" })).toBeHidden();
	await unlock(popup, ROBIN);
	await expect(entryRow(popup, made.login.name)).toBeVisible();
	await lock(popup);

	// Robin's unlock left Sam's way in as it was.
	await popup.getByLabel("Master password", { exact: true }).fill(SAM);
	await pressUnlock(popup);
	await expect(popup.getByText(alsoNeeds)).toBeVisible();
	await useKeyFile(popup);
	await giveKeyFile(popup);
	await pressUnlock(popup);
	await expect(entryRow(popup, made.login.name)).toBeVisible();
});
