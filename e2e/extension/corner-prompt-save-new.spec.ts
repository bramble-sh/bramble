import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	clickCornerAction,
	clickCornerElement,
	cornerBox,
	cornerHas,
	cornerText,
	cornerValue,
	createVault,
	extensionSees,
	openPopup,
	PRESS_MS,
	pressCornerAction,
	seedExampleLogin,
	waitOutCardClickGuard,
	waitOutCardKeyGuard,
} from "./helpers";

// "Save as new" on the update-login corner card must add a separate login and leave the saved
// one alone. It used to reply with the plain save action, whose dedupe upgrades a
// single-candidate capture to an update, so the button rotated the existing login instead.

const PROMPT = "#bramble-corner-prompt";

const STAY_ON_PAGE = `<script>
		document.getElementById('login').addEventListener('submit', function (e) {
			e.preventDefault();
			setTimeout(function () { document.getElementById('login').remove(); }, 100);
		});
	</script>`;

// Signs in without navigating, so the card lands on this document (the SPA path).
const LOGIN = `<!doctype html><html><head><title>login</title></head><body>
	<form id="login">
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
	${STAY_ON_PAGE}
</body></html>`;

async function serve(page: Page, html: string): Promise<void> {
	await page
		.context()
		.route(/example\.com/, (route) =>
			route.request().resourceType() === "document"
				? route.fulfill({ body: html, headers: { "content-type": "text/html" } })
				: route.fulfill({ status: 200, body: "" }),
		);
}

async function hasPendingCapture(context: BrowserContext): Promise<boolean> {
	const sw = await backgroundWorker(context);
	return sw.evaluate(async () => {
		// Keyed by the capturing tab, then the domain: capture.pending.<tabId>.example.com.
		const all = await chrome.storage.session.get(null);
		return Object.keys(all).some((k) => /^capture\.pending\.\d+\.example\.com$/.test(k));
	});
}

/** Open a login from the vault list, read its detail view with the password revealed, and go back. */
async function readLogin(popup: Page, name: string) {
	await popup.getByText(name, { exact: true }).click();
	await expect(popup.getByRole("button", { name: "Edit entry" })).toBeVisible();
	await popup.getByRole("button", { name: "Show password", exact: true }).click();
	const text = await popup.locator("#root").innerText();
	await popup.getByRole("button", { name: "Go back" }).click();
	return text;
}

test("'Save as new' on the update card adds a login and keeps the existing one", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, "https://bar.example.com");

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://bar.example.com/");

	// The same account with a new password on the host its login is saved for, so the card offers
	// to update it.
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("B0b-Second-Account-Pw");
	await page.getByRole("button", { name: "Sign in" }).click();

	await expect(page.locator(PROMPT)).toBeAttached({ timeout: 10_000 });
	await expect.poll(() => hasPendingCapture(context)).toBe(true);
	await clickCornerAction(page, "save-new");
	await expect(page.locator(PROMPT)).toHaveCount(0);
	// The stash is cleared once the background has committed the reply.
	await expect.poll(() => hasPendingCapture(context), { timeout: 10_000 }).toBe(false);

	await openPopup(popup, extensionId);
	await expect(popup.getByText("Example Login", { exact: true })).toBeVisible();
	await expect(popup.getByText("bar.example.com", { exact: true })).toBeVisible();

	const existing = await readLogin(popup, "Example Login");
	expect(existing).toContain("https://bar.example.com");
	expect(existing).toContain("alice@example.com");
	expect(existing).toContain("s3cr3t-pw-01");
	expect(existing).not.toContain("B0b-Second-Account-Pw");

	const added = await readLogin(popup, "bar.example.com");
	expect(added).toContain("https://bar.example.com");
	expect(added).toContain("alice@example.com");
	expect(added).toContain("B0b-Second-Account-Pw");
});

test("a click through a decoy over the card changes nothing; the keyboard still does", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, "https://bar.example.com");

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://bar.example.com/");
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("B0b-Second-Account-Pw");
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.locator(PROMPT)).toBeAttached({ timeout: 10_000 });
	await expect.poll(() => hasPendingCapture(context)).toBe(true);

	// Held still long enough that only the decoy can refuse the click.
	await waitOutCardKeyGuard(page);

	// Painted over the card, so the user aims at it, and clicks pass straight through it to the
	// button. No hit test sees it; Chromium's IntersectionObserver v2 does.
	await page.evaluate(() => {
		const decoy = document.createElement("div");
		decoy.style.cssText =
			"position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:rgba(255,255,255,0.6)";
		document.body.appendChild(decoy);
	});
	await extensionSees(page.locator(PROMPT), false);
	await clickCornerElement(page, '[data-tp-action="update"]');
	// The click is handled by now. Taken, it would have removed the card; refused as covered, it
	// says to use the keyboard.
	expect(await cornerHas(page, ".tp-hint")).toBe(true);
	await expect(page.locator(PROMPT)).toHaveCount(1);
	expect(await hasPendingCapture(context)).toBe(true);

	await pressCornerAction(page, "update");
	await expect(page.locator(PROMPT)).toHaveCount(0);
	await expect.poll(() => hasPendingCapture(context), { timeout: 10_000 }).toBe(false);
	await openPopup(popup, extensionId);
	expect(await readLogin(popup, "Example Login")).toContain("B0b-Second-Account-Pw");
});

test("a click on a card the page just relaid or slid under the cursor changes nothing", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, "https://bar.example.com");

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://bar.example.com/");
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("B0b-Second-Account-Pw");
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.locator(PROMPT)).toBeAttached({ timeout: 10_000 });
	await expect.poll(() => hasPendingCapture(context)).toBe(true);
	// Long enough on screen that only the change below can refuse a click.
	await waitOutCardClickGuard(page);
	const centre = (b: { x: number; y: number; width: number; height: number }) => ({
		x: b.x + b.width / 2,
		y: b.y + b.height / 2,
	});

	// The page's font settings, inherited through the shadow boundary (the buttons' font is
	// `inherit`), change the buttons' widths and so their places while the card's own box stays put.
	const before = await cornerBox(page, '[data-tp-action="update"]');
	await page.evaluate(() => {
		(document.getElementById("bramble-corner-prompt") as HTMLElement).style.fontVariantCaps =
			"all-small-caps";
	});
	await expect
		.poll(async () => (await cornerBox(page, '[data-tp-action="update"]')).x)
		.not.toBe(before.x);
	const moved = centre(await cornerBox(page, '[data-tp-action="update"]'));
	await page.mouse.click(moved.x, moved.y);
	// The click is handled by now, and a taken one removes the card at once.
	await expect(page.locator(PROMPT)).toHaveCount(1);

	// Slid under the cursor as it arrives, with the page busy so the click lands before a frame.
	await waitOutCardClickGuard(page);
	const at = centre(await cornerBox(page, '[data-tp-action="update"]'));
	await page.evaluate(() => {
		const host = document.getElementById("bramble-corner-prompt") as HTMLElement;
		const stall = () => {
			const until = performance.now() + 150;
			while (performance.now() < until);
		};
		const opts = { once: true, capture: true };
		window.addEventListener(
			"mousemove",
			() => {
				host.style.transform = "translate(-200px, 150px)";
				stall();
			},
			opts,
		);
		window.addEventListener("mousedown", stall, opts);
	});
	await page.mouse.click(at.x - 200, at.y + 150);
	await expect(page.locator(PROMPT)).toHaveCount(1);
	expect(await hasPendingCapture(context)).toBe(true);

	// Left still, it takes the click, pressed as long as a person presses: the button's own press
	// effect is not the card moving.
	await waitOutCardClickGuard(page);
	const still = centre(await cornerBox(page, '[data-tp-action="update"]'));
	await page.mouse.click(still.x, still.y, { delay: PRESS_MS });
	await expect(page.locator(PROMPT)).toHaveCount(0);
	await expect.poll(() => hasPendingCapture(context), { timeout: 10_000 }).toBe(false);
	await openPopup(popup, extensionId);
	expect(await readLogin(popup, "Example Login")).toContain("B0b-Second-Account-Pw");
});

// Any host under a site can capture a sign-in. A login saved for another of its hosts is reached
// through the menu, never offered as the update.
test("a login saved for another host of the site is not offered as the update", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, "https://foo.example.com");

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://bar.example.com/");
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("B0b-Second-Account-Pw");
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.locator(PROMPT)).toBeAttached({ timeout: 10_000 });
	await expect.poll(() => hasPendingCapture(context)).toBe(true);

	expect(await cornerHas(page, '[data-tp-action="update"]')).toBe(false);
	await clickCornerAction(page, "toggle-menu");
	expect(await cornerHas(page, '[data-tp-action="update-existing"]')).toBe(true);
	await clickCornerAction(page, "save");
	await expect(page.locator(PROMPT)).toHaveCount(0);
	await expect.poll(() => hasPendingCapture(context), { timeout: 10_000 }).toBe(false);

	await openPopup(popup, extensionId);
	const existing = await readLogin(popup, "Example Login");
	expect(existing).toContain("s3cr3t-pw-01");
	expect(existing).not.toContain("B0b-Second-Account-Pw");
	expect(await readLogin(popup, "bar.example.com")).toContain("B0b-Second-Account-Pw");
});

// A sign-in on one host that lands on another: the card follows the tab, but the landing page never
// had the login, so the card puts neither value in its document. The Username frame, which the
// page can't read, still shows the username, and Save still saves both.
test("a card on another host than the sign-in holds neither value in the page", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);

	const page = await context.newPage();
	await serve(
		page,
		LOGIN.replace(
			'<form id="login">',
			'<form id="login" method="post" action="https://www.example.com/home">',
		).replace(STAY_ON_PAGE, ""),
	);
	await page.goto("https://login.example.com/");
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("C4rol-Landing-Pw");
	await page.getByRole("button", { name: "Sign in" }).click();
	await page.waitForURL("https://www.example.com/home");
	await expect(page.locator(PROMPT)).toBeAttached({ timeout: 10_000 });

	expect(await cornerHas(page, "#tp-password")).toBe(false);
	expect(await cornerHas(page, '[data-tp-action="toggle-password"]')).toBe(false);
	expect(await cornerValue(page, "#tp-username")).toBe("");
	const text = await cornerText(page, ".tp-card");
	expect(text).not.toContain("alice");
	expect(text).not.toContain("C4rol-Landing-Pw");
	// The frame takes the box's place once it reports.
	await expect
		.poll(() => cornerBox(page, "iframe.tp-field").then((b) => b.height))
		.toBeGreaterThan(20);

	await clickCornerAction(page, "save");
	await expect(page.locator(PROMPT)).toHaveCount(0);
	await openPopup(popup, extensionId);
	const saved = await readLogin(popup, "login.example.com");
	expect(saved).toContain("alice@example.com");
	expect(saved).toContain("C4rol-Landing-Pw");
});
