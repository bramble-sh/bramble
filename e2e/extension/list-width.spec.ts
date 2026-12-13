import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createVault, popupUrl } from "./helpers";

// #266: beside an open entry the list kept one width however wide the window, so a long name next
// to a badge and a time was cut to a few letters. The line between them now moves.

async function twoPanes(page: Page, extensionId: string) {
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto(`${popupUrl(extensionId)}?detached=1`);
	await expect(page.locator("#root")).not.toBeEmpty();
}

test("the line between the list and the entry moves by keys or drag, and stays where it was left", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const page = await context.newPage();
	await twoPanes(page, extensionId);
	const line = page.getByRole("separator", { name: "Resize list" });
	const list = page.locator(`[id="${await line.getAttribute("aria-controls")}"]`);
	const width = async () => Math.round((await list.boundingBox())?.width ?? 0);
	await expect(line).toHaveAttribute("aria-valuenow", "400");
	await expect(line).toHaveAttribute("aria-valuemax", String(1280 - 360));

	await line.focus();
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("Shift+ArrowRight");
	expect(await width()).toBe(400 + 16 + 64);
	await expect(line).toHaveAttribute("aria-valuenow", "480");

	const box = await line.boundingBox();
	if (!box) throw new Error("the line isn't drawn");
	await page.mouse.move(box.x + box.width / 2, box.y + 300);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width / 2 + 120, box.y + 300, { steps: 6 });
	await page.mouse.up();
	expect(await width()).toBe(600);

	// Kept on this device, like the text size.
	await page.reload();
	await expect(line).toHaveAttribute("aria-valuenow", "600");

	// Never squeezes the entry under its narrowest, nor the list under its own.
	await line.focus();
	await page.keyboard.press("End");
	expect(await width()).toBe(1280 - 360);
	await page.setViewportSize({ width: 900, height: 800 });
	await expect(line).toHaveAttribute("aria-valuenow", String(900 - 360));
	await page.keyboard.press("Home");
	expect(await width()).toBe(300);

	await line.dblclick();
	await page.setViewportSize({ width: 1280, height: 800 });
	await expect(line).toHaveAttribute("aria-valuenow", "400");
	await page.reload();
	await expect(line).toHaveAttribute("aria-valuenow", "400");
});
