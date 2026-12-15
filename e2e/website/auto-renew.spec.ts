// Auto-renew on the account page (docs/mailbox-service.md, "Auto-renew"): offered with a card, the
// way to pay picked to start with, as a box left unticked, so the purchase saves the card; never with
// Bitcoin or Monero; and, with over 7 days of paid time left, as its own section's switch, which saves a card
// without buying. Once it's on, that section says when and for how much it renews, with the months,
// another card, and the switch to turn it off. A refund turns it off. Billing and Stripe are faked in
// mocks.ts.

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
const renewWithCard = (page: Page) => page.getByRole("checkbox", { name: "Renew automatically" });
const card = (page: Page) => page.getByRole("radio", { name: "Card" });
const pay = (page: Page) => page.getByRole("button", { name: /^Pay/ });
const callsTo = (path: string) => services.calls.filter((c) => new URL(c.url).pathname === path);
const bodyOf = (path: string) => JSON.parse(callsTo(path).at(-1)?.body ?? "{}");

async function open(page: Page) {
	await page.goto(`/account/#n=${DIGITS}`);
	await page.getByRole("button", { name: "Yes, it's mine" }).click();
}

test("off, with time to spare, its section offers it, and so does paying by card", async ({
	page,
}) => {
	await open(page);
	await expect(page.getByText("Active until")).toBeVisible();
	await expect(page.getByRole("heading", { name: "Auto-renew" })).toBeVisible();
	await expect(autoRenew(page)).not.toBeChecked();
	await expect(page.getByText("Auto-renew is off.", { exact: true })).toBeVisible();
	await expect(page.getByLabel("Each renewal buys")).toBeHidden();
	// A card, the only way to pay here: Bitcoin and Monero are behind their flag.
	await expect(renewWithCard(page)).not.toBeChecked();
	await pay(page).click();
	await page.waitForURL(/checkout\.stripe\.com/);
	const body = bodyOf("/v1/checkout");
	expect(body.renew).toBe(false);
	expect(body.months).toBe(6);
});

test("off, its switch saves a card at Stripe without buying anything", async ({ page }) => {
	await open(page);
	await autoRenew(page).click();
	await page.waitForURL(/checkout\.stripe\.com/);
	expect(bodyOf("/v1/renewal/start").months).toBe(12);
	expect(callsTo("/v1/checkout")).toEqual([]);
});

test("with 7 days or less left, it's offered only on buying by card", async ({ page }) => {
	services.status = () => ({ code: 200, body: { ...PAID, paidThrough: Date.now() + 5 * DAY } });
	await open(page);
	await expect(page.getByText("Active until")).toBeVisible();
	await expect(page.getByRole("heading", { name: "Auto-renew" })).toBeHidden();
	await expect(renewWithCard(page)).toBeVisible();
});

test("with Renew automatically on, the purchase saves the card", async ({ page }) => {
	await open(page);
	await page.getByRole("radio", { name: "12 months $24", exact: true }).check();
	await renewWithCard(page).check();
	await pay(page).click();
	await page.waitForURL(/checkout\.stripe\.com/);
	const body = bodyOf("/v1/checkout");
	expect(body.renew).toBe(true);
	expect(body.months).toBe(12);
	expect(body.method).toBe("card");
	expect(callsTo("/v1/renewal/start")).toEqual([]);
});

test("a coin hides it, and a card brings it back", async ({ page }) => {
	await page.goto("/?ff=crypto");
	await open(page);
	await expect(renewWithCard(page)).toBeVisible();
	await page.getByRole("radio", { name: "Bitcoin" }).check();
	await expect(renewWithCard(page)).toBeHidden();
	await page.getByRole("radio", { name: "Monero" }).check();
	await expect(renewWithCard(page)).toBeHidden();
	await card(page).check();
	await expect(renewWithCard(page)).toBeVisible();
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
		"Your card couldn't be charged. Trying again before the mailbox ends.",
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

test("refunding says auto-renew turns off, then the section says the card went", async ({
	page,
}) => {
	services.renewal = () => ({ code: 200, body: { state: "on", months: 12 } });
	let listed = [
		{
			id: "r1",
			day: "2027-05-02",
			days: 365,
			refundDays: 365,
			refundAmount: 2520,
			currency: "usd",
		},
	];
	services.purchases = () => ({ code: 200, body: { purchases: listed } });
	services.refund = () => {
		listed = [];
		services.renewal = () => ({ code: 200, body: { state: "off" } });
		return { code: 200, body: { days: 365, amount: 2520, currency: "usd" } };
	};
	await open(page);
	await expect(autoRenew(page)).toBeChecked();
	await page.getByRole("button", { name: "Refund", exact: true }).click();
	await expect(
		page.getByText(
			/^Refund (US)?\$25\.20\? All 365 days come off the account\. Auto-renew turns off\.$/,
		),
	).toBeVisible();
	await page.getByRole("button", { name: "Yes, refund" }).click();
	await expect(page.getByText("Auto-renew is off. Your card was deleted at Stripe.")).toBeVisible();
	await expect(autoRenew(page)).not.toBeChecked();
});

test("a refund Stripe fails still shows auto-renew off, as billing turned it off first", async ({
	page,
}) => {
	services.renewal = () => ({ code: 200, body: { state: "on", months: 12 } });
	services.purchases = () => ({
		code: 200,
		body: {
			purchases: [
				{
					id: "p1",
					day: "2027-05-02",
					days: 184,
					refundDays: 171,
					refundAmount: 1260,
					currency: "usd",
				},
			],
		},
	});
	services.refund = () => {
		services.renewal = () => ({ code: 200, body: { state: "off" } });
		return { code: 502, body: { error: "payment_provider" } };
	};
	await open(page);
	await page.getByRole("button", { name: "Refund", exact: true }).click();
	await page.getByRole("button", { name: "Yes, refund" }).click();
	await expect(
		page.getByText("The payment provider didn't answer. Try again shortly."),
	).toBeVisible();
	await expect(page.getByText("Auto-renew is off. Your card was deleted at Stripe.")).toBeVisible();
});

test("an App Store subscription renews it: no switch, no card option, and deleting warns", async ({
	page,
}) => {
	services.renewal = () => ({ code: 200, body: { state: "off", appStore: true } });
	await open(page);
	await expect(page.getByText("Renews through the App Store.")).toBeVisible();
	await expect(autoRenew(page)).toBeHidden();
	await expect(page.getByLabel("Each renewal buys")).toBeHidden();
	await expect(renewWithCard(page)).toBeHidden();
	await page.getByRole("button", { name: "Delete account" }).click();
	await expect(page.getByText("Your App Store subscription keeps charging")).toBeVisible();
});
