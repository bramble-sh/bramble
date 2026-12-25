import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createVault, expectUnlocked, openPopup } from "./helpers";

// A field's label sits inside its box, over the same surface as the text, so the two must never
// share a spot: not once long text scrolls, and not while the label makes way for a new value.

const LONG = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join("\n");

async function newEntry(page: Page, extensionId: string, type: string) {
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	await page.getByRole("button", { name: /Add New/i }).click();
	await page
		.getByRole("button", { name: new RegExp(`^${type}`) })
		.first()
		.click();
}

const labelOf = (page: Page, text: string) =>
	page.locator("label").filter({ hasText: new RegExp(`^${text}$`) });

/** How far the label reaches below the top of the area `scroller`'s text can show in. */
async function overlap(scroller: Locator, label: Locator): Promise<number> {
	const bottom = await label.evaluate((el) => el.getBoundingClientRect().bottom);
	return scroller.evaluate((el, y) => {
		if (el.scrollHeight <= el.clientHeight) throw new Error("nothing to scroll");
		return y - (el.getBoundingClientRect().top + el.clientTop);
	}, bottom);
}

test("long text scrolls out of sight below the label, not through it", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await newEntry(page, extensionId, "SSH key");
	for (const name of ["Public key", "Private key", "Notes \\(optional\\)"]) {
		const area = page.getByRole("textbox", { name: new RegExp(`^${name}$`) });
		await area.fill(LONG);
		await expect.poll(() => overlap(area, labelOf(page, name)), name).toBeLessThanOrEqual(0);
	}
});

test("a note's preview starts below the label", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await newEntry(page, extensionId, "Secure note");
	await page.getByLabel("Content", { exact: true }).fill(LONG);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const preview = page.locator("div.overflow-y-auto").filter({ hasText: "Line 80" }).last();
	await expect.poll(() => overlap(preview, labelOf(page, "Content"))).toBeLessThanOrEqual(0);
});

test("a label is out of the way the moment its field has a value", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await newEntry(page, extensionId, "Login");
	// One beside an icon, which goes, and a text area's, which moves up.
	for (const name of ["Username or email", "Notes (optional)"]) {
		const field = page.getByLabel(name, { exact: true });
		await expect(field).toHaveValue("");
		const moving = await field.evaluate((el: HTMLInputElement | HTMLTextAreaElement) => {
			const label = el.labels?.[0];
			if (!label || label.getAnimations().length) throw new Error("no label at rest");
			el.value = "text";
			return label.getAnimations().length;
		});
		expect(moving, name).toBe(0);
	}
});
