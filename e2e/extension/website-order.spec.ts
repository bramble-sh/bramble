import { expect, test } from "./fixtures";
import { createVault, openPopup, savedToList } from "./helpers";

// Issue #441: a login's websites dragged into a new order, which saving keeps.

test("drags a website to the top, and the login keeps it there", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);

	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Example Login");
	const websites = popup.getByLabel("Website URL", { exact: true });
	const urls = ["https://accounts.example.com", "https://example.com", "https://example.org"];
	for (const [i, url] of urls.entries()) {
		await popup.getByRole("button", { name: /Add URL/i }).click();
		await websites.nth(i).fill(url);
	}
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await popup.getByText("Example Login").click();
	await popup.getByRole("button", { name: "Edit entry" }).click();

	const grip = popup.getByRole("button", { name: "Move https://example.org", exact: true });
	await grip.scrollIntoViewIfNeeded();
	const from = (await grip.boundingBox())!;
	const top = (await websites.first().boundingBox())!;
	await popup.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
	await popup.mouse.down();
	await popup.mouse.move(from.x + from.width / 2, top.y, { steps: 8 });
	await popup.mouse.up();
	await expect(websites.first()).toHaveValue("https://example.org");

	await popup.getByRole("button", { name: /Save Login/i }).click();
	await popup.getByRole("button", { name: "Edit entry" }).click();
	for (const [i, url] of ["https://example.org", urls[0]!, urls[1]!].entries()) {
		await expect(websites.nth(i)).toHaveValue(url);
	}
});

test("a website moved with the keyboard keeps its own match rule", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);

	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Example Login");
	const websites = popup.getByLabel("Website URL", { exact: true });
	for (const [i, url] of ["https://example.com", "https://admin.example.com"].entries()) {
		await popup.getByRole("button", { name: /Add URL/i }).click();
		await websites.nth(i).fill(url);
	}
	const gears = popup.getByRole("button", { name: "Match detection" });
	await gears.nth(1).click();
	await popup.getByText("On this host only").click();
	await gears.nth(1).click();

	const grip = popup.getByRole("button", { name: "Move https://admin.example.com", exact: true });
	await grip.press("Space");
	await grip.press("ArrowUp");
	await grip.press("Space");
	await expect(websites.first()).toHaveValue("https://admin.example.com");

	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await popup.getByText("Example Login").click();
	await popup.getByRole("button", { name: "Edit entry" }).click();
	await expect(websites.first()).toHaveValue("https://admin.example.com");
	await gears.first().click();
	await expect(popup.getByRole("radio", { name: /On this host only/ })).toBeChecked();
	await gears.first().click();
	await gears.nth(1).click();
	await expect(popup.getByRole("radio", { name: /Anywhere on the site/ })).toBeChecked();
});
