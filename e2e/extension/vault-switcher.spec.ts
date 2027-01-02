import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	addLogin,
	autoLock,
	createVault,
	enableSeveralVaults,
	entryRow,
	expectUnlocked,
	holdBreachChecks,
	lock,
	lockButton,
	lockOne,
	lockToPicker,
	openPopup,
	openVaultCount,
	pickVault,
	timeoutSetting,
	toVaultList,
	twoVaults,
	unlock,
	vaultItem,
	vaultName,
} from "./helpers";

const unlockScreen = (page: Page) => page.getByLabel("Master password", { exact: true });

test("switches vaults from the header, landing on the other vault's unlock screen", async ({
	context,
	extensionId,
}) => {
	const popup = await twoVaults(context, extensionId);

	await pickVault(popup, /Vault 1/);

	await expect(unlockScreen(popup)).toBeVisible();
	await expect(popup.getByRole("heading", { name: /Choose a vault/i })).toHaveCount(0);
	await unlock(popup);
	await expect(vaultName(popup)).toHaveText("Vault 1");

	// The one left is locked, and going back asks again.
	await vaultName(popup).click();
	await expect(vaultItem(popup, /Vault 2/)).not.toContainText("Unlocked");
	await vaultItem(popup, /Vault 2/).click();
	await expect(unlockScreen(popup)).toBeVisible();
});

test("switching vaults straight after saving keeps the entry", async ({ context, extensionId }) => {
	for (let i = 0; i < 2; i++) await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId, { detached: true });
	const answer = await holdBreachChecks(popup);
	// Two panes, where the switcher stays up beside the form.
	await popup.setViewportSize({ width: 1000, height: 700 });
	const vault = vaultName(popup);
	await expect(vault).toHaveText("Vault 2");

	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Example Login");
	await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");
	await popup.getByRole("button", { name: "Save Login" }).click();
	await vault.click();
	await vaultItem(popup, /Vault 1/).click();
	answer();
	// Before unlocking: until the switch, the form has a password field of its own.
	await expect(unlockScreen(popup)).toBeVisible();
	await unlock(popup);
	await expect(vault).toHaveText("Vault 1");

	await vault.click();
	await vaultItem(popup, /Vault 2/).click();
	await unlock(popup);
	await expect(vault).toHaveText("Vault 2");
	await expect(entryRow(popup, "Example Login")).toBeVisible();
});

test("each vault gets its own colour once there are two, and keeps the one picked", async ({
	context,
	extensionId,
}) => {
	const popup = await twoVaults(context, extensionId);
	const ring = popup.getByRole("button", { name: "Go to vault" });
	await expect(ring).toHaveAttribute("data-vault-color", /.+/);

	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "General", exact: true }).click();
	await popup.getByRole("radio", { name: "Rose" }).click();
	await expect(ring).toHaveAttribute("data-vault-color", "rose");

	// The switcher is the vault name on the list; Settings has its own title.
	await ring.click();
	await pickVault(popup, /Vault 1/);
	await unlock(popup);
	await expect(ring).toHaveAttribute("data-vault-color", /.+/);
	expect(await ring.getAttribute("data-vault-color")).not.toBe("rose");

	const reopened = await context.newPage();
	await openPopup(reopened, extensionId);
	await pickVault(reopened, /Vault 2/);
	await unlock(reopened);
	await expect(reopened.getByRole("button", { name: "Go to vault" })).toHaveAttribute(
		"data-vault-color",
		"rose",
	);
});

test("the list of vaults says which stay on this device", async ({ context, extensionId }) => {
	const popup = await twoVaults(context, extensionId);
	await lockToPicker(popup);
	const rows = popup.getByTestId("vault-row");
	await expect(rows).toHaveCount(2);
	await expect(rows.nth(0)).toContainText("This device only");
	await expect(rows.nth(1)).toContainText("This device only");
	await expect(popup.getByText(/Created on/)).toHaveCount(0);
});

// The severalVaults flag: docs/multiple-vaults.md, "Keeping several vaults open".
test.describe("with several vaults open (#356)", () => {
	test.beforeEach(({ context }) => enableSeveralVaults(context));

	test("switches vaults from the header, asking only for one that isn't open", async ({
		context,
		extensionId,
	}) => {
		const popup = await twoVaults(context, extensionId);
		await lock(popup);
		await unlock(popup);

		await vaultName(popup).click();
		await expect(vaultItem(popup, /Vault 1/)).not.toContainText("Unlocked");
		await vaultItem(popup, /Vault 1/).click();
		await expect(unlockScreen(popup)).toBeVisible();
		await expect(popup.getByRole("heading", { name: /Choose a vault/i })).toHaveCount(0);
		await unlock(popup);
		await expect(vaultName(popup)).toHaveText("Vault 1");

		// Left open, so going back asks for nothing.
		await vaultName(popup).click();
		await expect(vaultItem(popup, /Vault 2/)).toContainText("Unlocked");
		await vaultItem(popup, /Vault 2/).click();
		await expect(vaultName(popup)).toHaveText("Vault 2");
		await expectUnlocked(popup);
	});

	test("each vault locks by its own timer, and Lock locks them all", async ({
		context,
		extensionId,
	}) => {
		const popup = await twoVaults(context, extensionId);
		await autoLock(context, popup);

		// Vault 1 is still open behind it.
		await popup.getByRole("button", { name: /Choose a different vault/i }).click();
		const first = popup.getByTestId("vault-row").filter({ hasText: "Vault 1" });
		await expect(first).toContainText("Unlocked");
		await first.click();
		await expect(vaultName(popup)).toHaveText("Vault 1");
		await expectUnlocked(popup);

		await lockToPicker(popup);
		await expect(popup.getByTestId("vault-row").filter({ hasText: "Unlocked" })).toHaveCount(0);
	});

	test("one vault locks by hand, and the other stays open", async ({ context, extensionId }) => {
		const popup = await twoVaults(context, extensionId);
		await expect(lockButton(popup)).toHaveAccessibleName("Lock all vaults");
		await lockOne(popup, "Vault 1");

		// Closed behind the vault on screen, which is now the only one the menu could lock.
		await expect(vaultItem(popup, /Vault 1/)).not.toContainText("Unlocked");
		await expect(popup.getByRole("menuitem", { name: /^Lock/ })).toHaveCount(0);
		await expect(lockButton(popup)).toHaveAccessibleName("Lock vault");
		await vaultItem(popup, /Vault 1/).click();
		await unlock(popup);
		await expect(vaultName(popup)).toHaveText("Vault 1");

		// The one on screen goes to its unlock screen, and the picker still has the other open.
		await lockOne(popup, "Vault 1");
		await expect(unlockScreen(popup)).toBeVisible();
		await popup.getByRole("button", { name: /Choose a different vault/i }).click();
		const row = (vault: string) => popup.getByTestId("vault-row").filter({ hasText: vault });
		await expect(row("Vault 2")).toContainText("Unlocked");
		await expect(row("Vault 1")).not.toContainText("Unlocked");
		await popup.getByRole("button", { name: "Lock Vault 2", exact: true }).click();
		await expect(row("Vault 2")).not.toContainText("Unlocked");
		await row("Vault 2").click();
		await expect(unlockScreen(popup)).toBeVisible();
	});

	test("each vault has an auto-lock timeout of its own", async ({ context, extensionId }) => {
		const popup = await twoVaults(context, extensionId);
		const setting = await timeoutSetting(popup);
		await expect(setting).toHaveValue("15");
		await setting.selectOption("-1");

		await popup.getByRole("button", { name: "Go to vault" }).click();
		await pickVault(popup, /Vault 1/);
		await expect(vaultName(popup)).toHaveText("Vault 1");
		await expect(await timeoutSetting(popup)).toHaveValue("15");

		// Vault 2 locks as soon as Bramble closes, and Vault 1 has a quarter of an hour.
		for (const page of context.pages()) if (page !== popup) await page.close();
		const next = await context.newPage();
		await popup.close();
		await expect.poll(() => openVaultCount(context)).toBe(1);
		await openPopup(next, extensionId);
		// It comes back to Settings, where the popup left off.
		await toVaultList(next);
		await expect(vaultName(next)).toHaveText("Vault 1");
		await pickVault(next, /Vault 2/);
		await expect(unlockScreen(next)).toBeVisible();
		await unlock(next);
		await expect(await timeoutSetting(next)).toHaveValue("-1");
	});

	test("two windows show two vaults, and each saves into its own", async ({
		context,
		extensionId,
	}) => {
		for (let i = 0; i < 2; i++) await createVault(await context.newPage(), extensionId);
		const one = await context.newPage();
		await openPopup(one, extensionId, { detached: true });
		await expect(vaultName(one)).toHaveText("Vault 2");
		const other = await context.newPage();
		await openPopup(other, extensionId, { detached: true });
		await expect(vaultName(other)).toHaveText("Vault 2");
		await pickVault(other, /Vault 1/);
		await expect(vaultName(other)).toHaveText("Vault 1");
		await expect(vaultName(one)).toHaveText("Vault 2");

		// The window that isn't on the vault last switched to saves first.
		await addLogin(one, "Second Vault Login");
		await addLogin(other, "First Vault Login");
		// Read back from disk, in a window that saw neither save.
		const fresh = await context.newPage();
		await openPopup(fresh, extensionId);
		await expect(vaultName(fresh)).toHaveText("Vault 1");
		await expect(entryRow(fresh, "First Vault Login")).toBeVisible();
		await expect(entryRow(fresh, "Second Vault Login")).toHaveCount(0);
		await pickVault(fresh, /Vault 2/);
		await expect(vaultName(fresh)).toHaveText("Vault 2");
		await expect(entryRow(fresh, "Second Vault Login")).toBeVisible();
		await expect(entryRow(fresh, "First Vault Login")).toHaveCount(0);

		await lock(one);
		await expect(unlockScreen(other)).toBeVisible();
	});

	test("switching vaults straight after saving keeps the entry, asking for nothing", async ({
		context,
		extensionId,
	}) => {
		for (let i = 0; i < 2; i++) await createVault(await context.newPage(), extensionId);
		const popup = await context.newPage();
		await openPopup(popup, extensionId, { detached: true });
		const answer = await holdBreachChecks(popup);
		// Two panes, where the switcher stays up beside the form.
		await popup.setViewportSize({ width: 1000, height: 700 });
		const vault = vaultName(popup);
		await expect(vault).toHaveText("Vault 2");

		await popup.getByRole("button", { name: /Add New/i }).click();
		await popup.getByRole("button", { name: /Add a new login/i }).click();
		await popup.getByLabel("Name", { exact: true }).fill("Example Login");
		await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");
		await popup.getByRole("button", { name: "Save Login" }).click();
		await vault.click();
		await vaultItem(popup, /Vault 1/).click();
		answer();
		await expect(vault).toHaveText("Vault 1");

		await vault.click();
		await vaultItem(popup, /Vault 2/).click();
		await expect(vault).toHaveText("Vault 2");
		await expect(entryRow(popup, "Example Login")).toBeVisible();
	});
});
