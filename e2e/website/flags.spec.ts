// Website feature flags (website/src/flags.ts): `?ff=` turns names on for one browser tab, which
// the page marks on <html> as data-ff-on, and CSS hides the parts flagged with a name not on. None
// is in use on this site now, so these follow the marking.

import { expect, type Page, test } from "@playwright/test";
import { mockServices } from "./mocks";

const pay = (page: Page) => page.getByRole("button", { name: /^Pay/ });

const NUMBER = "11111 22222 33333 44444 55555";

test.beforeEach(async ({ context }) => {
	const services = await mockServices(context, NUMBER);
	services.status = () => ({
		code: 200,
		body: { paidThrough: Date.UTC(2027, 4, 2), frozen: false, usedBytes: 0, quotaBytes: 1e9 },
	});
});

/** The account page with an account open, so the payment buttons are on screen. */
async function openAccount(page: Page, query = "") {
	await page.goto(`/account/${query}#n=${NUMBER.replace(/ /g, "")}`);
	// A tab that confirmed the number once remembers it, and doesn't ask again.
	const mine = page.getByRole("button", { name: "Yes, it's mine" });
	await expect(pay(page).or(mine)).toBeVisible();
	if (await mine.isVisible()) await mine.click();
	await expect(pay(page)).toBeVisible();
}

const html = (page: Page) => page.locator("html");

test("a flag is on for the tab that asked, which keeps it, and no other", async ({
	context,
	page,
}) => {
	await page.goto("/privacy?ff=trial");
	await expect(html(page)).toHaveAttribute("data-ff-on", "trial");
	await openAccount(page);
	await expect(html(page)).toHaveAttribute("data-ff-on", "trial");
	const other = await context.newPage();
	await other.goto("/privacy");
	await expect(html(other)).toHaveAttribute("data-ff-on", "");
});

test("an empty value turns them off, and a name must be lowercase letters, digits or dashes", async ({
	page,
}) => {
	await page.goto("/privacy?ff=trial");
	await page.goto("/privacy?ff=");
	await expect(html(page)).toHaveAttribute("data-ff-on", "");
	await page.goto("/privacy?ff=Bad!,good-1");
	await expect(html(page)).toHaveAttribute("data-ff-on", "good-1");
});

test("a name this site doesn't know is kept, for pages built from the other repository", async ({
	page,
}) => {
	await page.goto("/privacy?ff=trial,elsewhere");
	await openAccount(page);
	await expect(html(page)).toHaveAttribute("data-ff-on", "trial elsewhere");
});

test("a page with no flag is left alone, and asks to be indexed", async ({ page }) => {
	await page.goto("/account/");
	await expect(page).toHaveURL(/\/account\/$/);
	await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
});
