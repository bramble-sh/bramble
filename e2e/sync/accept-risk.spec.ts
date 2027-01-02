import type { Page } from "@playwright/test";
import { lock, savedToList, unlock } from "../extension/helpers";
import { editEntry, expectCombined, openEntry } from "./entry-edits";
import { expect, PW, pairWithPhone, reopenMobile, test } from "./fixtures";

// Accept risk (docs/accept-risk.md) is a decision about a login, so it syncs like the rest of it,
// both ways, and two devices accepting it apart combine instead of conflicting (combine rules
// version 4).

const NAME = "Door code";
const ACCEPTED = "Weak password (risk accepted)";

/** A login whose password is weak, so it has a warning to accept. */
async function addWeakLogin(page: Page): Promise<void> {
	await page.getByRole("button", { name: /Add New/i }).click();
	await page
		.getByRole("button", { name: /^Login/ })
		.first()
		.click();
	await page.getByLabel(/^Name$/).fill(NAME);
	await page
		.getByLabel(/^Password$/)
		.first()
		.fill("letr0237");
	await page.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(page);
	await expect(page.getByText(NAME)).toBeVisible();
}

async function acceptRisk(page: Page): Promise<void> {
	await openEntry(page, NAME);
	await page.getByRole("button", { name: "Accept risk" }).click();
	await expect(page.getByText(ACCEPTED, { exact: true })).toBeVisible();
}

test("an accept on one device shows on the other, and Warn me again comes back", async ({
	ext,
	mobile,
}) => {
	const popup = await pairWithPhone(ext, mobile);
	await addWeakLogin(popup);
	await expect(mobile.page.getByText(NAME)).toBeVisible({ timeout: 90_000 });

	await acceptRisk(popup);
	await openEntry(mobile.page, NAME);
	await expect(mobile.page.getByText(ACCEPTED, { exact: true })).toBeVisible({ timeout: 90_000 });

	await mobile.page.getByRole("button", { name: "Warn me again" }).click();
	await expect(mobile.page.getByRole("button", { name: "Accept risk" })).toBeVisible();
	await expect(popup.getByRole("button", { name: "Accept risk" })).toBeVisible({
		timeout: 90_000,
	});
	await expect(popup.getByText(ACCEPTED, { exact: true })).toBeHidden();
});

test("both devices accepting apart is never a conflict", async ({ ext, mobile }) => {
	const popup = await pairWithPhone(ext, mobile);
	await addWeakLogin(popup);
	await expect(mobile.page.getByText(NAME)).toBeVisible({ timeout: 90_000 });

	// Neither hears the other: the phone's page is closed while the laptop accepts and locks
	// (locking stops its sync), then the phone comes back and accepts while the laptop is locked.
	// Each also edits a field of its own: both accepts read "(risk accepted)" before they meet, so
	// only both edits on both devices show that they have.
	await mobile.page.close();
	await editEntry(popup, NAME, { username: "from-the-laptop" });
	await acceptRisk(popup);
	await lock(popup);
	await reopenMobile(mobile);
	await unlock(mobile.page, PW);
	await editEntry(mobile.page, NAME, { notes: "from the phone" });
	await acceptRisk(mobile.page);
	await unlock(popup, PW);

	await expectCombined([popup, mobile.page], NAME, [
		"from-the-laptop",
		"from the phone",
		"Warn me again",
	]);
});
