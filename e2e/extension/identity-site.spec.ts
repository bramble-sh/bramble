import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Frame, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	contentScriptCaughtUp,
	createVault,
	drawnMarks,
	enableIdentities,
	markOn,
	openPopup,
	optionsUrl,
	waitOutPickerClickGuard,
	watchContentScript,
} from "./helpers";

// The identity test site (e2e/identity-site), walked with the built extension, so each page does
// what its "Expect" box says. Its people come from its own KeePass sample, imported as a person
// would: Jane (Toronto), Max (Berlin) and Taro (Tokyo). docs/identities.md.

const SITE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../identity-site");
const ORIGIN = "http://localhost:8765";

/** The site on both of the names serve.mjs answers to, the second one a different site. */
async function serveSite(context: BrowserContext): Promise<void> {
	await context.route(/^http:\/\/(localhost|127\.0\.0\.1):8765\//, (route) => {
		const { pathname } = new URL(route.request().url());
		return route.fulfill({
			path: path.join(SITE, pathname.endsWith("/") ? `${pathname}index.html` : pathname),
		});
	});
}

/** A vault with the identities flag on and the site's three people imported from KeePass. */
async function setUp(context: BrowserContext, extensionId: string): Promise<void> {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await enableIdentities(popup);
	const importer = await context.newPage();
	await importer.goto(`${optionsUrl(extensionId)}?screen=import`);
	await importer
		.locator("label")
		.filter({ hasText: /KeePass \(XML\)/ })
		.first()
		.locator('input[type="file"]')
		.setInputFiles(path.join(SITE, "imports/keepass.xml"));
	await expect(importer.getByText(/3 Identities/)).toBeVisible();
	await importer.getByRole("button", { name: /Import 4 items/i }).click();
	await expect(importer.getByRole("heading", { name: /Imported 4 items/i })).toBeVisible();
	await importer.close();
	await popup.close();
	await serveSite(context);
}

const menuFrame = (page: Page) => page.frames().find((f) => f.url().includes("autofill-ui.html"));

/** Open the identity menu on `selector` the keyboard way (Alt+↓) and return the menu's frame. */
async function openMenu(
	page: Page,
	selector: string,
	inFrame: Page | Frame = page,
): Promise<Frame> {
	await expect(async () => {
		await inFrame.locator(selector).focus();
		await page.keyboard.press("Alt+ArrowDown");
		await expect(
			menuFrame(page)?.locator("[data-entry-id]").first() ?? page.locator("#none"),
		).toBeVisible({
			timeout: 2000,
		});
	}).toPass({ timeout: 25_000 });
	return menuFrame(page)!;
}

async function pick(page: Page, selector: string, who: string, inFrame: Page | Frame = page) {
	const menu = await openMenu(page, selector, inFrame);
	await waitOutPickerClickGuard(page, menu);
	await menu.locator("[data-entry-id]").filter({ hasText: who }).click();
}

/** One page at a time, in front: a page fills only while it has focus, as a person's would. */
async function visit(context: BrowserContext, name: string): Promise<Page> {
	for (const open of context.pages()) await open.close();
	const page = await context.newPage();
	await page.goto(`${ORIGIN}/pages/${name}`);
	await page.bringToFront();
	return page;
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

const JANE = "Jane (Toronto)";

test("the address forms fill as their pages say", async ({ context, extensionId }) => {
	await setUp(context, extensionId);

	await test.step("contact form", async () => {
		const page = await visit(context, "contact.html");
		const menu = await openMenu(page, "#name");
		await expect(menu.getByText("Fills name, email, and phone")).toBeVisible();
		await waitOutPickerClickGuard(page, menu);
		await menu.locator("[data-entry-id]").filter({ hasText: JANE }).click();
		await expect(page.locator("#name")).toHaveValue("Jane Doe", { timeout: 10_000 });
		await expect(page.locator("#email")).toHaveValue("jane.doe@example.com");
		await expect(page.locator("#phone")).toHaveValue("+1 416 555 0100");
		await expect(page.locator("#message")).toHaveValue("");
	});

	await test.step("checkout, shipping then billing", async () => {
		const page = await visit(context, "checkout.html");
		await pick(page, "#sfirst", JANE);
		await expect(page.locator("#sregion")).toHaveValue("ON", { timeout: 10_000 });
		await expect(page.locator("#email")).toHaveValue("jane.doe@example.com");
		await expect(page.locator("#sstreet")).toHaveValue("1 Main St");
		await expect(page.locator("#sstreet2")).toHaveValue("Apt 4");
		await expect(page.locator("#scountry")).toHaveValue("CA");
		await expect(page.locator("#sphone")).toHaveValue(/416/);
		await expect(page.locator("#bfirst")).toHaveValue("");
		await pick(page, "#bfirst", JANE);
		await expect(page.locator("#bcity")).toHaveValue("Toronto", { timeout: 10_000 });
		await expect(page.locator("#bregion")).toHaveValue("ON");
	});

	await test.step("checkout without autocomplete", async () => {
		const page = await visit(context, "checkout-labels.html");
		await pick(page, "#fname", JANE);
		await expect(page.locator("#zip")).toHaveValue("M5V 2T6", { timeout: 10_000 });
		await expect(page.locator("#addr1")).toHaveValue("1 Main St");
		await expect(page.locator("#addr2")).toHaveValue("Apt 4");
		await expect(page.locator("#state")).toHaveValue("ON");
		await expect(page.locator("#country")).toHaveValue("38");
	});

	await test.step("split fields", async () => {
		const page = await visit(context, "split-fields.html");
		await pick(page, "#first", JANE);
		await expect(page.locator("#title")).toHaveValue("Ms", { timeout: 10_000 });
		await expect(page.locator("#code")).toHaveValue("+1");
		await expect(page.locator("#national")).toHaveValue(/416/);
		await pick(page, "#street", JANE);
		await expect(page.locator("#postal1")).toHaveValue("M5V", { timeout: 10_000 });
		await expect(page.locator("#postal2")).toHaveValue("2T6");
		await expect(page.locator("#bday-day")).toHaveValue("15");
		await expect(page.locator("#bday-month")).toHaveValue("8");
		await expect(page.locator("#bday-year")).toHaveValue("1990");
		await pick(page, "#first3", JANE);
		await expect(page.locator("#dob")).toHaveValue("15/08/1990", { timeout: 10_000 });
	});
});

test("pages that change under the fill, sign-up and decoys", async ({ context, extensionId }) => {
	await setUp(context, extensionId);

	await test.step("widget, late list and revealed row", async () => {
		const page = await visit(context, "widgets.html");
		await pick(page, "#first", JANE);
		await expect(page.locator("#province")).toHaveValue("ON", { timeout: 10_000 });
		await expect(page.locator("#country")).toHaveValue("CA");
		await expect(page.locator("#country-shown")).toHaveText("Canada");
		await expect(page.locator("#street2")).toHaveValue("Apt 4");
	});

	await test.step("a form that fights back", async () => {
		const page = await visit(context, "fights-back.html");
		await pick(page, "#first", JANE);
		await expect(page.locator("#postal")).toHaveValue("M5V 2T6", { timeout: 10_000 });
		// The fill announces what it left unfilled once it is over, second pass included, so by then
		// the page's count of writes is final. The page's own text says "City not filled" too; the
		// announcement names the identity.
		await expect.poll(() => accessibleNames(page)).toContain(`${JANE}. City not filled`);
		expect(Number(await page.locator("#writes").textContent())).toBeLessThanOrEqual(2);
	});

	await test.step("sign-up", async () => {
		const page = await visit(context, "signup.html");
		const menu = await openMenu(page, "#first");
		await expect(menu.getByText("Fills name and email")).toBeVisible();
		await waitOutPickerClickGuard(page, menu);
		await menu.locator("[data-entry-id]").filter({ hasText: JANE }).click();
		await expect(page.locator("#email")).toHaveValue("jane.doe@example.com", { timeout: 10_000 });
		await expect(page.locator("#password")).toHaveValue("");
		await expect(page.locator("#password2")).toHaveValue("");
	});

	await test.step("hidden decoy fields", async () => {
		const page = await visit(context, "honeypots.html");
		await pick(page, "#first", JANE);
		// The first pass writes the visible boxes in one go, so with the postal code in, it has passed
		// the hidden ones by; the second only writes boxes the page changes or shows.
		await expect(page.locator("#postal")).toHaveValue("M5V 2T6", { timeout: 10_000 });
		for (const id of ["#hp-company", "#hp-phone", "#hp-birthday"]) {
			await expect(page.locator(id)).toHaveValue("");
		}
	});
});

test("other languages, a shadow root and a cross-site frame", async ({ context, extensionId }) => {
	await setUp(context, extensionId);

	await test.step("German", async () => {
		const page = await visit(context, "german.html");
		await pick(page, "#vorname", "Max (Berlin)");
		await expect(page.locator("#plz")).toHaveValue("10115", { timeout: 10_000 });
		await expect(page.locator("#anrede")).toHaveValue("herr");
		await expect(page.locator("#strasse")).toHaveValue("Hauptstraße");
		await expect(page.locator("#hausnummer")).toHaveValue("5");
		await expect(page.locator("#land")).toHaveValue("DE");
		await expect(page.locator("#geburtsdatum")).toHaveValue("04.03.1985");
	});

	await test.step("Japanese", async () => {
		const page = await visit(context, "japanese.html");
		await pick(page, "#sei", "Taro (Tokyo)");
		await expect(page.locator("#zip1")).toHaveValue("100", { timeout: 10_000 });
		await expect(page.locator("#zip2")).toHaveValue("0001");
		await expect(page.locator("#sei")).toHaveValue("山田");
		await expect(page.locator("#mei")).toHaveValue("太郎");
		await expect(page.locator("#pref")).toHaveValue("13");
		await expect(page.locator("#sei-kana")).toHaveValue("");
		await expect(page.locator("#mei-kana")).toHaveValue("");
	});

	await test.step("shadow root", async () => {
		const page = await visit(context, "shadow-dom.html");
		await pick(page, "address-form #first", JANE);
		await expect(page.locator("address-form #city")).toHaveValue("Toronto", { timeout: 10_000 });
		await expect(page.locator("address-form #country")).toHaveValue("CA");
	});

	await test.step("cross-site frame", async () => {
		const page = await visit(context, "iframe.html");
		let frame: Frame | undefined;
		await expect(async () => {
			frame = page.frames().find((f) => f.url().includes("frame-address.html"));
			expect(frame).toBeDefined();
		}).toPass();
		await pick(page, "#first", JANE, frame!);
		expect(menuFrame(page)?.parentFrame()).toBe(page.mainFrame());
		await expect(frame!.locator("#city")).toHaveValue("Toronto", { timeout: 10_000 });
	});
});

test("forms that aren't about you offer no identity", async ({ context, extensionId }) => {
	await setUp(context, extensionId);
	const page = await visit(context, "negatives.html");
	await expect(() => watchContentScript(page)).toPass();
	for (const selector of ["#user", "#news-email", "#store-city", "#gift-name", "#wallet"]) {
		await page.locator(selector).focus();
		await page.keyboard.press("Alt+ArrowDown");
		// Whatever the keys asked is answered and handled: a menu it called for is up.
		await contentScriptCaughtUp(page);
		const rows = menuFrame(page)?.locator("[data-entry-id]").filter({ hasText: JANE });
		if (rows) await expect(rows, selector).toHaveCount(0);
	}
});

// The shared fixture starts every spec in focus mode, which draws no marks; the product default
// is icon mode, which is what the site's pages describe.
test("in icon mode, each section takes one mark, on its first box", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));
	const page = await visit(context, "checkout.html");
	// The email has no section of its own, so it opens the shipping section.
	await markOn(page.locator("#email"));
	await markOn(page.locator("#bfirst"));
	await expect(drawnMarks(page)).toHaveCount(2);
});
