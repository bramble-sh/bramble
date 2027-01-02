import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, launchExtensionContext, test } from "./fixtures";
import {
	createVault,
	entryRow,
	expectUnlocked,
	openPopup,
	savedToList,
	seedExampleLogin,
} from "./helpers";
import { rootFontAt, setTextSize, walkScreensAtEverySize } from "./text-size-walk";

// Display settings (docs/display-accessibility.md) in the extension popup: Text size, and the OS's
// contrast, contrast themes and motion settings.

test("Text size applies at once, survives reopening, and goes back to the system's", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	await page.getByRole("button", { name: "Settings", exact: true }).click();

	const size = page.getByLabel("Size", { exact: true });
	await expect(size).toHaveValue("system");
	await size.selectOption("2");
	const rootSize = () => page.evaluate(() => getComputedStyle(document.documentElement).fontSize);
	expect(await rootSize()).toBe(rootFontAt(2));

	await openPopup(page, extensionId);
	expect(await rootSize()).toBe(rootFontAt(2));

	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByLabel("Size", { exact: true }).selectOption("system");
	expect(await rootSize()).toBe(rootFontAt(1));
});

test("the popup reflows at every text size, with entry names in full", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.setViewportSize({ width: 500, height: 550 });
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	expect(await walkScreensAtEverySize(page)).toEqual([]);
});

test("a long website shows its site whole and its path cut short, at every text size", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.setViewportSize({ width: 500, height: 550 });
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	const url = `https://www.example.com/account/settings/security/${"verylongpathsegment/".repeat(8)}`;
	await seedExampleLogin(page, url);
	await entryRow(page, "Example Login").click();
	const field = page.locator("span", { hasText: url }).last();
	const [site, path] = [field.locator("span").first(), field.locator("span").last()];
	const subtitle = page.locator("p", { hasText: url }).first();
	const linesOf = (el: Element) => {
		const text = document.createRange();
		text.selectNodeContents(el);
		return new Set([...text.getClientRects()].map((line) => Math.round(line.top))).size;
	};
	const copy = page.getByRole("button", { name: "Copy website" });
	for (const size of [1, 3.1]) {
		// The root font changes first, and the screen lays itself out for the new size a render
		// after it, so the layout is read as it settles.
		await setTextSize(page, size);
		for (const line of [path, subtitle]) {
			await expect
				.poll(() => line.evaluate(linesOf), { message: `one line at ${size * 100}%` })
				.toBe(1);
		}
		for (const whole of [field, subtitle]) await expect(whole).toHaveAttribute("title", url);
		await expect(site).toHaveText("https://www.example.com");
		await expect
			.poll(() => site.evaluate((el) => el.scrollWidth <= el.clientWidth), {
				message: `the site whole at ${size * 100}%`,
			})
			.toBe(true);
		// The buttons stay beside it rather than going under it.
		await expect
			.poll(
				async () => {
					const [f, c] = [await field.boundingBox(), await copy.boundingBox()];
					return !!(c && f && c.y < f.y + f.height);
				},
				{ message: `the buttons beside it at ${size * 100}%` },
			)
			.toBe(true);
	}
});

test("System follows the browser's font size", async () => {
	// Chrome's Settings, Appearance, Font size "Large" is 20px.
	const profileDir = mkdtempSync(path.join(tmpdir(), "bramble-e2e-"));
	mkdirSync(path.join(profileDir, "Default"));
	writeFileSync(
		path.join(profileDir, "Default", "Preferences"),
		JSON.stringify({ webkit: { webprefs: { default_font_size: 20 } } }),
	);
	const { context, extensionId } = await launchExtensionContext(profileDir);
	try {
		const page = await context.newPage();
		await createVault(page, extensionId);
		await openPopup(page, extensionId);
		await expectUnlocked(page);
		// 125% of Bramble's own size.
		expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(
			rootFontAt(1.25),
		);
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await expect(page.getByRole("option", { name: "System (125%)" })).toBeAttached();
	} finally {
		await context.close();
		rmSync(profileDir, { recursive: true, force: true });
	}
});

/** An unlocked popup on Settings, General. */
async function openSettings(
	context: import("@playwright/test").BrowserContext,
	extensionId: string,
) {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	return page;
}

const contrastMore = (page: import("@playwright/test").Page) =>
	page.evaluate(() => document.documentElement.hasAttribute("data-contrast-more"));

test("Increase contrast follows the browser, or Settings when set on", async ({
	context,
	extensionId,
}) => {
	const page = await openSettings(context, extensionId);
	expect(await contrastMore(page)).toBe(false);

	await page.emulateMedia({ contrast: "more" });
	await expect.poll(() => contrastMore(page)).toBe(true);
	const muted = await page.evaluate(() =>
		getComputedStyle(document.documentElement).getPropertyValue("--muted-foreground").trim(),
	);
	expect(muted).toMatch(/^oklch\(38% 0?\.0192 255\)$/);
	await expect(page.getByRole("option", { name: "System (on)" })).toBeAttached();

	await page.emulateMedia({ contrast: "no-preference" });
	await expect.poll(() => contrastMore(page)).toBe(false);
	await page.getByLabel("Contrast", { exact: true }).selectOption("on");
	expect(await contrastMore(page)).toBe(true);
});

test("a Windows contrast theme keeps a switch's on and off apart", async ({
	context,
	extensionId,
}) => {
	const page = await openSettings(context, extensionId);
	await page.emulateMedia({ forcedColors: "active" });
	const look = (pressed: boolean) =>
		page
			.locator(`main button[aria-pressed="${pressed}"]:has(> span)`)
			.first()
			.evaluate((track) => {
				const knob = track.querySelector(":scope > span") as HTMLElement;
				return {
					track: getComputedStyle(track).backgroundColor,
					knob: getComputedStyle(knob).backgroundColor,
				};
			});
	const on = await look(true);
	const off = await look(false);
	expect(on.track).not.toBe(off.track);
	expect(on.knob).not.toBe(on.track);
	expect(off.knob).not.toBe(off.track);
});

test("Reduce Motion ends transitions as they start", async ({ context, extensionId }) => {
	const page = await openSettings(context, extensionId);
	const duration = () =>
		page
			.locator("main button[aria-pressed]")
			.first()
			.evaluate((el) => getComputedStyle(el).transitionDuration);
	expect(await duration()).not.toBe("1e-05s");
	await page.emulateMedia({ reducedMotion: "reduce" });
	// Polled: Settings can redraw the button as it's read, and a removed one has no style.
	await expect.poll(duration).toBe("1e-05s");
});

test("the picker on a page draws at the Text size chosen in Settings", async ({
	context,
	extensionId,
}) => {
	const popup = await openSettings(context, extensionId);
	await popup.getByLabel("Size", { exact: true }).selectOption("2");
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await page.context().route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: `<!doctype html><form><input id="user" name="username" autocomplete="username" />
							<input id="pass" type="password" autocomplete="current-password" /></form>`,
					headers: { "content-type": "text/html" },
				})
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://example.com/");
	const picker = () => page.frames().find((f) => f.url().includes("autofill-ui.html"));
	await expect(async () => {
		await page.locator("#user").click();
		expect(picker()).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = picker()!;
	await expect(frame.locator("[data-entry-id]")).toBeVisible({ timeout: 10_000 });
	// 14px text at 200%, in a picker twice its usual 300px floor.
	await expect
		.poll(() =>
			frame.evaluate(() => getComputedStyle(document.querySelector(".tp-list")!).fontSize),
		)
		.toBe("28px");
	const host = await page.locator('div[id^="tp-"]').boundingBox();
	expect(host?.width).toBeGreaterThanOrEqual(600);
});

test("the picker grows with the Text size, its bottom edge inside its frame", async ({
	context,
	extensionId,
}) => {
	const popup = await openSettings(context, extensionId);
	await popup.getByLabel("Size", { exact: true }).selectOption("2");
	await popup.getByRole("button", { name: "Go to vault" }).click();
	for (const [i, name] of ["Personal", "Work", "Bank", "Family", "Old"].entries()) {
		await popup.getByRole("button", { name: /Add New/i }).click();
		await popup.getByRole("button", { name: /Add a new login/i }).click();
		await popup.getByLabel("Name", { exact: true }).fill(name);
		await popup.getByRole("button", { name: /Add URL/i }).click();
		await popup.getByLabel("Website URL", { exact: true }).fill("https://example.com");
		await popup.getByLabel("Username or email", { exact: true }).fill(`user${i}@example.com`);
		await popup.getByLabel("Password", { exact: true }).fill(`s3cr3t-pw-0${i}`);
		await popup.getByRole("button", { name: /Save Login/i }).click();
		await savedToList(popup);
		await expect(entryRow(popup, name)).toBeVisible();
	}

	const page = await context.newPage();
	await page.setViewportSize({ width: 1280, height: 1400 });
	await page.context().route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: `<!doctype html><form><input id="user" name="username" autocomplete="username" />
							<input id="pass" type="password" autocomplete="current-password" /></form>`,
					headers: { "content-type": "text/html" },
				})
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://example.com/");
	const picker = () => page.frames().find((f) => f.url().includes("autofill-ui.html"));
	await expect(async () => {
		await page.locator("#user").click();
		expect(picker()).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = picker()!;
	await expect(frame.locator("[data-entry-id]")).toHaveCount(5, { timeout: 10_000 });
	// Five rows at 200% run past the 380px cap of the default size; the cap grows with the text,
	// and the frame is sized to the whole list, border included, once the open animation is done
	// and the frame's height report has come back.
	await expect.poll(() => frame.evaluate(() => document.getAnimations().length)).toBe(0);
	const sizes = () =>
		frame.evaluate(() => ({
			list: document.querySelector<HTMLElement>(".tp-list")!.getBoundingClientRect().height,
			view: window.innerHeight,
		}));
	await expect.poll(async () => (await sizes()).view).toBeGreaterThanOrEqual((await sizes()).list);
	const { list, view } = await sizes();
	expect(list).toBeGreaterThan(380);
	expect(view).toBeGreaterThanOrEqual(list);
});
