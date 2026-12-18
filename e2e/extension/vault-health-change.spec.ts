import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	clickCornerAction,
	cornerHas,
	cornerText,
	countBackgroundMessages,
	createVault,
	entryRow,
	lock,
	openExampleLogin,
	openPopup,
	toVaultList,
	unlock,
} from "./helpers";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const oldValue = "letr0237";
const replacement = "letr0012";
async function seed(context: BrowserContext, extensionId: string, urls: string[]) {
	await context.route(/^https?:/, (route) => route.abort());
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Garden");
	for (const url of urls) {
		await popup.getByRole("button", { name: /Add URL/i }).click();
		await popup.getByLabel("Website URL", { exact: true }).last().fill(url);
	}
	await popup.getByLabel("Username or email", { exact: true }).fill("alice@example.com");
	await popup.getByLabel("Password", { exact: true }).fill(oldValue);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(entryRow(popup, "Garden")).toBeVisible();
	return popup;
}
async function start(context: BrowserContext, extensionId: string, urls: string[]) {
	const popup = await seed(context, extensionId, urls);
	await button(popup, "Vault Health").first().click();
	await expect(button(popup, "Change password")).toHaveCount(0);
	await button(popup, "Review risks").click();
	const page = await detachedReview(context);
	await button(page, "Change password").click();
	const proposed = page.getByLabel("New password", { exact: true });
	await expect.poll(async () => !!(await proposed.inputValue())).toBe(true);
	return { page, proposed };
}
async function detachedReview(context: BrowserContext) {
	const detached = () =>
		context.pages().find((p) => !p.isClosed() && p.url().includes("detached=1"));
	await expect.poll(() => !!detached()).toBe(true);
	const page = detached()!;
	await page.setViewportSize({ width: 500, height: 600 });
	return page;
}

test("Vault Health aligns its status bar with the vault list in two panes", async ({
	context,
	extensionId,
}) => {
	const page = await openExampleLogin(context, extensionId, { detached: true });
	await page.setViewportSize({ width: 1060, height: 720 });
	const sidebar = page.locator("aside footer");
	await expect(sidebar).toBeVisible();
	await page.getByRole("button", { name: "Vault Health", pressed: false }).click();
	const health = page.locator('main[aria-label="Vault Health"] + footer');
	await expect(health).toBeVisible();
	const listBar = await sidebar.boundingBox();
	expect(await health.boundingBox()).toMatchObject({ y: listBar!.y, height: listBar!.height });
});

test("a single weak login needs a second acceptance and Escape cancels confirmation", async ({
	context,
	extensionId,
}) => {
	const popup = await seed(context, extensionId, []);
	await popup.getByRole("button", { name: "Vault Health", pressed: false }).click();
	await popup.getByRole("button", { name: /Weak passwords/ }).click();
	const accept = popup.getByRole("button", { name: /Accept weak password risk .*Garden/ });
	const confirm = popup.getByRole("button", { name: /Confirm acceptance .*Garden/ });
	await button(popup, "Review").hover();
	await expect
		.poll(() =>
			accept.evaluate((el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })),
		)
		.toBe(true);
	await accept.click();
	await expect(confirm).toBeFocused();
	await confirm.press("Escape");
	await expect(accept).toBeFocused();
	await accept.press("Enter");
	await confirm.press("Enter");
	await expect(button(popup, "Undo · Risk accepted · Weak password · Garden")).toBeVisible();
	// Saved with the login: the Accepted risks list shows it after a lock.
	await lock(popup);
	await unlock(popup);
	await popup.getByRole("button", { name: "Vault Health", pressed: false }).click();
	await popup.getByRole("button", { name: /Accepted risks/ }).click();
	await expect(
		popup.getByRole("button", { name: /Warn me again · Garden · Accepted/ }),
	).toBeVisible();
});

test("a detail change detaches on the chosen login and requires confirmation before saving", async ({
	context,
	extensionId,
}) => {
	const popup = await seed(context, extensionId, ["https://example.com"]);
	await entryRow(popup, "Garden").click();
	await button(popup, "Change password").click();
	const page = await detachedReview(context);
	await expect(page.getByText(/Garden · alice@example.com/)).toBeVisible();
	await expect(button(page, "Update login")).toHaveCount(0);
	await page.getByLabel("New password", { exact: true }).fill(replacement);
	await button(page, "I changed it").click();
	await button(page, "Update login").click();
	await expect(button(page, "Edit entry")).toBeVisible();
	await button(page, "Show password").click();
	await expect(page.getByText(replacement, { exact: true })).toBeVisible();
});

test("a deleted login's proposal stays available to copy but cannot recreate the login", async ({
	context,
	extensionId,
}) => {
	const popup = await seed(context, extensionId, ["https://example.com"]);
	await entryRow(popup, "Garden").click();
	await button(popup, "Change password").click();
	const page = await detachedReview(context);
	const proposed = page.getByLabel("New password", { exact: true });
	await proposed.fill(replacement);
	await button(page, "I changed it").click();
	const other = await context.newPage();
	await openPopup(other, extensionId);
	await toVaultList(other);
	await entryRow(other, "Garden").click();
	await button(other, "Delete entry").click();
	await button(other, "Delete").click();
	await expect(other.getByText("Garden", { exact: true })).toHaveCount(0);
	await page.bringToFront();
	await button(page, "Update login").click();
	await expect(page.getByRole("alert").filter({ hasText: /login changed/i })).toBeVisible();
	await expect(proposed).toHaveValue(replacement);
	await expect(button(page, "Copy new password")).toBeEnabled();
	await button(page, "Not now").click();
	await button(page, "Leave without saving").click();
	await expect(button(page, "Add New").first()).toBeVisible();
	await expect(entryRow(page, "Garden")).toHaveCount(0);
});

test("an HTTP address in the detail and in the queue opens the edit form on that address", async ({
	context,
	extensionId,
}) => {
	const popup = await seed(context, extensionId, [
		"https://example.com",
		"http://router.test",
		"http://other.test",
	]);
	await popup.setViewportSize({ width: 500, height: 600 });
	await entryRow(popup, "Garden").click();
	const website = popup.getByRole("button", { name: /Unsecured website:.*other.test/ });
	await website.click();
	await expect(popup.getByLabel("Website URL", { exact: true }).nth(2)).toBeFocused();
	await button(popup, "Cancel").click();
	await toVaultList(popup);
	await button(popup, "Vault Health").first().click();
	await popup.getByRole("button", { name: /Unsecured websites/ }).click();
	await button(popup, "Review").click();
	const page = await detachedReview(context);
	await button(page, "Skip").click();
	await button(page, "Review address").click();
	await expect(page.getByLabel("Website URL", { exact: true }).nth(2)).toBeFocused();
});

for (const method of ["reveal", "native copy"]) {
	test(`back warns after just a generated proposal's ${method}, without editing or visiting a site`, async ({
		context,
		extensionId,
	}) => {
		const { page, proposed } = await start(context, extensionId, []);
		if (method === "reveal") {
			await button(page, "Show new password").click();
			await expect(proposed).toHaveAttribute("type", "text");
			await button(page, "Hide new password").click();
		} else {
			await proposed.selectText();
			await proposed.press("ControlOrMeta+c");
		}
		await button(page, "Go back").first().click();
		await expect(page.getByRole("dialog")).toBeVisible();
		await button(page, "Cancel").click();
		await expect(proposed).toBeVisible();
	});
}
test("review detaches before generating, keeps the edit across layout and guarded navigation, and still reports a weak replacement", async ({
	context,
	extensionId,
}) => {
	const { page, proposed } = await start(context, extensionId, ["http://router.test"]);
	const current = page.getByLabel("Current password", { exact: true });
	await expect(page.locator("main").getByRole("link", { name: "Open website" })).toHaveCount(0);
	await button(page, "Show current password").click();
	await expect(current).toHaveAttribute("type", "text");
	await expect(proposed).toHaveAttribute("type", "password");
	await button(page, "Hide current password").click();
	await proposed.fill(oldValue);
	await button(page, "Show new password").click();
	await button(page, "Hide new password").click();
	await button(page, "Go back").first().click();
	await button(page, "Cancel").click();
	await button(page, "I changed it").click();
	await expect(button(page, "Update login")).toBeDisabled();
	await proposed.fill(replacement);
	await page.setViewportSize({ width: 660, height: 600 });
	await expect(page.getByRole("separator", { name: "Resize list" })).toBeVisible();
	await entryRow(page, "Garden").click();
	await button(page, "Cancel").click();
	await page.setViewportSize({ width: 390, height: 610 });
	await button(page, "Settings").click();
	await button(page, "Cancel").click();
	await button(page, "Go back").first().click();
	await button(page, "Cancel").click();
	await proposed.press("Escape");
	await button(page, "Cancel").click();
	await expect(proposed).toHaveValue(replacement);
	await button(page, "Update login").click();
	await expect(page.getByRole("heading", { name: "Still to review" })).toBeVisible();
	await expect(page.getByText(/1 login still at risk/)).toBeVisible();
	await expect(page.locator("dl div").filter({ hasText: "Updated" }).locator("dd")).toHaveText("1");
	await toVaultList(page);
	await entryRow(page, "Garden").click();
	await page.getByRole("button", { name: /Password changed/ }).click();
	await expect(button(page, "Show previous password")).toHaveCount(1);
});

async function pendingUpdate(context: BrowserContext, extensionId: string) {
	const { page, proposed } = await start(context, extensionId, [
		"http://router.test",
		"https://other.test",
		"https://example.com/account",
	]);
	const link = page.locator("main").getByRole("link", { name: "Open website" });
	await expect(link).toHaveCount(0);
	await page.getByLabel("Website", { exact: true }).selectOption({ index: 2 });
	await proposed.fill(replacement);
	await context.route("https://example.com/**", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><form onsubmit="event.preventDefault();setTimeout(()=>this.remove(),100)">
 <input type="password" autocomplete="current-password" id="cur">
 <input type="password" autocomplete="new-password" id="new">
 <input type="password" autocomplete="new-password" id="confirm">
 <button>Change password</button></form>`,
		}),
	);
	const opened = context.waitForEvent("page");
	await link.click();
	const site = await opened;
	await expect(site).toHaveURL("https://example.com/account");
	await expect(button(page, "Update login")).toHaveCount(0);
	await site.locator("#cur").fill(oldValue);
	await site.locator("#new").fill(replacement);
	await site.locator("#confirm").fill(replacement);
	await button(site, "Change password").click();
	await expect(site.locator("#bramble-corner-prompt")).toBeVisible();
	return { site, page, proposed };
}
test("a real corner prompt can save first without a second vault write or an assumed site success", async ({
	context,
	extensionId,
}) => {
	const { site, page } = await pendingUpdate(context, extensionId);
	await clickCornerAction(site, "update");
	await expect(site.locator("#bramble-corner-prompt")).toHaveCount(0);
	await page.bringToFront();
	const writes = await countBackgroundMessages(context, "VAULT_CHANGED_EXTERNAL");
	await button(page, "I changed it").click();
	await button(page, "Update login").click();
	await expect(page.getByRole("heading", { name: "Still to review" })).toBeVisible();
	await expect(page.locator("dl div").filter({ hasText: "Updated" }).locator("dd")).toHaveText("1");
	expect(await writes()).toBe(0);
});
for (const divergent of [false, true]) {
	test(`a pending corner update never overwrites or restamps a ${divergent ? "different" : "matching"} password saved in Health`, async ({
		context,
		extensionId,
	}) => {
		const { site, page, proposed } = await pendingUpdate(context, extensionId);
		await page.bringToFront();
		await button(page, "I changed it").click();
		if (divergent) await proposed.fill("customized");
		await button(page, "Update login").click();
		await expect(page.getByRole("heading", { name: "Still to review" })).toBeVisible();
		// Compare storage writes, never transfer vault bytes or credentials into the runner.
		await page.evaluate(() => {
			const marker = { writes: 0 };
			Object.assign(window, { marker });
			chrome.storage.onChanged.addListener((changes, area) => {
				if (
					area === "local" &&
					Object.keys(changes).some((key) => key.startsWith("vault-blob-b64:"))
				)
					marker.writes++;
			});
		});
		await site.bringToFront();
		await clickCornerAction(site, "update");
		if (divergent) {
			await expect.poll(() => cornerHas(site, '[role="alert"]')).toBe(true);
			expect(await cornerText(site, '[role="alert"]')).toContain("Login not updated");
			await clickCornerAction(site, "dismiss");
		}
		await expect(site.locator("#bramble-corner-prompt")).toHaveCount(0);
		await expect
			.poll(() =>
				page.evaluate(
					async () =>
						!(await chrome.storage.session.getKeys()).some((k) => k.startsWith("capture.pending.")),
				),
			)
			.toBe(true);
		expect(
			await page.evaluate(() => (window as Window & { marker: { writes: number } }).marker.writes),
		).toBe(0);
	});
}

test("another window's edit is never overwritten and locking destroys the unsaved draft", async ({
	context,
	extensionId,
}) => {
	const { page, proposed } = await start(context, extensionId, ["https://example.com"]);
	await proposed.fill(replacement);
	await button(page, "I changed it").click();
	const other = await context.newPage();
	await openPopup(other, extensionId);
	await toVaultList(other);
	await entryRow(other, "Garden").click();
	await button(other, "Edit entry").click();
	await other.getByLabel("Name", { exact: true }).fill("Renamed");
	await other.getByRole("button", { name: /Save Login/i }).click();
	await expect(button(other, "Edit entry")).toBeVisible();
	await page.bringToFront();
	await button(page, "Update login").click();
	await expect(page.getByRole("alert").filter({ hasText: /login changed/i })).toBeVisible();
	await expect(proposed).toHaveValue(replacement);
	await lock(page);
	await unlock(page);
	await expect(proposed).toHaveCount(0);
	await toVaultList(page);
	await entryRow(page, "Renamed").click();
	await expect(page.getByRole("button", { name: /Password changed/ })).toHaveCount(0);
});
