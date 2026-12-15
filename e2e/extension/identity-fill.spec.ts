import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	createVault,
	enableIdentities,
	openPopup,
	type SeededIdentity,
	seedIdentity,
	waitOutPickerClickGuard,
} from "./helpers";

// Identities filled in a browser, on pages whose own scripts rebuild the form as it is filled.
// Pages are served under COEP: require-corp, which forces the picker's shadow-DOM renderer, whose
// host is a light-DOM element the test can find. docs/identities.md, "Filling a section".

const COEP = {
	"content-type": "text/html",
	"cross-origin-embedder-policy": "require-corp",
	"cross-origin-opener-policy": "same-origin",
};
const HOST = "#bramble-autofill-dropdown";

const JANE: SeededIdentity = {
	name: "Jane",
	first: "Jane",
	last: "Doe",
	email: "jane@example.com",
	street: "1 Main St",
	city: "Toronto",
	region: "Ontario",
	postal: "M5V 2T6",
	country: "CA",
};
const ALEX: SeededIdentity = {
	name: "Alex",
	first: "Alex",
	last: "Roe",
	email: "alex@example.com",
	street: "9 Rue Ste-Catherine",
	city: "Montreal",
	region: "Quebec",
	postal: "H2X 1Y4",
	country: "CA",
};

const doc = (body: string) =>
	`<!doctype html><html lang="en"><head><title>Checkout</title></head><body>${body}</body></html>`;

// A checkout that starts in the United States and swaps its state list for provinces when the
// country changes, as real checkouts do.
const CHECKOUT = doc(`<form>
	<label for="f">First name</label><input id="f" autocomplete="given-name">
	<label for="l">Last name</label><input id="l" autocomplete="family-name">
	<label for="e">Email</label><input id="e" type="email" autocomplete="email">
	<label for="co">Country</label>
	<select id="co" autocomplete="country"><option value="US">United States</option><option value="CA">Canada</option></select>
	<label for="a">Address</label><input id="a" autocomplete="address-line1">
	<label for="c">City</label><input id="c" autocomplete="address-level2">
	<span id="slot"><label for="r">State</label><select id="r" autocomplete="address-level1"><option value="">State</option><option value="NY">New York</option></select></span>
	<label for="z">ZIP code</label><input id="z" autocomplete="postal-code">
</form>
<script>
	document.getElementById("co").addEventListener("change", (e) => {
		document.getElementById("slot").innerHTML = e.target.value === "CA"
			? '<label for="r">Province</label><select id="r" autocomplete="address-level1"><option value="">Province</option><option value="ON">Ontario</option><option value="QC">Quebec</option></select>'
			: '<label for="r">State</label><select id="r" autocomplete="address-level1"><option value="">State</option><option value="NY">New York</option></select>';
	});
</script>`);

// A Select2 country list: the select is clipped away and a combobox drawn beside it.
const SELECT2 =
	doc(`<style>.select2-hidden-accessible{border:0;clip:rect(0 0 0 0);height:1px;margin:-1px;overflow:hidden;padding:0;position:absolute;width:1px}</style>
<form>
	<label for="f">First name</label><input id="f" autocomplete="given-name">
	<label for="l">Last name</label><input id="l" autocomplete="family-name">
	<label for="a">Address</label><input id="a" autocomplete="address-line1">
	<label for="c">City</label><input id="c" autocomplete="address-level2">
	<span><select id="co" class="select2-hidden-accessible" aria-hidden="true" tabindex="-1" autocomplete="country"><option value="">Country</option><option value="US">United States</option><option value="CA">Canada</option></select>
	<span class="select2-container"><span role="combobox" aria-expanded="false" tabindex="0">Country</span></span></span>
</form>`);

const SIGNUP = doc(`<form>
	<label for="f">First name</label><input id="f" autocomplete="given-name">
	<label for="l">Last name</label><input id="l" autocomplete="family-name">
	<label for="e">Email</label><input id="e" type="email" autocomplete="email">
	<label for="p">Password</label><input id="p" type="password" autocomplete="new-password">
	<label for="p2">Confirm password</label><input id="p2" type="password" autocomplete="new-password">
	<button type="submit">Create account</button>
</form>`);

async function serve(page: Page, html: string): Promise<void> {
	await page
		.context()
		.route(/example\.com/, (route) =>
			route.request().resourceType() === "document"
				? route.fulfill({ body: html, headers: COEP })
				: route.fulfill({ status: 200, body: "" }),
		);
}

async function setUp(context: BrowserContext, extensionId: string, who: SeededIdentity[]) {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await enableIdentities(popup);
	for (const identity of who) await seedIdentity(popup, identity);
	await popup.close();
}

/** Open the identity menu on `selector` the way a keyboard does (Alt+ArrowDown), in any mode. */
async function openMenuOn(page: Page, selector: string) {
	const host = page.locator(HOST);
	await expect(async () => {
		await page.locator(selector).focus();
		await page.keyboard.press("Alt+ArrowDown");
		await expect(host).toBeVisible({ timeout: 2000 });
		await expect
			.poll(
				() =>
					host.evaluate(
						(el) => getComputedStyle(el).display !== "none" && el.getAnimations().length === 0,
					),
				{ timeout: 5000 },
			)
			.toBe(true);
	}).toPass({ timeout: 25_000 });
	const box = await host.boundingBox();
	expect(box, "the menu never got a box").not.toBeNull();
	return box!;
}

/** Click the nth row of the open menu (rows live in a closed shadow root, so click by position). */
async function clickRow(page: Page, box: { x: number; y: number }, n: number) {
	await waitOutPickerClickGuard(page);
	await page.mouse.click(box.x + 30, box.y + 6 + 31 + n * 64);
}

async function accessibleNames(page: Page): Promise<string> {
	const cdp = await page.context().newCDPSession(page);
	try {
		const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
			nodes: { name?: { value?: unknown } }[];
		};
		return nodes.map((n) => String(n.name?.value ?? "")).join("\n");
	} finally {
		await cdp.detach();
	}
}

const values = (page: Page, ids: string[]) =>
	Promise.all(ids.map((id) => page.locator(`#${id}`).inputValue()));

test("fills a checkout, the province from the list the country change put in, and names the identity", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId, [JANE]);
	const page = await context.newPage();
	await serve(page, CHECKOUT);
	await page.goto("https://example.com/checkout");
	await clickRow(page, await openMenuOn(page, "#f"), 0);
	await expect(page.locator("#r")).toHaveValue("ON", { timeout: 10_000 });
	expect(await values(page, ["f", "l", "e", "co", "a", "c", "z"])).toEqual([
		"Jane",
		"Doe",
		"jane@example.com",
		"CA",
		"1 Main St",
		"Toronto",
		"M5V 2T6",
	]);
	await expect.poll(() => accessibleNames(page)).toContain("Jane");
});

test("a second pick with another identity replaces every value", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId, [JANE, ALEX]);
	const page = await context.newPage();
	await serve(page, CHECKOUT);
	await page.goto("https://example.com/checkout");
	// Rows are by name: Alex, then Jane.
	await clickRow(page, await openMenuOn(page, "#f"), 1);
	await expect(page.locator("#r")).toHaveValue("ON", { timeout: 10_000 });
	// The identity just used on this site now leads: Jane, then Alex.
	await clickRow(page, await openMenuOn(page, "#f"), 1);
	await expect(page.locator("#r")).toHaveValue("QC", { timeout: 10_000 });
	expect(await values(page, ["f", "l", "e", "a", "c", "z"])).toEqual([
		"Alex",
		"Roe",
		"alex@example.com",
		"9 Rue Ste-Catherine",
		"Montreal",
		"H2X 1Y4",
	]);
});

test("writes a Select2 country list through its hidden select", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId, [JANE]);
	const page = await context.newPage();
	await serve(page, SELECT2);
	await page.goto("https://example.com/checkout");
	await clickRow(page, await openMenuOn(page, "#f"), 0);
	await expect(page.locator("#co")).toHaveValue("CA", { timeout: 10_000 });
	// The rest follow once the form has settled after the country.
	await expect(page.locator("#c")).toHaveValue("Toronto", { timeout: 10_000 });
	expect(await values(page, ["f", "a"])).toEqual(["Jane", "1 Main St"]);
});

test("fills a sign-up's name and email and leaves its password boxes alone", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId, [JANE]);
	const page = await context.newPage();
	await serve(page, SIGNUP);
	await page.goto("https://example.com/join");
	await clickRow(page, await openMenuOn(page, "#f"), 0);
	await expect(page.locator("#e")).toHaveValue("jane@example.com", { timeout: 10_000 });
	expect(await values(page, ["f", "l", "p", "p2"])).toEqual(["Jane", "Doe", "", ""]);
});
