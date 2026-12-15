import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createVault, entryRow, openPopup, seedTotpLogin } from "./helpers";

// #323: a row near the bottom of the list opened its menus downward, past the list's edge, so the
// last items (Copy verification code) could not be reached.

/** Scroll the list to its end and name the lowest row that shows whole. */
function lowestRow(popup: Page): Promise<string> {
	return popup.evaluate(() => {
		const rows = [...document.querySelectorAll<HTMLElement>("[data-entry-row]")];
		let list = rows[0]?.parentElement ?? null;
		while (list && !/(auto|scroll)/.test(getComputedStyle(list).overflowY))
			list = list.parentElement;
		if (!list) throw new Error("no scrolling list");
		list.scrollTop = list.scrollHeight;
		const edge = list.getBoundingClientRect().bottom;
		const whole = rows.filter((r) => r.getBoundingClientRect().bottom <= edge);
		const lowest = whole.sort(
			(a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top,
		)[0];
		const name = lowest?.querySelector("[data-row-open] h4")?.textContent;
		if (!name) throw new Error("no row in view");
		return name;
	});
}

/** Whether the element holding `text` lies wholly inside the list that scrolls around it. */
function insideList(popup: Page, text: string): Promise<boolean> {
	return popup.evaluate((wanted) => {
		const item = [...document.querySelectorAll("button")].find(
			(b) => b.textContent?.trim() === wanted,
		);
		if (!item) throw new Error(`no ${wanted}`);
		let list = item.parentElement;
		while (list && !/(auto|scroll)/.test(getComputedStyle(list).overflowY))
			list = list.parentElement;
		if (!list) throw new Error("no scrolling list");
		const m = item.getBoundingClientRect();
		const c = list.getBoundingClientRect();
		return m.top >= c.top && m.bottom <= c.bottom;
	}, text);
}

test("a row's menus open where the list can show them", async ({ context, extensionId }) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	for (const name of ["Alpha", "Bravo", "Charlie", "Delta", "Echo"]) {
		await seedTotpLogin(popup, name, "JBSWY3DPEHPK3PXP");
	}
	// Tall enough for the list to hold a few rows, short enough that the last one has no room under it.
	await popup.setViewportSize({ width: 400, height: 760 });

	const name = await lowestRow(popup);
	const row = popup.locator("[data-entry-row]", {
		has: entryRow(popup, name),
	});

	await row.getByRole("button", { name: "Copy", exact: true }).click();
	await expect(popup.getByText("Copy verification code")).toBeVisible();
	expect(await insideList(popup, "Copy verification code")).toBe(true);
	await popup.keyboard.press("Escape");
	await popup.mouse.click(5, 5);

	await row.getByRole("button", { name: "More options" }).click();
	await expect(popup.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
	expect(await insideList(popup, "Delete")).toBe(true);
});
