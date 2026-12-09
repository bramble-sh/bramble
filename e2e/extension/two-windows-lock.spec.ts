import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createVault, expectUnlocked, lock, openPopup, unlock } from "./helpers";

// One vault session, many windows: the toolbar popup, a pop-out, a Settings tab. A lock in any of
// them locks the others; an unlock in any of them opens the others again. Joining a device is the
// sharp case: it locks the fresh vault and unlocks the joined one a moment later, and a window that
// opened in between was left on the unlock screen of a vault that was already open.

async function openWindow(context: BrowserContext, extensionId: string): Promise<Page> {
	const page = await context.newPage();
	await openPopup(page, extensionId, { detached: true });
	await expectUnlocked(page);
	return page;
}

const unlockScreen = (page: Page) => page.getByLabel("Master password", { exact: true });

test("a window locked by another opens again when that one unlocks", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	const one = await openWindow(context, extensionId);
	const other = await openWindow(context, extensionId);

	await lock(one);
	await expect(unlockScreen(other)).toBeVisible();

	await unlock(one);
	await expectUnlocked(other);
	await expect(unlockScreen(other)).toHaveCount(0);
});
