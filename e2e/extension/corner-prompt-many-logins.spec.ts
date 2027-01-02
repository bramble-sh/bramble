import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	clickCornerAction,
	clickCornerElement,
	cornerBox,
	cornerHas,
	cornerText,
	createVault,
	openPopup,
	savedToList,
} from "./helpers";

// A site with a dozen saved logins (#334). Signing in to one of them listed all twelve, and the
// card ran off the bottom of the window with its buttons.

const PROMPT = "#bramble-corner-prompt";
const ACCOUNTS = 12;

const page_ = (form: string) => `<!doctype html><html><head><title>example</title></head><body>
	${form}
	<script>
		document.querySelector('form').addEventListener('submit', function (e) {
			e.preventDefault();
			setTimeout(function () { document.querySelector('form').remove(); }, 100);
		});
	</script>
</body></html>`;
const LOGIN = page_(`<form>
	<input id="user" name="username" type="text" autocomplete="username" />
	<input id="pass" name="password" type="password" autocomplete="current-password" />
	<button type="submit">Sign in</button>
</form>`);
const CHANGE = page_(`<form>
	<input id="cur" name="current-password" type="password" autocomplete="current-password" />
	<input id="new" name="new-password" type="password" autocomplete="new-password" />
	<input id="confirm" name="confirm-password" type="password" autocomplete="new-password" />
	<button type="submit">Change password</button>
</form>`);

const user = (n: number) => `user${n}@example.com`;

async function manyAccounts(popup: Page, extensionId: string) {
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	for (let n = 0; n < ACCOUNTS; n++) {
		await popup.getByRole("button", { name: /Add New/i }).click();
		await popup.getByRole("button", { name: /Add a new login/i }).click();
		await popup.getByLabel("Name", { exact: true }).fill(`Account ${n}`);
		await popup.getByRole("button", { name: /Add URL/i }).click();
		await popup.getByLabel("Website URL", { exact: true }).fill("https://example.com");
		await popup.getByLabel("Username or email", { exact: true }).fill(user(n));
		await popup.getByLabel("Password", { exact: true }).fill(`Old-Pw-${n}-x9`);
		await popup.getByRole("button", { name: /Save Login/i }).click();
		await savedToList(popup);
		await expect(popup.getByText(`Account ${n}`, { exact: true })).toBeVisible();
	}
}

async function submit(page: Page, html: string, fields: [string, string][], button: string) {
	await page
		.context()
		.route(/example\.com/, (route) =>
			route.request().resourceType() === "document"
				? route.fulfill({ body: html, headers: { "content-type": "text/html" } })
				: route.fulfill({ status: 200, body: "" }),
		);
	await page.goto("https://example.com/");
	for (const [id, value] of fields) await page.locator(id).fill(value);
	await page.getByRole("button", { name: button }).click();
	await expect(page.locator(PROMPT)).toBeAttached({ timeout: 10_000 });
}

async function passwordOf(popup: Page, name: string): Promise<string> {
	await popup.getByText(name, { exact: true }).click();
	await popup.getByRole("button", { name: "Show password", exact: true }).click();
	const text = await popup.locator("#root").innerText();
	await popup.getByRole("button", { name: "Go back" }).click();
	return text;
}

/** The card's buttons sit inside the window, and its list scrolls rather than growing. */
async function expectOnScreen(page: Page) {
	const height = page.viewportSize()?.height ?? 0;
	const actions = await cornerBox(page, ".tp-actions");
	expect(actions.y + actions.height).toBeLessThanOrEqual(height);
	const list = await cornerBox(page, ".tp-candidates");
	expect(list.height).toBeLessThan(ACCOUNTS * 40);
}

test("signing in to one of many accounts offers only that account's login", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await manyAccounts(popup, extensionId);

	const page = await context.newPage();
	await submit(
		page,
		LOGIN,
		[
			["#user", user(7)],
			["#pass", "New-Pw-7-x9"],
		],
		"Sign in",
	);
	expect(await cornerHas(page, ".tp-candidates")).toBe(false);
	expect(await cornerText(page, ".tp-title")).toBe("Update saved login?");
	await clickCornerAction(page, "update");
	await expect(page.locator(PROMPT)).toHaveCount(0);

	await openPopup(popup, extensionId);
	expect(await passwordOf(popup, "Account 7")).toContain("New-Pw-7-x9");
	expect(await passwordOf(popup, "Account 6")).toContain("Old-Pw-6-x9");
});

test("another account is saved new, and the menu can still update one of the site's logins", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await manyAccounts(popup, extensionId);

	const page = await context.newPage();
	await submit(
		page,
		LOGIN,
		[
			["#user", "newcomer@example.com"],
			["#pass", "Newcomer-Pw-1"],
		],
		"Sign in",
	);
	expect(await cornerText(page, ".tp-title")).toBe("Save New Login");
	expect(await cornerHas(page, ".tp-candidates")).toBe(false);

	await clickCornerAction(page, "toggle-menu");
	await clickCornerAction(page, "update-existing");
	expect(await cornerText(page, ".tp-title")).toBe("Update an existing login?");
	await expectOnScreen(page);

	await clickCornerElement(page, ".tp-candidate:first-child input");
	const picked = await cornerText(page, ".tp-candidate:first-child .tp-cand-user");
	await clickCornerAction(page, "update");
	await expect(page.locator(PROMPT)).toHaveCount(0);

	await openPopup(popup, extensionId);
	const n = Number(/user(\d+)@/.exec(picked)?.[1]);
	expect(await passwordOf(popup, `Account ${n}`)).toContain("Newcomer-Pw-1");
});

test("a password change with many logins keeps the card and its buttons on screen", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await manyAccounts(popup, extensionId);

	const page = await context.newPage();
	await submit(
		page,
		CHANGE,
		[
			["#cur", "Old-Pw-3-x9"],
			["#new", "New-Pw-3-x9"],
			["#confirm", "New-Pw-3-x9"],
		],
		"Change password",
	);
	expect(await cornerText(page, ".tp-title")).toBe("Update an existing login?");
	await expectOnScreen(page);
});
