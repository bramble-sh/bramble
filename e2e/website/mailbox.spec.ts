// The mailbox's page: it has to send people to the account page, price the months the way the
// account page does, and let its looping drawings be stopped.

import { expect, type Locator, test } from "@playwright/test";

const running = (figure: Locator) =>
	figure.evaluate(
		(el) => el.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length,
	);

test("the page pitches the mailbox and leads to the account page", async ({ page }) => {
	await page.goto("/mailbox");
	await expect(page.getByRole("heading", { level: 1 })).toContainText("Sync like the cloud");
	await expect(page.getByRole("heading", { name: "$2 a month" })).toBeVisible();
	await page.getByRole("link", { name: "Get a mailbox" }).first().click();
	await expect(page).toHaveURL(/\/account$/);
	await expect(page.getByRole("link", { name: "What the mailbox does" })).toHaveAttribute(
		"href",
		"/mailbox",
	);
});

test("the header links to the page", async ({ page }) => {
	await page.goto("/");
	await page
		.getByRole("navigation", { name: "Primary" })
		.getByRole("link", { name: "Mailbox" })
		.click();
	await expect(page).toHaveURL(/\/mailbox$/);
});

test("the months slider prices the stamps", async ({ page }) => {
	await page.goto("/mailbox");
	const months = page.getByRole("slider", { name: "Months" });
	const total = page.locator("[data-sheet-total]");
	const torn = page.locator(".sheet-cell:not(.is-off)");
	await expect(total).toHaveText("12 months, $24");
	await expect(torn).toHaveCount(12);

	await months.fill("36");
	await expect(total).toHaveText("36 months, $72");
	await expect(torn).toHaveCount(36);
	await expect(months).toHaveAttribute("aria-valuetext", "36 months, $72");

	await months.fill("6");
	await expect(total).toHaveText("6 months, $12");
	await expect(torn).toHaveCount(6);

	// A stamp picks its own count, and never fewer than can be bought.
	await page.locator('.sheet-cell[data-months="20"]').click();
	await expect(total).toHaveText("20 months, $40");
	await page.locator('.sheet-cell[data-months="2"]').click();
	await expect(total).toHaveText("6 months, $12");
});

test("each looping drawing can be paused and started again", async ({ page }) => {
	await page.goto("/mailbox");
	for (const figure of [page.locator("figure.scene"), page.locator("figure.night")]) {
		await figure.scrollIntoViewIfNeeded();
		expect(await running(figure)).toBeGreaterThan(0);
		await figure.getByRole("button", { name: "Pause the animation" }).click();
		expect(await running(figure)).toBe(0);
		await figure.getByRole("button", { name: "Play the animation" }).click();
		expect(await running(figure)).toBeGreaterThan(0);
	}
});

test("nothing moves for a reader who asked for less motion", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/mailbox");
	for (const figure of [page.locator("figure.scene"), page.locator("figure.night")]) {
		expect(await running(figure)).toBe(0);
		await expect(figure.getByRole("button", { name: /the animation/ })).toBeHidden();
	}
});

test("the still timeline says the mailbox's copy is deleted", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/mailbox");
	await expect(page.locator("figure.night").getByText("Deleted on delivery")).toBeVisible();
});

test("the page says auto-renew is opt-in", async ({ page }) => {
	await page.goto("/mailbox");
	await expect(page.getByText("Auto-renew is optional and opt-in.")).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Does it renew on its own?", exact: true }),
	).toBeVisible();
});

test("a link to a question opens its answer", async ({ page }) => {
	await page.goto("/mailbox#faq-refund");
	await expect(
		page.getByRole("button", { name: "Can I get a refund?", exact: true }),
	).toHaveAttribute("aria-expanded", "true");
});
