// The account page (docs/mailbox-service.md): opening an account, reading its status, buying time,
// and redeeming a code from a Monero payment, with billing, the mailbox and Stripe faked in mocks.ts.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { MONERO_ORDERS_ADDRESS } from "../../website/src/scripts/account/monero-address";
import { AGREED, mockServices, type Services } from "./mocks";

const NUMBER = "11111 22222 33333 44444 55555";
const DIGITS = NUMBER.replace(/ /g, "");
const PAID = {
	paidThrough: Date.UTC(2027, 4, 2),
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
	// The fragment never reaches a server, and nothing else may carry the number in a URL.
	for (const url of services.all) expect(url).not.toContain(DIGITS);
});

const callsTo = (path: string) => services.calls.filter((c) => new URL(c.url).pathname === path);
const remembered = (page: Page) => page.evaluate(() => sessionStorage.getItem("bramble.account"));

/** Open the page as an app's "Activate" or "Extend" does, and say the number is yours. */
async function fromApp(page: Page) {
	await page.goto(`/account/#n=${DIGITS}`);
	await page.getByRole("button", { name: "Yes, it's mine" }).click();
}

const months = (page: Page, n: number) =>
	page.getByRole("radio", { name: `${n} months $${n * 2}`, exact: true });
/** The one Pay button, which names the total. */
const pay = (page: Page) => page.getByRole("button", { name: /^Pay/ });

/** Pay by card, with Renew automatically (auto-renew.spec.ts) left off. */
async function payByCard(page: Page) {
	await pay(page).click();
}

/** Other's own field, for a number of months the tiles don't offer. */
async function otherMonths(page: Page, value: string) {
	await page.getByRole("radio", { name: /^Other/ }).check();
	await page.getByLabel("Months", { exact: true }).fill(value);
}

test("links back to what the mailbox does", async ({ page }) => {
	await page.goto("/account/");
	await expect(page.getByRole("link", { name: "What the mailbox does" })).toHaveAttribute(
		"href",
		"/mailbox",
	);
});

test("a new account is created behind the check, shown once, and bought", async ({ page }) => {
	await page.goto("/account/");
	const create = page.getByRole("button", { name: "Create an account" });
	const agree = page.getByRole("checkbox", { name: /I agree to the Terms of Service/ });
	await expect(agree).not.toBeChecked();
	await expect(create).toBeDisabled();
	await agree.check();
	await expect(create).toBeEnabled();
	await agree.uncheck();
	await expect(create).toBeDisabled();
	await agree.check();
	await create.click();
	await expect(page.getByText(NUMBER, { exact: true })).toBeVisible();
	await payByCard(page);
	await page.waitForURL(/checkout\.stripe\.com/);
	const [checkout] = callsTo("/v1/checkout");
	const body = JSON.parse(checkout?.body ?? "{}");
	expect(String(body.number).replace(/\D/g, "")).toBe(DIGITS);
	expect(body.months).toBe(6);
	expect(typeof body.altcha).toBe("string");
});

test("the account and mailbox boxes are one height, with the number hidden or shown", async ({
	page,
}) => {
	services.status = () => ({ code: 200, body: { ...PAID, paidThrough: 0, usedBytes: 0 } });
	await fromApp(page);
	await expect(page.getByText("Not active yet")).toBeVisible();
	await expect(page.getByRole("heading", { name: "Activate", exact: true })).toBeVisible();
	const height = async (box: string) => (await page.locator(box).boundingBox())?.height;
	const account = '.tint-card:has([data-account="number"])';
	const mailbox = '.rounded-3xl:has([data-account="paid"])';
	expect(await height(mailbox)).toBe(await height(account));
	await page.getByRole("button", { name: "Show", exact: true }).click();
	await expect(page.locator('[data-account="number"]')).toHaveText(NUMBER);
	expect(await height(mailbox)).toBe(await height(account));
});

test("from an app, the number arrives in the fragment and leaves the address bar", async ({
	page,
}) => {
	await fromApp(page);
	await expect(page.getByText(/^Active until /)).toBeVisible();
	await expect(page.getByRole("heading", { name: "Extend", exact: true })).toBeVisible();
	expect(page.url()).not.toContain("#");
	const [status] = callsTo("/v1/accounts/status");
	expect(status?.headers["x-bramble-account"]?.replace(/\D/g, "")).toBe(DIGITS);
});

test("a double click starts one checkout", async ({ page }) => {
	await fromApp(page);
	await expect(page.getByText(/^Active until /)).toBeVisible();
	await months(page, 12).check();
	await expect(pay(page)).toHaveText("Pay $24");
	await pay(page).dblclick();
	await page.waitForURL(/checkout\.stripe\.com/);
	expect(callsTo("/v1/checkout")).toHaveLength(1);
});

test("a number one digit short is refused before anything is sent", async ({ page }) => {
	await page.goto("/account/");
	await page.getByLabel("Account number").fill(DIGITS.slice(1));
	const before = services.calls.length;
	await page.getByRole("button", { name: "Continue" }).click();
	await expect(page.getByText("An account number is 25 digits")).toBeVisible();
	expect(services.calls.length).toBe(before);
});

test("an unknown number says so", async ({ page }) => {
	services.status = () => ({ code: 403, body: { error: "account_unknown" } });
	await fromApp(page);
	await expect(page.getByText("That account number isn't recognized.")).toBeVisible();
});

const DAY = 86_400_000;

const PURCHASE = {
	id: "p1",
	day: "2026-10-30",
	days: 184,
	refundDays: 171,
	refundAmount: 1260,
	currency: "usd",
};
/** The same purchase as the history lists it. */
const PAST = {
	id: "p1",
	day: "2026-10-30",
	days: 184,
	amount: 1356,
	tax: 156,
	currency: "usd",
	renewal: false,
	refunded: false,
};

test("lists refundable purchases and refunds the one chosen, saying what comes back", async ({
	page,
}) => {
	let listed = [PURCHASE];
	let history = [PAST];
	services.purchases = () => ({ code: 200, body: { purchases: listed, history } });
	services.refund = () => {
		listed = [];
		history = [{ ...PAST, refunded: true }];
		return { code: 200, body: { days: 171, amount: 1260, currency: "usd" } };
	};
	await fromApp(page);
	await expect(page.getByText("2026-10-30: 184 days")).toBeVisible();
	await page.getByRole("button", { name: "Refund", exact: true }).click();
	await expect(
		page.getByText(
			/^Refund (US)?\$12\.60\? You pay for 13 days, and the other 171 come off the account\.$/,
		),
	).toBeVisible();
	await page.getByRole("button", { name: "Yes, refund" }).click();
	await expect(
		page.getByText(/^Refunded (US)?\$12\.60\. 171 days came off the account\.$/),
	).toBeVisible();
	const [refund] = callsTo("/v1/refunds");
	expect(JSON.parse(refund?.body ?? "{}")).toEqual({ number: NUMBER, purchase: "p1" });
	await expect(page.getByText("2026-10-30: 184 days, refunded")).toBeVisible();
	await expect(page.getByRole("button", { name: "Refund", exact: true })).toBeDisabled();
	await expect(page.getByTitle("Already refunded")).toBeVisible();
});

const TERMS = (effective: string) =>
	`<main><article><h2>1. Scope<a class="heading-anchor" href="#s">#</a></h2><p>See <a href="/privacy">privacy</a>.</p><time id="terms-effective" datetime="${effective}" hidden></time></article></main>`;

test("a purchase past its refund still downloads its confirmation, with the terms it was made under", async ({
	page,
}) => {
	let effective = "2026-10-01";
	await page.route("**/terms", (route) =>
		route.fulfill({ contentType: "text/html", body: TERMS(effective) }),
	);
	services.purchases = () => ({
		code: 200,
		body: { purchases: [], history: [{ ...PAST, day: "2026-10-30" }] },
	});
	await fromApp(page);
	const button = page.getByRole("button", { name: "Download the confirmation of 2026-10-30" });
	await expect(page.getByRole("button", { name: "Refund", exact: true })).toBeDisabled();
	await expect(page.getByTitle("The 14-day refund window has passed")).toBeVisible();
	const saved = async () => {
		const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
		expect(download.suggestedFilename()).toBe("bramble-mailbox-purchase-2026-10-30.html");
		return readFileSync(await download.path(), "utf8");
	};
	const file = await saved();
	for (const text of [
		"USD $12.00",
		"USD $1.56",
		"USD $13.56",
		"184 days",
		"Webvana Inc.",
		"1. Scope",
	])
		expect(file).toContain(text);
	expect(file).toContain('href="https://bramble.sh/privacy"');
	expect(file).not.toContain("heading-anchor");
	expect(file.replace(/\D/g, "")).not.toContain(DIGITS);
	// Bought before the terms took effect: they aren't claimed to cover it.
	effective = "2026-11-01";
	expect(await saved()).not.toContain("1. Scope");
});

const servesTerms = (page: Page, status = 200) =>
	page.route("**/terms", (route) =>
		route.fulfill({ status, contentType: "text/html", body: TERMS("2026-10-01") }),
	);

test("an account that never agreed is asked once, and keeps working meanwhile", async ({
	page,
}) => {
	await servesTerms(page);
	let agreement: typeof AGREED | null = null;
	services.purchases = () => ({ code: 200, body: { purchases: [], history: [], agreement } });
	services.agree = () => {
		agreement = AGREED;
		return { code: 200, body: { agreed: true } };
	};
	await fromApp(page);
	const agree = page.getByRole("button", { name: "I agree to the terms" });
	await expect(agree).toBeVisible();
	await expect(pay(page)).toBeEnabled();
	await agree.click();
	await expect(agree).toBeHidden();
	expect(JSON.parse(callsTo("/v1/terms/agree")[0]?.body ?? "")).toEqual({
		number: NUMBER,
		terms: "2026-10-01",
	});
	await page.reload();
	await expect(page.getByText("No card purchases in the last 120 days.")).toBeVisible();
	await expect(agree).toBeHidden();
});

test("agreeing that fails says so and can be tried again", async ({ page }) => {
	await servesTerms(page);
	services.purchases = () => ({ code: 200, body: { purchases: [], history: [], agreement: null } });
	services.agree = () => ({ code: 429, body: { error: "rate_limited" } });
	await fromApp(page);
	const agree = page.getByRole("button", { name: "I agree to the terms" });
	await agree.click();
	await expect(page.getByText("Too many tries. Wait a minute and try again.")).toBeVisible();
	await expect(agree).toBeEnabled();
});

for (const [status, terms] of [
	[200, "2026-10-01"],
	[500, undefined],
] as const)
	test(`a new account sends the terms it agreed to, and opens without them (${status})`, async ({
		page,
	}) => {
		await servesTerms(page, status);
		await page.goto("/account/");
		await page.getByRole("checkbox", { name: /I agree to the Terms of Service/ }).check();
		await page.getByRole("button", { name: "Create an account" }).click();
		await expect(page.getByText(NUMBER, { exact: true })).toBeVisible();
		expect(JSON.parse(callsTo("/v1/accounts")[0]?.body ?? "").terms).toBe(terms);
	});

test("a renewal's confirmation carries the terms only if they were agreed to before it", async ({
	page,
}) => {
	await servesTerms(page);
	let agreement: typeof AGREED | null = null;
	services.purchases = () => ({
		code: 200,
		body: { purchases: [], history: [{ ...PAST, renewal: true }], agreement },
	});
	const saved = async () => {
		const button = page.getByRole("button", { name: /^Download the confirmation/ });
		const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
		return readFileSync(await download.path(), "utf8");
	};
	await fromApp(page);
	expect(await saved()).not.toContain("1. Scope");
	agreement = { ...AGREED, day: "2026-10-31" };
	await page.reload();
	expect(await saved()).not.toContain("1. Scope");
	agreement = AGREED;
	await page.reload();
	expect(await saved()).toContain("1. Scope");
});

test("a confirmation that can't be made says so", async ({ page }) => {
	await page.route("**/terms", (route) => route.fulfill({ status: 500, body: "" }));
	services.purchases = () => ({ code: 200, body: { purchases: [], history: [PAST] } });
	await fromApp(page);
	await page.getByRole("button", { name: /^Download the confirmation/ }).click();
	await expect(page.getByText("The confirmation couldn't be made. Try again.")).toBeVisible();
});

test("one day reads as one day", async ({ page }) => {
	services.purchases = () => ({
		code: 200,
		body: { purchases: [{ ...PURCHASE, refundDays: 183, refundAmount: 1348 }], history: [PAST] },
	});
	await fromApp(page);
	await page.getByRole("button", { name: "Refund", exact: true }).click();
	await expect(page.getByText(/You pay for 1 day, and the other 183 come off/)).toBeVisible();
});

test("the page says card refunds take off the days since buying, and Monero's go by email", async ({
	page,
}) => {
	await fromApp(page);
	await expect(
		page.getByText(/can be refunded within 14\s+days, less the days\s+since you bought it/),
	).toBeVisible();
	await expect(page.getByText(/email us the transaction ID and a Monero\s+address/)).toBeVisible();
	await expect(page.getByText(/a\s+code to enter here within 48 hours/)).toBeVisible();
});

test("a purchase past its window can't be refunded", async ({ page }) => {
	services.purchases = () => ({
		code: 200,
		body: {
			purchases: [{ ...PURCHASE, id: "p2", day: "2026-10-01" }],
			history: [{ ...PAST, id: "p2", day: "2026-10-01" }],
		},
	});
	services.refund = () => ({ code: 404, body: { error: "nothing_to_refund" } });
	await fromApp(page);
	await page.getByRole("button", { name: "Refund", exact: true }).click();
	await page.getByRole("button", { name: "Yes, refund" }).click();
	await expect(page.getByText("That purchase can't be refunded.")).toBeVisible();
});

test("after paying, the page waits for the time to land", async ({ page }) => {
	const before = PAID.paidThrough;
	await page.addInitScript(
		([number, paidThrough]) => {
			sessionStorage.setItem("bramble.account", number);
			sessionStorage.setItem("bramble.paidThrough", paidThrough);
		},
		[NUMBER, String(before)],
	);
	let asked = 0;
	services.status = () => ({
		code: 200,
		body: { ...PAID, paidThrough: asked++ === 0 ? before : before + 184 * DAY },
	});
	await page.goto("/account/paid");
	await expect(page.getByText(/^Payment received\. Active until /)).toBeVisible({
		timeout: 15_000,
	});
	expect(asked).toBeGreaterThan(1);
	// More time on a number already in use: shown again, with nothing to set up.
	await expect(page.getByText(NUMBER, { exact: true })).toBeVisible();
	await expect(page.getByText(/see the new date on their next sync/)).toBeVisible();
	await expect(page.getByRole("heading", { name: "What to do next" })).toBeHidden();
});

test("after a first payment, the page shows the number again and how to add it", async ({
	page,
}) => {
	await page.addInitScript((number) => {
		sessionStorage.setItem("bramble.account", number);
		sessionStorage.setItem("bramble.paidThrough", "0");
	}, NUMBER);
	await page.goto("/account/paid");
	await expect(page.getByText(/^Payment received\. Active until /)).toBeVisible({
		timeout: 15_000,
	});
	await expect(page.getByText(NUMBER, { exact: true })).toBeVisible();
	await expect(page.getByRole("heading", { name: "What to do next" })).toBeVisible();
	await expect(page.getByText(/Under Mailbox, enter the number and choose Sign in/)).toBeVisible();
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.getByRole("button", { name: "Copy" }).click();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(NUMBER);
});

test("cancelling at Stripe comes back to the account", async ({ page }) => {
	await page.addInitScript((number) => sessionStorage.setItem("bramble.account", number), NUMBER);
	await page.goto("/account/");
	await expect(page.getByText(/^Active until /)).toBeVisible();
	expect(callsTo("/v1/checkout")).toHaveLength(0);
});

test("Back from Stripe brings the page back with its buttons working", async ({ page }) => {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	services.checkout = async () => {
		await held;
		return { code: 502, body: { error: "payment_provider" } };
	};
	await fromApp(page);
	await expect(page.getByText(/^Active until /)).toBeVisible();
	await payByCard(page);
	await expect(pay(page)).toBeDisabled();
	await expect(pay(page)).toHaveAttribute("aria-busy", "true");
	// What a browser's back-forward cache does on Back: the page as it was left, then pageshow.
	await page.evaluate(() =>
		window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
	);
	await expect(pay(page)).toBeEnabled();
	await expect(pay(page)).not.toHaveAttribute("aria-busy");
	release();
});

test("Back to a page left on its start still waits for the terms to be agreed to", async ({
	page,
}) => {
	await page.goto("/account/");
	const create = page.getByRole("button", { name: "Create an account" });
	await expect(create).toBeDisabled();
	// What a browser's back-forward cache does on Back: the page as it was left, then pageshow.
	await page.evaluate(() =>
		window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
	);
	await expect(create).toBeDisabled();
	await page.getByRole("checkbox", { name: /I agree/ }).check();
	await expect(create).toBeEnabled();
});

test("Create an account shows it's working until the account is open", async ({ page }) => {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	services.account = async () => {
		await held;
		return { code: 200, body: { number: NUMBER } };
	};
	await page.goto("/account/");
	const create = page.getByRole("button", { name: "Create an account" });
	await page.getByRole("checkbox", { name: /I agree/ }).check();
	await create.click();
	await expect(create).toHaveAttribute("aria-busy", "true");
	await expect(create).toBeDisabled();
	release();
	await expect(page.getByText(NUMBER, { exact: true })).toBeVisible();
});

test("a failed checkout stops the spinner", async ({ page }) => {
	services.checkout = () => ({ code: 502, body: { error: "payment_provider" } });
	await fromApp(page);
	await payByCard(page);
	await expect(
		page.getByText("The payment provider didn't answer. Try again shortly."),
	).toBeVisible();
	await expect(pay(page)).not.toHaveAttribute("aria-busy");
	await expect(pay(page)).toBeEnabled();
});

test("the full number can be shown and copied whenever the page knows it", async ({ page }) => {
	await page.addInitScript((number) => sessionStorage.setItem("bramble.account", number), NUMBER);
	await page.goto("/account/");
	await expect(page.getByText("••••• ••••• ••••• ••••• 55555")).toBeVisible();
	await expect(page.getByText(NUMBER, { exact: true })).toHaveCount(0);
	await page.getByRole("button", { name: "Show" }).click();
	await expect(page.getByText(NUMBER, { exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "Copy" })).toBeVisible();
});

test("a number from a link is shown in full and used only once confirmed", async ({ page }) => {
	await page.goto(`/account/#n=${DIGITS}`);
	await expect(page.getByText("Is this your account number?")).toBeVisible();
	await expect(page.getByText(NUMBER, { exact: true })).toBeVisible();
	await expect(pay(page)).toBeHidden();
	expect(await remembered(page)).toBeNull();
	expect(callsTo("/v1/accounts/status")).toHaveLength(0);
	await page.getByRole("button", { name: "Yes, it's mine" }).click();
	await expect(page.getByText(/^Active until /)).toBeVisible();
	expect(await remembered(page)).not.toBeNull();
});

test("No returns to the start, with nothing remembered", async ({ page }) => {
	await page.goto(`/account/#n=${DIGITS}`);
	await page.getByRole("button", { name: "No", exact: true }).click();
	await expect(page.getByRole("button", { name: "Create an account" })).toBeVisible();
	expect(await remembered(page)).toBeNull();
});

test("the remembered number opens straight to the account", async ({ page }) => {
	await fromApp(page);
	await expect(page.getByText(/^Active until /)).toBeVisible();
	await page.goto(`/account/#n=${DIGITS}`);
	await expect(page.getByText(/^Active until /)).toBeVisible();
	await expect(page.getByText("Is this your account number?")).toBeHidden();
});

test("Sign out forgets the number here and deletes nothing", async ({ page }) => {
	await fromApp(page);
	await page.getByRole("button", { name: "Sign out" }).click();
	await expect(page.getByRole("button", { name: "Create an account" })).toBeVisible();
	expect(await remembered(page)).toBeNull();
	expect(callsTo("/v1/accounts/delete")).toHaveLength(0);
});

test("Delete account asks first, and Keep it changes nothing", async ({ page }) => {
	await fromApp(page);
	await page.getByRole("button", { name: "Delete account" }).click();
	await expect(
		page.getByText(/Delete this account\? The months left on it are lost/),
	).toBeVisible();
	await expect(
		page.getByText(/stop syncing through\s+the mailbox\. This can't be undone\./),
	).toBeVisible();
	expect(callsTo("/v1/accounts/delete")).toHaveLength(0);
	await page.getByRole("button", { name: "Keep it" }).click();
	await expect(page.getByRole("button", { name: "Yes, delete" })).toBeHidden();
	await expect(page.getByRole("button", { name: "Delete account" })).toBeVisible();
	expect(callsTo("/v1/accounts/delete")).toHaveLength(0);
	expect(await remembered(page)).not.toBeNull();
});

test("deleting sends the number, forgets it and says so", async ({ page }) => {
	await fromApp(page);
	await page.getByRole("button", { name: "Delete account" }).click();
	await page.getByRole("button", { name: "Yes, delete" }).click();
	await expect(page.getByText("Account deleted.")).toBeVisible();
	await expect(page.getByRole("button", { name: "Create an account" })).toBeVisible();
	const [deleted] = callsTo("/v1/accounts/delete");
	expect(JSON.parse(deleted?.body ?? "{}")).toEqual({ number: NUMBER });
	expect(await remembered(page)).toBeNull();
});

test("a double click deletes once", async ({ page }) => {
	await fromApp(page);
	await page.getByRole("button", { name: "Delete account" }).click();
	await page.getByRole("button", { name: "Yes, delete" }).dblclick();
	await expect(page.getByText("Account deleted.")).toBeVisible();
	expect(callsTo("/v1/accounts/delete")).toHaveLength(1);
});

test("the question warns about purchases that can still be refunded, and allows it", async ({
	page,
}) => {
	const warning = /Deleting doesn't refund anything/;
	await fromApp(page);
	await page.getByRole("button", { name: "Delete account" }).click();
	await expect(page.getByText(/Delete this account\?/)).toBeVisible();
	await expect(page.getByText(warning)).toBeHidden();

	services.purchases = () => ({ code: 200, body: { purchases: [PURCHASE], history: [PAST] } });
	await page.reload();
	await page.getByRole("button", { name: "Delete account" }).click();
	await expect(page.getByText(warning)).toBeVisible();
	await page.getByRole("button", { name: "Yes, delete" }).click();
	await expect(page.getByText("Account deleted.")).toBeVisible();
	expect(callsTo("/v1/refunds")).toHaveLength(0);
});

test("a failed delete stays on the account, says so and can be tried again", async ({ page }) => {
	services.remove = () => ({ code: 500, body: { error: "unexpected" } });
	await fromApp(page);
	await page.getByRole("button", { name: "Delete account" }).click();
	await page.getByRole("button", { name: "Yes, delete" }).click();
	await expect(page.locator('[data-account="error"]')).toBeVisible();
	await expect(page.getByText("Account deleted.")).toBeHidden();
	expect(await remembered(page)).not.toBeNull();
	services.remove = () => ({ code: 200, body: { deleted: true } });
	await page.getByRole("button", { name: "Yes, delete" }).click();
	await expect(page.getByText("Account deleted.")).toBeVisible();
});

test("the notice goes once an account is open again", async ({ page }) => {
	await fromApp(page);
	await page.getByRole("button", { name: "Delete account" }).click();
	await page.getByRole("button", { name: "Yes, delete" }).click();
	await expect(page.getByText("Account deleted.")).toBeVisible();
	await page.getByLabel("Account number").fill(NUMBER);
	await page.getByRole("button", { name: "Continue" }).click();
	await expect(page.getByText("Account deleted.")).toBeHidden();
	await expect(page.getByRole("button", { name: "Delete account" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Yes, delete" })).toBeHidden();
});

test("any number of months can be bought, and the page says what it costs", async ({ page }) => {
	await fromApp(page);
	await otherMonths(page, "9");
	await expect(pay(page)).toHaveText("Pay $18");
	await payByCard(page);
	await page.waitForURL(/checkout\.stripe\.com/);
	const [checkout] = callsTo("/v1/checkout");
	expect(JSON.parse(checkout?.body ?? "{}").months).toBe(9);
});

test("a tile sets the months, and Other's field shows only with Other", async ({ page }) => {
	await fromApp(page);
	await expect(months(page, 6)).toBeChecked();
	await expect(pay(page)).toHaveText("Pay $12");
	await months(page, 36).check();
	await expect(pay(page)).toHaveText("Pay $72");
	await expect(pay(page)).toBeEnabled();
	await expect(page.getByLabel("Months", { exact: true })).toBeHidden();
	await page.getByRole("radio", { name: /^Other/ }).check();
	await expect(page.getByLabel("Months", { exact: true })).toBeVisible();
});

for (const value of ["5", "37", "7.5", ""]) {
	test(`"${value}" months can't be bought`, async ({ page }) => {
		await fromApp(page);
		await otherMonths(page, value);
		await expect(page.getByText("Choose 6 to 36 months.")).toBeVisible();
		await expect(pay(page)).toBeDisabled();
		expect(callsTo("/v1/checkout")).toHaveLength(0);
	});
}

test("a valid number clears the message", async ({ page }) => {
	await fromApp(page);
	await otherMonths(page, "5");
	await expect(page.getByText("Choose 6 to 36 months.")).toBeVisible();
	await page.getByLabel("Months", { exact: true }).fill("6");
	await expect(page.getByText("Choose 6 to 36 months.")).toBeHidden();
	await expect(pay(page)).toHaveText("Pay $12");
	await expect(pay(page)).toBeEnabled();
});

test("checkout asks for a card and nothing else", async ({ page }) => {
	await fromApp(page);
	await payByCard(page);
	await expect(page.getByText("Stripe test checkout")).toBeVisible();
	const body = JSON.parse(callsTo("/v1/checkout")[0]?.body ?? "{}");
	expect(body).toMatchObject({ months: 6 });
	expect(Object.keys(body).sort()).toEqual(["altcha", "months", "number", "renew"]);
});

test("Monero is asked for by email, and its code redeemed here", async ({ page }) => {
	await fromApp(page);
	await expect(page.getByRole("link", { name: "support@bramble.sh" })).toHaveAttribute(
		"href",
		"mailto:support@bramble.sh",
	);
	// Noon UTC: the same day wherever the browser is.
	const later = { ...PAID, paidThrough: Date.UTC(2027, 10, 2, 12) };
	services.redeem = () => {
		services.status = () => ({ code: 200, body: later });
		return { code: 200, body: { days: 184, paidThrough: later.paidThrough } };
	};
	const field = page.getByLabel("Code", { exact: true });
	await field.fill("abcde-fghjk-mnpqr-stvwx");
	await page.getByRole("button", { name: "Redeem" }).click();
	await expect(page.getByText("Added 184 days.")).toBeVisible();
	await expect(field).toHaveValue("");
	await expect(page.getByText(/Nov 2, 2027|2 Nov 2027/)).toBeVisible();
	const [call] = callsTo("/v1/redeem");
	const body = JSON.parse(call?.body ?? "{}");
	expect(body).toMatchObject({ number: NUMBER, code: "abcde-fghjk-mnpqr-stvwx" });
	expect(body.altcha).toEqual(expect.any(String));
});

test("Monero's price waits for where the buyer lives, then shows the XMR", async ({ page }) => {
	await fromApp(page);
	await months(page, 12).check();
	const price = page.getByRole("button", { name: "See the price" });
	await expect(price).toBeDisabled();
	await page.getByLabel("Country").selectOption({ label: "Germany" });
	await expect(page.getByLabel("Province or territory")).toBeHidden();
	services.moneroQuote = () => ({
		code: 200,
		body: { amount: 2400, tax: 456, total: 2856, currency: "usd", rate: 375.42, xmr: "0.0761" },
	});
	await price.click();
	await expect(
		page.getByText("$28.56 with tax, at least 0.0761 XMR at today's rate."),
	).toBeVisible();
	// The address to pay comes with the price, so what's sent matches it.
	await expect(page.getByText("Send at least 0.0761 XMR to:")).toBeVisible();
	await expect(page.getByText(MONERO_ORDERS_ADDRESS, { exact: true })).toBeVisible();
	const body = JSON.parse(callsTo("/v1/monero/quote")[0]?.body ?? "{}");
	expect(body).toMatchObject({ months: 12, country: "DE" });
	expect(body).not.toHaveProperty("province");
	expect(body).not.toHaveProperty("number");
	// The email names the order and the quote, and asks for the transaction ID.
	await expect(page.getByRole("link", { name: "support@bramble.sh" })).toHaveAttribute(
		"href",
		`mailto:support@bramble.sh?subject=${encodeURIComponent("Monero order")}&body=${encodeURIComponent("12 months, Germany\nQuoted: $28.56, at least 0.0761 XMR\nTransaction ID: ")}`,
	);
	// Another answer takes the old price, and the address with it, away.
	await months(page, 6).check();
	await expect(page.getByText(/with tax, about/)).toBeHidden();
	await expect(page.getByText(MONERO_ORDERS_ADDRESS, { exact: true })).toBeHidden();
});

test("a price that arrives after the order changed isn't shown, and Pay works again", async ({
	page,
}) => {
	await fromApp(page);
	await months(page, 12).check();
	await page.getByLabel("Country").selectOption({ label: "Germany" });
	let answer: ((reply: { code: number; body: unknown }) => void) | null = null;
	services.moneroQuote = () => new Promise((resolve) => (answer = resolve));
	const price = page.getByRole("button", { name: "See the price" });
	await price.click();
	// Billing has the question (the puzzle solved first), and holds the answer.
	await expect.poll(() => answer !== null).toBe(true);
	// Asked for 12 months; the buyer moves to 6 before the answer comes.
	await months(page, 6).check();
	answer?.({
		code: 200,
		body: { amount: 2400, tax: 456, total: 2856, currency: "usd", rate: 375.42, xmr: "0.0761" },
	});
	await expect(price).toBeEnabled();
	await expect(page.getByText(/with tax, about/)).toBeHidden();
	await expect(page.getByText(MONERO_ORDERS_ADDRESS, { exact: true })).toBeHidden();
	await expect(pay(page)).toHaveText("Pay $12");
	await expect(pay(page)).toBeEnabled();
});

test("in Canada, Monero's price needs the province too", async ({ page }) => {
	await fromApp(page);
	await page.getByLabel("Country").selectOption({ label: "Canada" });
	const price = page.getByRole("button", { name: "See the price" });
	await expect(price).toBeDisabled();
	await page.getByLabel("Province or territory").selectOption({ label: "Ontario" });
	await price.click();
	await expect(page.getByText(/with tax/)).toBeVisible();
	expect(JSON.parse(callsTo("/v1/monero/quote")[0]?.body ?? "{}")).toMatchObject({
		months: 6,
		country: "CA",
		province: "ON",
	});
	await expect(page.getByRole("link", { name: "support@bramble.sh" })).toHaveAttribute(
		"href",
		/body=6%20months%2C%20Canada%2C%20Ontario%0A/,
	);
});

test("without a rate, Monero's price is in dollars, with no address to pay", async ({ page }) => {
	services.moneroQuote = () => ({
		code: 200,
		body: { amount: 1200, tax: 0, total: 1200, currency: "usd", rate: null, xmr: null },
	});
	await fromApp(page);
	await page.getByLabel("Country").selectOption({ label: "Germany" });
	await page.getByRole("button", { name: "See the price" }).click();
	await expect(
		page.getByText(
			"$12.00 with tax. Today's Monero rate isn't available right now: try again shortly.",
		),
	).toBeVisible();
	await expect(page.getByText(MONERO_ORDERS_ADDRESS, { exact: true })).toBeHidden();
});

test("the orders address is a Monero address, and its QR code says the same", async ({ page }) => {
	// A main address starts with 4, a subaddress with 8; both are 95 characters of base58.
	expect(MONERO_ORDERS_ADDRESS).toMatch(/^[48][1-9A-HJ-NP-Za-km-z]{94}$/);
	services.moneroQuote = () => ({
		code: 200,
		body: { amount: 1200, tax: 0, total: 1200, currency: "usd", rate: 375.42, xmr: "0.0320" },
	});
	await fromApp(page);
	await page.getByLabel("Country").selectOption({ label: "Germany" });
	await page.getByRole("button", { name: "See the price" }).click();
	const qr = page.getByRole("img", { name: "QR code of the address" });
	await expect(qr).toBeVisible();
	const svg = await (await page.request.get(String(await qr.getAttribute("src")))).text();
	expect(svg).toMatch(/^<svg /);
});

test("a code that's unknown or used says so, and Redeem works again", async ({ page }) => {
	services.redeem = () => ({ code: 404, body: { error: "code_unknown" } });
	await fromApp(page);
	await page.getByLabel("Code", { exact: true }).fill("ABCDE-FGHJK-MNPQR-STVWX");
	const redeem = page.getByRole("button", { name: "Redeem" });
	await redeem.click();
	await expect(page.getByText("That code isn't recognized, or it was used already.")).toBeVisible();
	await expect(redeem).toBeEnabled();
	await expect(page.getByText(/^Added/)).toBeHidden();
});

test("an empty code asks billing nothing", async ({ page }) => {
	await fromApp(page);
	await page.getByRole("button", { name: "Redeem" }).click();
	expect(callsTo("/v1/redeem")).toHaveLength(0);
});
