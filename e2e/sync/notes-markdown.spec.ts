import type { Page } from "@playwright/test";
import { createVault, expect, test } from "./fixtures";

// Markdown in notes (docs/notes-markdown.md). Here for the mobile SPA this suite already serves:
// the editor and the detail view are shared @core code, and only a real browser has the
// execCommand edits the toolbar relies on for undo.

async function freshVault(page: Page): Promise<void> {
	await createVault(page);
	await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();
}

test("a note written with the toolbar shows formatted, and copies as typed", async ({ mobile }) => {
	const { page } = mobile;
	await freshVault(page);
	await page.getByRole("button", { name: "Add New" }).click();
	await page.getByRole("button", { name: /^Secure note Store sensitive text/ }).click();
	await page.getByLabel("Title").fill("Home wifi");

	const content = page.getByLabel("Content");
	const tool = (name: string) => page.getByRole("button", { name, exact: true }).click();
	await content.click();
	await tool("Heading");
	await page.keyboard.type("Guest network");
	await page.keyboard.press("Enter");
	await page.keyboard.type("Password is ");
	await tool("Bold");
	await page.keyboard.type("not");
	await page.keyboard.press("End");
	await page.keyboard.type(" here");
	await page.keyboard.press("Enter");
	await tool("Checklist");
	await page.keyboard.type("Reboot");
	await page.keyboard.press("Enter");
	await page.keyboard.type("Update");
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");
	await page.keyboard.type("<b>x</b> [x](javascript:alert(1))");

	const typed =
		"# Guest network\nPassword is **not** here\n- [ ] Reboot\n- [ ] Update\n<b>x</b> [x](javascript:alert(1))";
	await expect(content).toHaveValue(typed);

	// A toolbar edit is one undo step.
	await content.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 15));
	await tool("Italic");
	await expect(content).toHaveValue(typed.replace("Guest network", "_Guest network_"));
	await expect(content).toBeFocused();
	await page.keyboard.press("ControlOrMeta+z");
	await expect(content).toHaveValue(typed);

	await tool("Preview");
	await expect(page.getByRole("heading", { name: "Guest network" })).toBeVisible();
	await expect(content).toBeHidden();
	await tool("Preview");
	await expect(content).toBeVisible();

	await page.getByRole("button", { name: "Save Secure note" }).click();
	await expect(page.getByText("Guest network", { exact: true })).toBeVisible();
	await page.getByText("Home wifi", { exact: true }).click();

	await expect(page.getByRole("heading", { name: "Guest network" })).toBeVisible();
	await expect(page.locator("strong", { hasText: "not" })).toBeVisible();
	await expect(page.getByRole("checkbox")).toHaveCount(2);
	await expect(page.getByText("<b>x</b>", { exact: false })).toBeVisible();
	await expect(page.locator("main a")).toHaveCount(0);

	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.getByRole("button", { name: "Copy content" }).click();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(typed);
});
