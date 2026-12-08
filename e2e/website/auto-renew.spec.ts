// Auto-renew on the account page (docs/mailbox-service.md, "Auto-renew"): offered once Credit/Debit
// card is chosen, as a switch off by default with the trade-off beside it, so the purchase saves the
// card; once it's on, its own section: when and for how much it renews, the months, another card,
// and a switch to turn it off. Billing and Stripe are faked in mocks.ts.

import { expect, type Page, test } from "@playwright/test";
import { mockServices, type Services } from "./mocks";

const NUMBER = "11111 22222 33333 44444 55555";
const DIGITS = NUMBER.replace(/ /g, "");
const DAY = 86_400_000;
const PAID = {
	paidThrough: Date.UTC(2027, 4, 9),
	frozen: false,
	usedBytes: 12_000_000,
	quotaBytes: 1_000_000_000,
};

let services: Services;
test.beforeEach(async ({ context }) => {
	services = await mockServices(context, NUMBER);
	services.status = () => ({ code: 200, body: PAID });
});
test.afterEach(() => {
	for (const url of services.all) expect(url).not.toContain(DIGITS);
});

const autoRenew = (page: Page) => page.getByRole("switch", { name: "Auto-renew" });
const renewWithCard = (page: Page) => page.getByRole("switch", { name: "Renew automatically" });
const callsTo = (path: string) => services.calls.filter((c) => new URL(c.url).pathname === path);
const bodyOf = (path: string) => JSON.parse(callsTo(path).at(-1)?.body ?? "{}");

async function open(page: Page) {
	await page.goto(`/account/#n=${DIGITS}`);
	await page.getByRole("button", { name: "Yes, it's mine" }).click();
}

test("off, it has no section: choosing a card offers it, off, with what it keeps", async ({
	page,
}) => {
	await open(page);
	await expect(page.getByText("Paid through")).toBeVisible();
	await expect(page.getByRole("heading", { name: "Auto-renew" })).toBeHidden();
	await page.getByRole("button", { name: "Credit/Debit card" }).click();
	await expect(renewWithCard(page)).not.toBeChecked();
	await expect(
		page.getByText(
			"With auto-renew on, Stripe keeps your card and we keep a link between it and this account until you turn it off. Each renewal buys the same months, 7 days before your paid time ends.",
		),
	).toBeVisible();
	await page.getByRole("button", { name: "Continue to Stripe" }).click();
	await page.waitForURL(/checkout\.stripe\.com/);
	const body = bodyOf("/v1/checkout");
	expect(body.renew).toBe(false);
	expect(body.months).toBe(6);
});

test("with Renew automatically on, the purchase saves the card", async ({ page }) => {
	await open(page);
	await page.getByRole("button", { name: "12", exact: true }).click();
	await page.getByRole("button", { name: "Credit/Debit card" }).click();
	await renewWithCard(page).click();
	await expect(renewWithCard(page)).toBeChecked();
	await page.getByRole("button", { name: "Continue to Stripe" }).click();
	await page.waitForURL(/checkout\.stripe\.com/);
	const body = bodyOf("/v1/checkout");
	expect(body.renew).toBe(true);
	expect(body.months).toBe(12);
	expect(body.method).toBe("card");
	expect(callsTo("/v1/renewal/start")).toEqual([]);
});

test("Cancel closes the card step, and a coin's step replaces it", async ({ page }) => {
	await page.goto("/?ff=crypto");
	await open(page);
	await page.getByRole("button", { name: "Credit/Debit card" }).click();
	await expect(renewWithCard(page)).toBeVisible();
	await page.getByRole("button", { name: "Bitcoin" }).click();
	await expect(renewWithCard(page)).toBeHidden();
	await page.getByRole("button", { name: "Credit/Debit card" }).click();
	await page.getByRole("button", { name: "Cancel" }).first().click();
	await expect(renewWithCard(page)).toBeHidden();
	expect(callsTo("/v1/checkout")).toEqual([]);
});

test("on, it says when and for how much it renews, and the months can change", async ({ page }) => {
	services.renewal = () => ({ code: 200, body: { state: "on", months: 12 } });
	await open(page);
	const charged = new Date(PAID.paidThrough - 7 * DAY).toLocaleDateString(undefined, {
		year: "numeric",
		month: "short",
		day: "numeric",
	});
	await expect(
		page.getByText(`On. Renews on ${charged} for 12 months, $24 plus tax.`),
	).toBeVisible();
	await page.getByLabel("Each renewal buys").selectOption("36");
	await expect(
		page.getByText(`On. Renews on ${charged} for 36 months, $72 plus tax.`),
	).toBeVisible();
	expect(bodyOf("/v1/renewal/months").months).toBe(36);
	await expect(autoRenew(page)).toBeChecked();
});

test("flipping it off deletes the card, and says so", async ({ page }) => {
	services.renewal = () => ({ code: 200, body: { state: "on", months: 12 } });
	await open(page);
	services.renewal = () => ({ code: 200, body: { state: "off" } });
	await autoRenew(page).click();
	await expect(page.getByText("Auto-renew is off. Your card was deleted at Stripe.")).toBeVisible();
	expect(callsTo("/v1/renewal/stop")).toHaveLength(1);
	// The section stays to say so, and with it the switch to turn it back on.
	await expect(autoRenew(page)).not.toBeChecked();
	await expect(page.getByRole("button", { name: "Save a card" })).toBeHidden();
	await expect(page.getByRole("button", { name: "Use another card" })).toBeHidden();
	// With nothing left to renew, there's no renewal length to pick.
	await expect(page.getByLabel("Each renewal buys")).toBeHidden();
});

for (const [state, line, button] of [
	[
		"retrying",
		"Your card couldn't be charged. Bramble tries again before your paid time ends.",
		"Use another card",
	],
	[
		"needs_card",
		"Your card needs attention: your bank wants to confirm it, or it no longer works. Save a card to renew.",
		"Save a card",
	],
	[
		"pending",
		"Waiting for your card. Finish saving it at Stripe, or turn auto-renew off.",
		"Save a card",
	],
]) {
	test(`${state} says so, and another card can be saved`, async ({ page }) => {
		services.renewal = () => ({ code: 200, body: { state, months: 12 } });
		await open(page);
		await expect(page.getByText(line as string)).toBeVisible();
		await expect(autoRenew(page)).toBeChecked();
		await page.getByRole("button", { name: button as string }).click();
		await page.waitForURL(/checkout\.stripe\.com/);
		expect(bodyOf("/v1/renewal/start").months).toBe(12);
	});
}

test("back from saving the card, the page says it's saved", async ({ page }) => {
	services.renewal = () => ({ code: 200, body: { state: "on", months: 12 } });
	await open(page);
	await page.goto("/account/?renewal=saved");
	await expect(page.getByText("Your card is saved. Auto-renew is on.")).toBeVisible();
	await expect(page).toHaveURL(/\/account\/$/);
});

test("a failed card save says so and stays", async ({ page }) => {
	services.renewal = () => ({ code: 200, body: { state: "needs_card", months: 12 } });
	services.renewalStart = () => ({ code: 502, body: { error: "payment_provider" } });
	await open(page);
	await page.getByRole("button", { name: "Save a card" }).click();
	await expect(
		page.getByText("The payment provider didn't answer. Try again shortly."),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "Save a card" })).toBeEnabled();
	await expect(autoRenew(page)).toBeChecked();
});
