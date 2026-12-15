import { expect, test } from "./fixtures";
import { createVault, entryRow, openPopup, seedExampleLogin } from "./helpers";

// Discussion #304: archive one entry from the list's ⋮ menu, without opening it or selecting it.
test("archives a login from the list's menu, and gets it back", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	const row = entryRow(popup, "Example Login");
	const menuItem = async (name: string) => {
		await popup.getByRole("button", { name: "More options" }).click();
		await popup.getByRole("button", { name, exact: true }).click();
	};

	await menuItem("Archive");
	await expect(row).toHaveCount(0);
	await popup.getByRole("button", { name: "Undo" }).click();
	await expect(row).toBeVisible();

	await menuItem("Archive");
	await expect(row).toHaveCount(0);
	await popup.getByRole("button", { name: "Show archived items" }).click();
	await expect(row).toBeVisible();
	await menuItem("Restore");
	await expect(row).toHaveCount(0);
	await popup.getByRole("button", { name: "Show archived items" }).click();
	await expect(row).toBeVisible();
});
