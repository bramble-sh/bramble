import type { BrowserContext, Frame, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	createVault,
	extensionSees,
	onOrigin,
	openPopup,
	pickerStillUp,
	seedExampleLogin,
	waitOutPickerClickGuard,
} from "./helpers";

// The open menu is in the browser's top layer, over everything the page draws: its z-index, its
// filters and its overlays can't change what the user sees there. What gets into the top layer
// after it is covered again by the menu, and a menu the browser can't call visible fills nothing
// (picker-iframe, picker-relay and autofill-inline.spec.ts have a page that keeps covering it).

const LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 0; height: 200vh; background: #fff }
	form { padding: 40px }
	input { display: block; width: 300px; height: 40px }
</style></head><body><form>
	<input id="user" name="username" type="text" autocomplete="username" />
	<input id="pass" name="password" type="password" autocomplete="current-password" />
</form></body></html>`;

const uiFrame = (page: Page): Frame | undefined =>
	page.frames().find((f) => f.url().includes("autofill-ui.html"));

const host = (page: Page) => page.locator('div[id^="tp-"]');

async function openMenu(
	context: BrowserContext,
	extensionId: string,
	before?: (page: Page) => Promise<unknown>,
): Promise<Page> {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await page.route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({ body: LOGIN, headers: { "content-type": "text/html" } })
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://example.com/");
	await before?.(page);
	await expect(async () => {
		await page.locator("#user").click();
		await expect(uiFrame(page)!.locator("[data-entry-id]")).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 20_000 });
	return page;
}

async function clickRow(page: Page): Promise<void> {
	await waitOutPickerClickGuard(page);
	const row = (await uiFrame(page)!.locator("[data-entry-id]").boundingBox())!;
	await page.mouse.click(row.x + row.width / 2, row.y + row.height / 2);
}

/** An opaque sheet over the whole page that clicks pass through. */
const drawSheet = (page: Page, popover = false) =>
	page.evaluate((asPopover) => {
		const sheet = document.createElement("div");
		sheet.style.cssText =
			"position:fixed;inset:0;width:100vw;height:100vh;margin:0;border:0;background:#fff;z-index:2147483647;pointer-events:none";
		document.documentElement.append(sheet);
		if (!asPopover) return;
		sheet.popover = "manual";
		sheet.showPopover();
	}, popover);

const filled = (page: Page) =>
	expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 10_000 });

test("the menu is over a sheet the page draws on top of everything", async ({
	context,
	extensionId,
}) => {
	const page = await openMenu(context, extensionId);
	await drawSheet(page);
	await clickRow(page);
	await filled(page);
});

test("the menu comes back over a popover the page opens", async ({ context, extensionId }) => {
	const page = await openMenu(context, extensionId);
	await waitOutPickerClickGuard(page);
	await drawSheet(page, true);
	await clickRow(page);
	await filled(page);
});

// Dark Reader's filter mode inverts every page's root, which cost the menu its clicks.
for (const [how, pick] of [
	["a click", clickRow],
	[
		"Enter",
		async (page: Page) => {
			await page.keyboard.press("ArrowDown");
			await page.keyboard.press("Enter");
		},
	],
] as const) {
	test(`${how} fills on a page whose root is filtered`, async ({ context, extensionId }) => {
		const page = await openMenu(context, extensionId, (p) =>
			p.addStyleTag({ content: "html { filter: invert(1) hue-rotate(180deg) }" }),
		);
		await pick(page);
		await filled(page);
	});
}

test("a page's own style for popovers leaves the menu alone", async ({ context, extensionId }) => {
	const page = await openMenu(context, extensionId, (p) =>
		p.addStyleTag({
			content: `
				[popover] { inset: 0; margin: auto; padding: 40px; width: 90vw; height: 90vh; opacity: 0;
					border: 9px solid red; background: red; box-shadow: 0 0 0 99px red; filter: blur(9px);
					transition: all 5s allow-discrete }
				[popover]::backdrop { background: rgb(0, 0, 0); opacity: 1 }`,
		}),
	);
	const field = (await page.locator("#user").boundingBox())!;
	await expect
		.poll(async () => {
			const box = (await host(page).boundingBox())!;
			return Math.abs(box.y - (field.y + field.height)) < 6 && Math.abs(box.x - field.x) < 6;
		})
		.toBe(true);
	// The page behind it is as it was: no backdrop.
	const corner = await page.screenshot({ clip: { x: 900, y: 500, width: 1, height: 1 } });
	const pixel = await page.evaluate(async (png) => {
		const image = new Image();
		image.src = `data:image/png;base64,${png}`;
		await image.decode();
		const canvas = document.createElement("canvas").getContext("2d")!;
		canvas.drawImage(image, 0, 0);
		return [...canvas.getImageData(0, 0, 1, 1).data];
	}, corner.toString("base64"));
	expect(pixel).toEqual([255, 255, 255, 255]);
	await clickRow(page);
	await filled(page);
});

test("the open menu scrolls with the page", async ({ context, extensionId }) => {
	const page = await openMenu(context, extensionId);
	await waitOutPickerClickGuard(page);
	// Read in the task that scrolls, before the menu's own tracking has a frame to follow in.
	const gap = () =>
		page.evaluate(() => {
			const y = (el: Element) => el.getBoundingClientRect().y;
			const menu = document.querySelector('div[id^="tp-"]:popover-open')!;
			const before = y(menu) - y(document.getElementById("user")!);
			window.scrollBy(0, 30);
			return [before, y(menu) - y(document.getElementById("user")!)];
		});
	const [before, after] = await gap();
	expect(after).toBeCloseTo(before!, 0);
	await clickRow(page);
	await filled(page);
});

test("a page that keeps the menu out of the top layer gets no fill from under a sheet", async ({
	context,
	extensionId,
}) => {
	const page = await openMenu(context, extensionId, (p) =>
		p.evaluate(() =>
			document.addEventListener("beforetoggle", (e) => e.preventDefault(), { capture: true }),
		),
	);
	await waitOutPickerClickGuard(page);
	await drawSheet(page);
	await expect(async () => {
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Enter");
		await expect(uiFrame(page)!.locator(".tp-hint")).toBeVisible({ timeout: 500 });
	}).toPass({ timeout: 5000 });
	expect(await pickerStillUp(host(page))).toBe(true);
	await expect(page.locator("#user")).toHaveValue("");
});

// Another site's login in a frame draws its menu in that frame, where the page around it can cover it
// from outside.
test("a menu in a cross-site frame fills, and not from under the outer page's sheet", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	const outer = `<!doctype html><title>shop</title><iframe src="https://example.com/" style="width: 600px; height: 500px"></iframe>`;
	await context.route(/^https:\/\/(shop\.test|example\.com)\//, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: onOrigin(route.request().url(), "https://example.com") ? LOGIN : outer,
					headers: { "content-type": "text/html" },
				})
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://shop.test/");
	const login = () => page.frames().find((f) => onOrigin(f.url(), "https://example.com"))!;
	const open = async () => {
		await expect(async () => {
			await login().locator("#user").click();
			await expect(uiFrame(page)!.locator("[data-entry-id]")).toBeVisible({ timeout: 2000 });
		}).toPass({ timeout: 20_000 });
		expect(uiFrame(page)!.parentFrame()).toBe(login());
	};
	await open();
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(login().locator("#user")).toHaveValue("alice@example.com");

	await page.goto("https://shop.test/");
	await open();
	await waitOutPickerClickGuard(page, uiFrame(page));
	await drawSheet(page);
	await extensionSees(uiFrame(page)!, false);
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(uiFrame(page)!.locator(".tp-hint")).toBeVisible();
	await expect(login().locator("#user")).toHaveValue("");
});

test("the page has no popover of ours open once the menu closes", async ({
	context,
	extensionId,
}) => {
	const page = await openMenu(context, extensionId);
	const open = () => page.evaluate(() => document.querySelectorAll(":popover-open").length);
	expect(await open()).toBe(1);
	await page.keyboard.press("Escape");
	await expect.poll(open).toBe(0);
});
