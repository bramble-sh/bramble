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

/** A box for the detail `token` asks for, with the token as its id. */
const box = (token: string, attrs = "") =>
	`<label for="${token}">${token}</label><input id="${token}" autocomplete="${token}" ${attrs}>`;

test("fills the boxes people see, and leaves the ones the page keeps out of sight", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId, [JANE]);
	const page = await context.newPage();
	await serve(
		page,
		doc(`<style>
			.out { position: absolute; left: 6000px; top: 40px; }
			.under { position: relative; width: 300px; height: 30px; }
			.sheet { position: absolute; inset: 0; background: #fff; }
			.open .out { position: static; }
			.open .shut { height: auto !important; }
			.open .cut { clip-path: none !important; }
			.open .sheet { display: none; }
		</style>
		<form>
			${box("given-name")} ${box("family-name")}
			<div class="out">${box("address-line1")}</div>
			<div class="under">${box("address-level1")}<div class="sheet"></div></div>
			<div class="cut" style="clip-path: inset(100%)">${box("address-level2")}</div>
			<div style="height: 1500px"></div>
			<div class="shut" style="height: 0; overflow: hidden">${box("postal-code")}</div>
			${box("email", 'type="email"')}
		</form>`),
	);
	await page.goto("https://example.com/contact");
	const seen = ["given-name", "family-name", "email"];
	const hidden = ["address-line1", "address-level1", "address-level2", "postal-code"];

	await clickRow(page, await openMenuOn(page, "#given-name"), 0);
	// The last box in the form, so the fill has been past every one before it.
	await expect(page.locator("#email")).toHaveValue("jane@example.com", { timeout: 10_000 });
	// A click ends the pass that looks at the form again.
	await page.mouse.click(600, 300);
	expect(await values(page, [...seen, ...hidden])).toEqual([
		"Jane",
		"Doe",
		"jane@example.com",
		"",
		"",
		"",
		"",
	]);

	await page.evaluate(() => document.body.classList.add("open"));
	await clickRow(page, await openMenuOn(page, "#given-name"), 0);
	await expect(page.locator("#postal-code")).toHaveValue("M5V 2T6", { timeout: 10_000 });
	expect(await values(page, hidden)).toEqual(["1 Main St", "Ontario", "Toronto", "M5V 2T6"]);
});

test("fills the boxes people scroll to, and one under a bar that stays put", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId, [JANE]);
	const page = await context.newPage();
	await serve(
		page,
		doc(`<style>
			body { margin: 0; }
			.notice { position: fixed; left: 0; right: 0; bottom: 0; height: 200px; background: #eee; }
			.panel { height: 260px; overflow-y: auto; }
			.float { position: relative; }
			.float label { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }
		</style>
		<script>
			customElements.define("scroll-box", class extends HTMLElement {
				constructor() {
					super();
					this.attachShadow({ mode: "open" }).innerHTML =
						'<div style="height: 60px; overflow-y: auto"><div style="height: 300px"></div><slot></slot></div>';
				}
			});
		</script>
		<form>
			<div class="panel">
				${box("given-name")} ${box("family-name")}
				<div style="height: 600px"></div>
				${box("address-line1")}
			</div>
			<scroll-box style="display: block">${box("address-level1")}</scroll-box>
			<div class="float" style="width: 200px">${box("address-level2")}</div>
			<div style="position: absolute; top: calc(100vh - 100px)">${box("postal-code")}</div>
			<div style="height: 2000px"></div>
			${box("email", 'type="email"')}
		</form>
		<div class="notice">We use cookies</div>`),
	);
	await page.goto("https://example.com/contact");
	await clickRow(page, await openMenuOn(page, "#given-name"), 0);
	await expect(page.locator("#email")).toHaveValue("jane@example.com", { timeout: 10_000 });
	expect(
		await values(page, [
			"given-name",
			"family-name",
			"address-line1",
			"address-level1",
			"address-level2",
			"postal-code",
		]),
	).toEqual(["Jane", "Doe", "1 Main St", "Ontario", "Toronto", "M5V 2T6"]);
});

test("sends what the open menu named, whatever the form asks for since", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId, [JANE]);
	const page = await context.newPage();
	await serve(
		page,
		doc(`<form>${box("given-name")} ${box("family-name")} ${box("organization")}
			${box("email", 'type="email"')}</form>`),
	);
	await page.goto("https://example.com/contact");
	const menu = await openMenuOn(page, "#given-name");
	await page
		.locator("#organization")
		.evaluate((el) => el.setAttribute("autocomplete", "postal-code"));
	await clickRow(page, menu, 0);
	await expect(page.locator("#email")).toHaveValue("jane@example.com", { timeout: 10_000 });
	await page.mouse.click(600, 300);
	expect(await values(page, ["given-name", "family-name", "organization"])).toEqual([
		"Jane",
		"Doe",
		"",
	]);

	await clickRow(page, await openMenuOn(page, "#given-name"), 0);
	await expect(page.locator("#organization")).toHaveValue("M5V 2T6", { timeout: 10_000 });
});
