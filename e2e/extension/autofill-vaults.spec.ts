import type { BrowserContext, Frame, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	autoLock,
	enableSeveralVaults,
	pickVault,
	seedLogin,
	shadowMenuHas,
	twoVaults,
	vaultName,
	waitOutPickerClickGuard,
} from "./helpers";

// With more than one vault open, the autofill menu lists every open vault's logins, grouped under
// the vault's name in its colour. See docs/multiple-vaults.md, "Autofill from every open vault".
test.beforeEach(({ context }) => enableSeveralVaults(context));

const LOGIN = `<!doctype html><html><head><title>login</title></head><body style="margin:40px">
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
</body></html>`;

/** Vault 1 with Ama's login on screen, and Vault 2 with Sam's open behind it. */
async function setUp(context: BrowserContext, extensionId: string): Promise<Page> {
	const popup = await twoVaults(context, extensionId);
	await seedLogin(popup, "Sam's login", "sam@example.com", "sam-pw-0001");
	await pickVault(popup, /Vault 1/);
	await expect(vaultName(popup)).toHaveText("Vault 1");
	await seedLogin(popup, "Ama's login", "ama@example.com", "ama-pw-0001");
	return popup;
}

async function signIn(context: BrowserContext, headers: Record<string, string> = {}) {
	const page = await context.newPage();
	await page.route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({ body: LOGIN, headers: { "content-type": "text/html", ...headers } })
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://example.com/");
	return page;
}

/** Click the username box and wait for the menu's rows. */
async function openMenu(page: Page): Promise<Frame> {
	const menu = () => page.frames().find((f) => f.url().includes("autofill-ui.html"));
	await page.locator("#user").click();
	await expect.poll(menu).toBeDefined();
	await expect(menu()!.locator("[data-entry-id]").first()).toBeVisible();
	return menu()!;
}

const group = (menu: Frame, name: string) => menu.getByRole("group", { name, exact: true });

test("the menu groups logins by open vault, and fills from the one behind", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId);
	const page = await signIn(context);
	const menu = await openMenu(page);

	await expect(menu.locator(".tp-vault-name")).toHaveText(["Vault 1", "Vault 2"]);
	await expect(group(menu, "Vault 1").locator("[data-entry-id]")).toHaveCount(1);
	await expect(group(menu, "Vault 1")).toContainText("Ama's login");
	await expect(group(menu, "Vault 2").locator("[data-entry-id]")).toHaveCount(1);
	await expect(group(menu, "Vault 2")).toContainText("Sam's login");
	const tints = await menu
		.locator(".tp-vault")
		.evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
	expect(new Set(tints).size).toBe(2);

	await waitOutPickerClickGuard(page);
	await menu.getByText("Sam's login").click();
	await expect(page.locator("#user")).toHaveValue("sam@example.com");
	await expect(page.locator("#pass")).toHaveValue("sam-pw-0001");
});

test("a vault whose timer runs out leaves the menu, and the other still fills", async ({
	context,
	extensionId,
}) => {
	const popup = await setUp(context, extensionId);
	const page = await signIn(context);
	// The page has both vaults' rows, and nobody is in a field to ask again for when one goes.
	await expect((await openMenu(page)).locator("[data-entry-id]")).toHaveCount(2);
	await page.keyboard.press("Escape");
	await page.locator("#user").blur();
	await popup.bringToFront();
	await autoLock(context, popup);

	await page.bringToFront();
	const menu = await openMenu(page);
	await expect(menu.locator("[data-entry-id]")).toHaveCount(1);
	await expect(menu.locator(".tp-vault")).toHaveCount(0);
	await waitOutPickerClickGuard(page);
	await menu.getByText("Sam's login").click();
	await expect(page.locator("#pass")).toHaveValue("sam-pw-0001");
});

test("Open in Bramble shows the entry in its own vault", async ({ context, extensionId }) => {
	const popup = await setUp(context, extensionId);
	const page = await signIn(context);
	const menu = await openMenu(page);
	await waitOutPickerClickGuard(page);

	const opened = context.waitForEvent("page");
	await group(menu, "Vault 2").locator("[data-entry-id]").hover();
	await group(menu, "Vault 2").locator("[data-tp-open-entry]").click();
	const details = await opened;
	await expect(details.getByRole("heading", { level: 2, name: "Sam's login" })).toBeVisible();
	await expect(vaultName(popup)).toHaveText("Vault 1");
	await expect(page.locator("#user")).toHaveValue("");
});

// COEP keeps the extension's frame out, so the menu falls back to a shadow root in the page.
test("the shadow menu groups them too, and arrow keys reach the second vault", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId);
	const page = await signIn(context, {
		"Cross-Origin-Embedder-Policy": "require-corp",
		"Cross-Origin-Opener-Policy": "same-origin",
	});
	await page.locator("#user").click();
	await expect(page.locator("#bramble-autofill-dropdown")).toHaveCount(1);
	for (const name of ["Vault 1", "Vault 2"]) {
		expect(await shadowMenuHas(page, `.tp-vault[aria-label="${name}"] [data-entry-id]`)).toBe(true);
	}
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(page.locator("#user")).toHaveValue("sam@example.com");
});
