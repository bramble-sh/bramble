import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	addLogin,
	createVault,
	enableSeveralVaults,
	expectUnlocked,
	lockToPicker,
	openPopup,
	pickVault,
	selectVault,
	twoVaults,
	unlock,
	vaultName,
} from "./helpers";

/** Two vaults, with the popup open and unlocked on Vault 1. */
async function onVault1(context: BrowserContext, extensionId: string): Promise<Page> {
	for (let i = 0; i < 2; i++) await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await switchTo(popup, /Vault 1/);
	return popup;
}

async function switchTo(popup: Page, vault: RegExp) {
	await popup.getByTestId("active-vault-label").click();
	await popup.getByRole("menuitem", { name: vault }).click();
	await unlock(popup);
}

/** Pick the vault in the Move dialog: the move carries on in a window, and the popup closes. */
async function moveTo(popup: Page, vault: RegExp): Promise<Page> {
	const opened = popup.context().waitForEvent("page");
	await popup.getByRole("dialog").getByRole("button", { name: vault }).click();
	const win = await opened;
	await expect.poll(() => popup.isClosed()).toBe(true);
	return win;
}

const listed = (popup: Page, name: string) =>
	popup.getByRole("main").getByText(name, { exact: true });

test("moves an entry into another vault, and it leaves the first once that's open again", async ({
	context,
	extensionId,
}) => {
	let popup = await onVault1(context, extensionId);
	await addLogin(popup, "Netflix");
	await addLogin(popup, "Bank");

	await listed(popup, "Netflix").click();
	await popup.getByRole("button", { name: "Move to another vault" }).click();
	const modal = popup.getByRole("dialog");
	await expect(modal.getByRole("heading", { name: "Move 1 entry to" })).toBeVisible();
	popup = await moveTo(popup, /Vault 2/);

	await expect(popup.getByText("Unlock to finish moving.")).toBeVisible();
	await unlock(popup);
	await expect(popup.getByText("Moved to Vault 2")).toBeVisible();
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Vault 2");
	await expect(listed(popup, "Netflix")).toBeVisible();

	await switchTo(popup, /Vault 1/);
	await expect(listed(popup, "Bank")).toBeVisible();
	await expect(listed(popup, "Netflix")).toHaveCount(0);

	// Gone for good: not back after the vault is opened again.
	const again = await context.newPage();
	await openPopup(again, extensionId);
	await expectUnlocked(again);
	await expect(listed(again, "Bank")).toBeVisible();
	await expect(listed(again, "Netflix")).toHaveCount(0);
});

test("copies a selection, keeping it in both vaults", async ({ context, extensionId }) => {
	let popup = await onVault1(context, extensionId);
	await addLogin(popup, "Wi-Fi");
	await addLogin(popup, "Router");

	await popup.getByRole("button", { name: "Select items" }).click();
	await popup.getByRole("button", { name: "Select all" }).click();
	await popup.getByRole("button", { name: "Actions" }).click();
	await popup.getByRole("menuitem", { name: "Move to vault" }).click();
	const modal = popup.getByRole("dialog");
	await modal.getByText("Keep a copy in Vault 1").click();
	await expect(modal.getByRole("heading", { name: "Copy 2 entries to" })).toBeVisible();
	popup = await moveTo(popup, /Vault 2/);

	await expect(popup.getByText("Unlock to finish copying.")).toBeVisible();
	await unlock(popup);
	await expect(popup.getByText("Copied to Vault 2")).toBeVisible();
	await expect(listed(popup, "Wi-Fi")).toBeVisible();
	await expect(listed(popup, "Router")).toBeVisible();

	await switchTo(popup, /Vault 1/);
	await expect(listed(popup, "Wi-Fi")).toBeVisible();
	await expect(listed(popup, "Router")).toBeVisible();
});

test("cancelling at the other vault's unlock screen leaves everything where it was", async ({
	context,
	extensionId,
}) => {
	let popup = await onVault1(context, extensionId);
	await addLogin(popup, "Netflix");
	await listed(popup, "Netflix").click();
	await popup.getByRole("button", { name: "Move to another vault" }).click();
	popup = await moveTo(popup, /Vault 2/);

	await expect(popup.getByText("Unlock to finish moving.")).toBeVisible();
	await popup.getByRole("button", { name: "Cancel" }).click();
	await expect(popup.getByText("Unlock to finish moving.")).toHaveCount(0);
	await unlock(popup);
	await expect(popup.getByTestId("active-vault-label")).toHaveText("Vault 1");
	await expect(listed(popup, "Netflix")).toBeVisible();

	await switchTo(popup, /Vault 2/);
	await expect(listed(popup, "Netflix")).toHaveCount(0);
	await switchTo(popup, /Vault 1/);
	await expect(listed(popup, "Netflix")).toBeVisible();
});

// Moving one back before the first vault has been opened again: that vault still holds the
// original, due to be deleted. The copy coming back must not fold into it and go with it.
test("moving an entry straight back keeps it in the vault it went back to", async ({
	context,
	extensionId,
}) => {
	let popup = await onVault1(context, extensionId);
	await addLogin(popup, "Netflix");
	await listed(popup, "Netflix").click();
	await popup.getByRole("button", { name: "Move to another vault" }).click();
	popup = await moveTo(popup, /Vault 2/);
	await unlock(popup);
	await expect(popup.getByText("Moved to Vault 2")).toBeVisible();

	await listed(popup, "Netflix").click();
	await popup.getByRole("button", { name: "Move to another vault" }).click();
	await popup
		.getByRole("dialog")
		.getByRole("button", { name: /Vault 1/ })
		.click();
	await unlock(popup);
	await expect(popup.getByText("Moved to Vault 1")).toBeVisible();
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await expect(listed(popup, "Netflix")).toBeVisible();

	await switchTo(popup, /Vault 2/);
	await expect(listed(popup, "Netflix")).toHaveCount(0);
	await switchTo(popup, /Vault 1/);
	await expect(listed(popup, "Netflix")).toBeVisible();
});

// The severalVaults flag: docs/multiple-vaults.md, "Keeping several vaults open".
test.describe("with several vaults open (#356)", () => {
	test.beforeEach(({ context }) => enableSeveralVaults(context));

	/** Go to a vault that is open already. */
	async function goTo(popup: Page, vault: string) {
		await pickVault(popup, new RegExp(vault));
		await expect(vaultName(popup)).toHaveText(vault);
		await expectUnlocked(popup);
	}

	test("moves an entry over and straight back, asking for nothing", async ({
		context,
		extensionId,
	}) => {
		let popup = await twoVaults(context, extensionId);
		await addLogin(popup, "Netflix");
		await listed(popup, "Netflix").click();
		await popup.getByRole("button", { name: "Move to another vault" }).click();
		popup = await moveTo(popup, /Vault 1/);
		await expect(popup.getByText("Moved to Vault 1")).toBeVisible();
		await expect(vaultName(popup)).toHaveText("Vault 1");

		await listed(popup, "Netflix").click();
		await popup.getByRole("button", { name: "Move to another vault" }).click();
		await popup
			.getByRole("dialog")
			.getByRole("button", { name: /Vault 2/ })
			.click();
		await expect(popup.getByText("Moved to Vault 2")).toBeVisible();
		await popup.getByRole("button", { name: "Go to vault" }).click();
		await expect(listed(popup, "Netflix")).toBeVisible();

		await goTo(popup, "Vault 1");
		await expect(listed(popup, "Netflix")).toHaveCount(0);
		await goTo(popup, "Vault 2");
		await expect(listed(popup, "Netflix")).toBeVisible();
	});

	test("cancelling at a locked vault's unlock screen goes back to the one still open", async ({
		context,
		extensionId,
	}) => {
		let popup = await twoVaults(context, extensionId);
		await lockToPicker(popup);
		await selectVault(popup, /Vault 1/);
		await addLogin(popup, "Netflix");
		await listed(popup, "Netflix").click();
		await popup.getByRole("button", { name: "Move to another vault" }).click();
		popup = await moveTo(popup, /Vault 2/);

		await expect(popup.getByText("Unlock to finish moving.")).toBeVisible();
		await popup.getByRole("button", { name: "Cancel" }).click();
		await expect(popup.getByText("Unlock to finish moving.")).toHaveCount(0);
		await expect(vaultName(popup)).toHaveText("Vault 1");
		await expect(listed(popup, "Netflix")).toBeVisible();

		await pickVault(popup, /Vault 2/);
		await unlock(popup);
		await expect(listed(popup, "Netflix")).toHaveCount(0);
		await goTo(popup, "Vault 1");
		await expect(listed(popup, "Netflix")).toBeVisible();
	});
});
