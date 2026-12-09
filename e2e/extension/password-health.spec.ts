import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createVault, openPopup } from "./helpers";

// #294: the Overview's Strong counted every login that wasn't breached or reused, test / letr0237
// included. And a
// Reused badge gave no way to find the login it was about: search doesn't match passwords.

const SHARED = "Vb2Tn-9wRx-4z8Kq-Lm7P";
const UNIQUE = "Zx9-mQ2-vLp7-wK4-tR8";

async function addLogin(popup: Page, name: string, password: string) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup
		.getByRole("button", { name: /^Login/ })
		.first()
		.click();
	await popup.getByLabel(/^Name$/).fill(name);
	await popup
		.getByLabel(/^Password$/)
		.first()
		.fill(password);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(popup.getByText(name, { exact: true })).toBeVisible();
}

test("the status bar counts weak passwords at risk, and a shared one lists its logins", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await addLogin(popup, "Forum", SHARED);
	await addLogin(popup, "Game", SHARED);
	await addLogin(popup, "Test Site", "letr0237");
	await addLogin(popup, "Mail", UNIQUE);

	await expect(popup.getByRole("button", { name: /at risk/ })).toHaveText("3 at risk");
	await expect(popup.getByText("Reused", { exact: true })).toHaveCount(2);
	await expect(popup.getByText("Weak", { exact: true })).toHaveCount(1);

	// From the login: the line under the password lists the others.
	await popup.getByText("Forum", { exact: true }).click();
	await popup.getByRole("button", { name: "Another login uses this password" }).click();
	await expect(popup.getByText("Same password (2)")).toBeVisible();
	await expect(popup.getByText("Game", { exact: true })).toBeVisible();
	await expect(popup.getByText("Mail", { exact: true })).toHaveCount(0);
	await popup.getByRole("button", { name: "Show all items" }).click();
	await expect(popup.getByText("4 items", { exact: true })).toBeVisible();

	// From the list: the row's menu does the same.
	const game = popup.locator("[data-entry-row]").filter({ hasText: "Game" });
	await game.hover();
	await game.getByRole("button", { name: "More options" }).click();
	await popup.getByRole("button", { name: "Show same password" }).click();
	await expect(popup.getByText("Same password (2)")).toBeVisible();
	await expect(popup.getByText("Test Site", { exact: true })).toHaveCount(0);
});

test("a breach check the service refuses says so, and Try again gets through", async ({
	context,
	extensionId,
}) => {
	let refuse = true;
	await context.route("https://api.pwnedpasswords.com/range/*", (route) => {
		const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
		if (route.request().method() === "OPTIONS")
			return route.fulfill({ status: 204, headers: cors });
		return refuse
			? route.fulfill({ status: 429, headers: cors, body: "Too many requests" })
			: route.fulfill({ status: 200, headers: cors, contentType: "text/plain", body: "" });
	});

	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await addLogin(popup, "Mail", UNIQUE);
	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "General", exact: true }).click();
	await popup.getByRole("button", { name: "Toggle breach checks" }).click();
	await popup.getByRole("button", { name: "Go back" }).click();

	await popup.getByText("Mail", { exact: true }).click();
	await expect(popup.getByText("Couldn't check for breaches")).toBeVisible();
	refuse = false;
	await popup.getByRole("button", { name: "Try again" }).click();
	await expect(popup.getByText("Checked for breaches just now")).toBeVisible();
});
