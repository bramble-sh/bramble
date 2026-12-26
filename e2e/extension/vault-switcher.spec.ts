import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	createVault,
	entryRow,
	expectUnlocked,
	holdBreachChecks,
	lockToPicker,
	openPopup,
	unlock,
} from "./helpers";

/** Two vaults, with the popup open on the second (creating it leaves it unlocked). */
async function twoVaults(context: BrowserContext, extensionId: string): Promise<Page> {
	for (let i = 0; i < 2; i++) await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Vault 2");
	return popup;
}

test("switches vaults from the header, landing on the other vault's unlock screen", async ({
	context,
	extensionId,
}) => {
	const popup = await twoVaults(context, extensionId);

	await popup.getByTestId("active-vault-label").click();
	await popup.getByRole("menuitem", { name: /Vault 1/ }).click();

	await expect(popup.getByLabel("Master password", { exact: true })).toBeVisible();
	await expect(popup.getByRole("heading", { name: /Choose a vault/i })).toHaveCount(0);
	await unlock(popup);
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Vault 1");
});

test("switching vaults straight after saving keeps the entry", async ({ context, extensionId }) => {
	for (let i = 0; i < 2; i++) await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId, { detached: true });
	const answer = await holdBreachChecks(popup);
	// Two panes, where the switcher stays up beside the form.
	await popup.setViewportSize({ width: 1000, height: 700 });
	const vault = popup.getByTestId("active-vault-label");
	await expect(vault).toHaveText("Vault 2");

	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Example Login");
	await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");
	await popup.getByRole("button", { name: "Save Login" }).click();
	await vault.click();
	await popup.getByRole("menuitem", { name: /Vault 1/ }).click();
	answer();
	// Before unlocking: until the switch, the form has a password field of its own.
	await expect(popup.getByLabel("Master password", { exact: true })).toBeVisible();
	await unlock(popup);
	await expect(vault).toHaveText("Vault 1");

	await vault.click();
	await popup.getByRole("menuitem", { name: /Vault 2/ }).click();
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
	await popup.getByTestId("active-vault-label").click();
	await popup.getByRole("menuitem", { name: /Vault 1/ }).click();
	await unlock(popup);
	await expect(ring).toHaveAttribute("data-vault-color", /.+/);
	expect(await ring.getAttribute("data-vault-color")).not.toBe("rose");

	const reopened = await context.newPage();
	await openPopup(reopened, extensionId);
	await reopened.getByTestId("active-vault-label").click();
	await reopened.getByRole("menuitem", { name: /Vault 2/ }).click();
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
