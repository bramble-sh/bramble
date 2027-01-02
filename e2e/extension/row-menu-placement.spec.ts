import type { Page } from "@playwright/test";
import { isTextLarge, TEXT_SIZE_STEPS } from "../../packages/core/src/app/display";
import { expect, test } from "./fixtures";
import { createVault, entryRow, openPopup, POPUP_SIZE, seedTotpLogin } from "./helpers";
import { setTextSize } from "./text-size-walk";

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

/** Parts of the open menu's items that can't be reached, covered or outside the window, scrolling the
 * menu to each as a user would. The menu is the one with `item` in it. */
function hiddenItems(popup: Page, item: string): Promise<string[]> {
	return popup.evaluate((wanted) => {
		const one = [...document.querySelectorAll("button")].find((b) =>
			b.textContent?.trim().startsWith(wanted),
		);
		const menu = one?.closest(".bg-popover");
		if (!menu) throw new Error(`no menu with ${wanted}`);
		const box = menu.getBoundingClientRect();
		const hidden: string[] = [];
		for (const button of menu.querySelectorAll("button")) {
			for (const part of [0.05, 0.5, 0.95]) {
				const y = () => {
					const r = button.getBoundingClientRect();
					return r.top + r.height * part;
				};
				menu.scrollTop += y() - (box.top + box.bottom) / 2;
				const at = document.elementFromPoint((box.left + box.right) / 2, y());
				if (!button.contains(at)) hidden.push(`${button.textContent?.trim()} at ${part}`);
			}
		}
		return hidden;
	}, item);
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

// At a large text size the search and the status bar stay pinned while the rows scroll under them.
test("at a large text size, the pinned bars cover no menu", async ({ context, extensionId }) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	const names = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];
	for (const name of names) await seedTotpLogin(popup, name, "JBSWY3DPEHPK3PXP");
	await popup.setViewportSize(POPUP_SIZE);
	const list = popup.locator('[data-scroll-restoration-id="vault-list"]');
	const add = popup.getByRole("button", { name: "Add New" });

	// #439: the status bar was drawn across the New menu where the two met. At the larger sizes the
	// menu is also taller than the popup.
	const found: string[] = [];
	for (const size of TEXT_SIZE_STEPS.filter(isTextLarge)) {
		await setTextSize(popup, size);
		await add.click();
		await expect(popup.getByRole("button", { name: /^SSH key / })).toBeVisible();
		for (const item of await hiddenItems(popup, "SSH key")) found.push(`${size}: ${item}`);
		await add.click();
	}
	expect(found, "the New menu").toEqual([]);

	await setTextSize(popup, 1.15);
	for (const name of names) {
		await list.evaluate((el) => el.scrollTo(0, 0));
		const row = popup.locator("[data-entry-row]", { has: entryRow(popup, name) });
		await row.getByRole("button", { name: "More options" }).click();
		await expect(popup.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
		expect(await hiddenItems(popup, "Delete"), `${name}'s menu`).toEqual([]);
		await popup.mouse.click(5, 5);
		await expect(popup.getByRole("button", { name: "Delete", exact: true })).toBeHidden();
	}
});
