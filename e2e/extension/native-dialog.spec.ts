import type { BrowserContext, Frame, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	clickCornerAction,
	createVault,
	markCenter,
	markOn,
	onOrigin,
	openPopup,
	seedExampleCard,
	seedExampleLogin,
	waitOutPickerClickGuard,
} from "./helpers";

// A <dialog> opened with showModal() is in the browser's top layer: it paints over every z-index and
// makes the rest of the page inert. Bramble's UI hung off <body>, so the menu opened behind the
// sign-in dialog, dimmed by its backdrop, and took no clicks. Reported on amctheatres.com, whose
// form this is. A role="dialog" <div> has none of this (modal-pointer-events.spec.ts).

const COEP = {
	"cross-origin-embedder-policy": "require-corp",
	"cross-origin-opener-policy": "same-origin",
};

const FORM = `<form id="login">
	<label for="x-email">Email</label>
	<input id="email" required autocomplete="email" type="text" name="email">
	<label for="x-password">Password</label>
	<input id="password" required autocomplete="current-password" type="password" name="password">
	<button type="submit">Sign in</button>
</form>`;

// Clipped and transformed, as a dialog that scrolls and slides in is: a menu inside its box alone
// would be cut off at the dialog's edge.
const STYLE = `<style>
	body { height: 200vh; margin: 0 }
	input { display: block; width: 300px; height: 40px }
	dialog { overflow: hidden; transform: translateY(4px); padding: 12px }
	dialog::backdrop { background: rgba(0, 0, 0, 0.6) }
</style>`;

const page$ = (body: string) =>
	`<!doctype html><html><head><title>Sign in</title>${STYLE}</head><body>${body}</body></html>`;

/** The sign-in form in a dialog the page builds when its button is pressed. */
const DIALOG = page$(`<button id="open" type="button">Open</button><div id="slot"></div>
	<script>
		document.getElementById("open").onclick = () => {
			document.getElementById("slot").innerHTML = \`<dialog>${FORM}</dialog>\`;
			document.querySelector("dialog").showModal();
		};
	</script>`);

async function serve(page: Page, body: string, headers: Record<string, string> = {}) {
	await page
		.context()
		.route(/example\.com/, (route) =>
			route.request().resourceType() === "document"
				? route.fulfill({ body, headers: { "content-type": "text/html", ...headers } })
				: route.fulfill({ status: 200, body: "" }),
		);
}

async function withLogin(context: BrowserContext, extensionId: string): Promise<Page> {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	return popup;
}

const uiFrame = (page: Page): Frame | undefined =>
	page.frames().find((f) => f.url().includes("autofill-ui.html"));

/** Open the menu on `selector` and click its first row with the real mouse, which lands on whatever
 *  is on top there. */
async function pickFrom(page: Page, selector: string): Promise<void> {
	await expect(async () => {
		await page.locator(selector).click();
		await expect(uiFrame(page)!.locator("[data-entry-id]")).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 20_000 });
	await clickRow(page);
}

async function clickRow(page: Page): Promise<void> {
	await waitOutPickerClickGuard(page);
	const row = (await uiFrame(page)!.locator("[data-entry-id]").first().boundingBox())!;
	await page.mouse.click(row.x + row.width / 2, row.y + row.height / 2);
}

/** Click the mark in the email field, and wait for the menu it opens. */
async function openFromMark(page: Page): Promise<void> {
	await markOn(page.locator("#email"));
	const at = await markCenter(page.locator("#email"));
	await page.mouse.click(at.x, at.y);
	await expect.poll(() => uiFrame(page)?.locator("[data-entry-id]").isVisible()).toBe(true);
}

test("the menu fills a form in a native modal dialog", async ({ context, extensionId }) => {
	await withLogin(context, extensionId);
	const page = await context.newPage();
	await serve(page, DIALOG);
	await page.goto("https://example.com/");
	await page.locator("#open").click();
	await pickFrom(page, "#email");
	await expect(page.locator("#email")).toHaveValue("alice@example.com");
	await expect(page.locator("#password")).not.toHaveValue("");
});

test("the menu sits under its field and past the dialog's edge", async ({
	context,
	extensionId,
}) => {
	await withLogin(context, extensionId);
	const page = await context.newPage();
	await serve(page, DIALOG);
	await page.goto("https://example.com/");
	// The page scrolled: a menu in the top layer counts from the viewport, not the document.
	await page.evaluate(() => window.scrollTo(0, 120));
	await page.evaluate(() => document.getElementById("open")!.click());
	// By keyboard: the email field's menu, open since the dialog focused it, is over this one.
	await expect(async () => {
		await page.locator("#email").focus();
		await page.keyboard.press("Tab");
		await expect(page.locator("#password")).toBeFocused();
		await expect(uiFrame(page)!.locator("[data-entry-id]")).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 20_000 });
	const field = (await page.locator("#password").boundingBox())!;
	const host = page.locator('div[id^="tp-"]:visible');
	await expect
		.poll(async () => {
			const box = (await host.boundingBox())!;
			return Math.abs(box.y - (field.y + field.height)) < 6 && Math.abs(box.x - field.x) < 6;
		})
		.toBe(true);
	const dialog = (await page.locator("dialog").boundingBox())!;
	const menu = (await host.boundingBox())!;
	expect(menu.y + menu.height).toBeGreaterThan(dialog.y + dialog.height);
	await clickRow(page);
	await expect(page.locator("#email")).toHaveValue("alice@example.com");
});

test("the shadow-DOM menu fills a form in a native modal dialog", async ({
	context,
	extensionId,
}) => {
	await withLogin(context, extensionId);
	const page = await context.newPage();
	// COEP forces the shadow renderer.
	await serve(page, DIALOG, COEP);
	await page.goto("https://example.com/");
	await page.locator("#open").click();
	const host = page.locator("#bramble-autofill-dropdown");
	await expect(async () => {
		await page.locator("#email").click();
		await expect(host).toBeAttached({ timeout: 2000 });
	}).toPass({ timeout: 20_000 });
	await waitOutPickerClickGuard(page);
	const box = (await host.boundingBox())!;
	await page.mouse.click(box.x + 30, box.y + 24);
	await expect(page.locator("#email")).toHaveValue("alice@example.com");
});

test("the in-field mark opens the menu in a native modal dialog", async ({
	context,
	extensionId,
}) => {
	const popup = await withLogin(context, extensionId);
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));
	const page = await context.newPage();
	await serve(page, DIALOG);
	await page.goto("https://example.com/");
	await page.locator("#open").click();
	await openFromMark(page);
	await clickRow(page);
	await expect(page.locator("#email")).toHaveValue("alice@example.com");
});

test("the menu comes back over a dialog that closes and opens again", async ({
	context,
	extensionId,
}) => {
	await withLogin(context, extensionId);
	const page = await context.newPage();
	await serve(page, page$(`<dialog>${FORM}</dialog>`));
	await page.goto("https://example.com/");
	const dialog = page.locator("dialog");
	// The dialog enters the top layer again each time, above anything already there.
	for (let round = 0; round < 3; round++) {
		await dialog.evaluate((d: HTMLDialogElement) => {
			d.querySelector("form")!.reset();
			d.showModal();
		});
		await pickFrom(page, "#email");
		await expect(page.locator("#email")).toHaveValue("alice@example.com");
		await dialog.evaluate((d: HTMLDialogElement) => d.close());
	}
});

test("the menu follows the form into a dialog and out again", async ({ context, extensionId }) => {
	await withLogin(context, extensionId);
	const page = await context.newPage();
	await serve(page, page$(`<div id="slot"></div><template>${FORM}</template>`));
	await page.goto("https://example.com/");
	for (const modal of [false, true, false]) {
		await page.evaluate((inDialog) => {
			const slot = document.getElementById("slot")!;
			const form = document.querySelector("template")!.content.cloneNode(true);
			const box = document.createElement(inDialog ? "dialog" : "div");
			box.append(form);
			slot.replaceChildren(box);
			if (box instanceof HTMLDialogElement) box.showModal();
		}, modal);
		await pickFrom(page, "#email");
		await expect(page.locator("#email")).toHaveValue("alice@example.com");
	}
});

test("the menu fills a form in a popover", async ({ context, extensionId }) => {
	await withLogin(context, extensionId);
	const page = await context.newPage();
	await serve(page, page$(`<div id="pop" popover style="overflow: hidden">${FORM}</div>`));
	await page.goto("https://example.com/");
	await page.locator("#pop").evaluate((p: HTMLElement) => p.showPopover());
	await pickFrom(page, "#email");
	await expect(page.locator("#email")).toHaveValue("alice@example.com");
});

test("the menu fills a form slotted into a component's own dialog", async ({
	context,
	extensionId,
}) => {
	const popup = await withLogin(context, extensionId);
	const page = await context.newPage();
	await serve(
		page,
		page$(`<x-dialog><div slot="content">${FORM}</div></x-dialog>
			<script>
				customElements.define("x-dialog", class extends HTMLElement {
					connectedCallback() {
						this.attachShadow({ mode: "open" }).innerHTML =
							'<dialog style="overflow: hidden"><slot name="content"></slot></dialog>';
					}
				});
			</script>`),
	);
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));
	await page.goto("https://example.com/");
	await page
		.locator("x-dialog")
		.evaluate((x) => x.shadowRoot!.querySelector("dialog")!.showModal());
	await openFromMark(page);
	await clickRow(page);
	await expect(page.locator("#email")).toHaveValue("alice@example.com");
});

for (const [name, leave] of [
	["over an open dialog", null],
	["once the dialog closes", "close"],
	["once the page takes the dialog out", "remove"],
] as const) {
	test(`the save card takes a click ${name}`, async ({ context, extensionId }) => {
		const popup = await context.newPage();
		await createVault(popup, extensionId);
		const page = await context.newPage();
		// Signing in swaps the dialog's form for its next step, without navigating.
		await serve(
			page,
			DIALOG.replace(
				"</script>",
				`document.addEventListener("submit", (e) => {
				e.preventDefault();
				setTimeout(() => { e.target.outerHTML = "<p>Welcome</p><button>Done</button>"; }, 100);
			});</script>`,
			),
		);
		const prompt = page.locator("#bramble-corner-prompt");
		const topAtCard = () =>
			prompt.evaluate((card) => {
				const r = card.getBoundingClientRect();
				return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === card;
			});
		await page.goto("https://example.com/");
		await page.locator("#open").click();
		await page.locator("#email").fill("carol@example.com");
		await page.locator("#password").fill("C4rol-Modal-Pw");
		await page.getByRole("button", { name: "Sign in" }).click();
		await expect(prompt).toBeAttached({ timeout: 10_000 });
		await expect(page.locator("dialog")).toBeVisible();
		await expect.poll(topAtCard).toBe(true);
		if (leave) {
			await page.locator("dialog").evaluate((d: HTMLDialogElement, how) => d[how](), leave);
			await expect.poll(topAtCard).toBe(true);
		}
		await clickCornerAction(page, "save");
		await expect(prompt).toHaveCount(0, { timeout: 10_000 });

		await openPopup(popup, extensionId);
		await expect(popup.getByText("carol@example.com")).toBeVisible();
	});
}

test("a relayed menu fills a card frame in a native modal dialog", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleCard(popup);

	const MERCHANT = "https://merchant.example";
	const PCI = "https://pci.example";
	const checkout = page$(
		`<dialog><iframe src="${PCI}/number" style="height: 47px; width: 432px; border: 0; display: block"></iframe></dialog>
		<script>document.querySelector("dialog").showModal();</script>`,
	);
	const cardFrame = `<!doctype html><title>card</title><body style="margin: 0"><input autocomplete="cc-number" id="number" name="number" inputmode="numeric">`;
	const page = await context.newPage();
	await context.route(/^https:\/\/(merchant|pci)\.example\//, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: onOrigin(route.request().url(), PCI) ? cardFrame : checkout,
					headers: { "content-type": "text/html" },
				})
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto(`${MERCHANT}/`);
	const card = () => page.frames().find((f) => onOrigin(f.url(), PCI))!;
	await expect(async () => {
		await card().locator("#number").focus();
		await expect.poll(() => uiFrame(page), { timeout: 5000 }).toBeDefined();
		await expect(uiFrame(page)!.locator("[data-entry-id]")).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 25_000 });
	expect(uiFrame(page)!.parentFrame()).toBe(page.mainFrame());
	await clickRow(page);
	await expect(card().locator("#number")).toHaveValue("4242424242424242", { timeout: 15_000 });
});
