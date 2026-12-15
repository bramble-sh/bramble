import type { Page } from "@playwright/test";
import { unlock } from "../extension/helpers";
import { addLogin, EDIT_WITHIN_MS, expect, PW, pairWithPhone, syncSettled, test } from "./fixtures";

// Peers no longer resend an unchanged vault every tick (docs/sync-rebroadcast.md), which used to
// settle these cases on its own. What makes them settle now: a merge that changes a device's vault
// is a change it sends on, and every connection starts with a whole envelope each way.

/** Open a login's detail view and its edit form. */
async function edit(page: Page, name: string): Promise<void> {
	await page.getByText(name).click();
	await page.getByRole("button", { name: "Edit entry" }).click();
}

const FROM_BROWSER = "from-browser@example.com";
const FROM_PHONE = "from-phone@example.com";

/** Which of the two edits a device's detail view shows. */
async function shown(page: Page): Promise<string> {
	const browser = await page.getByText(FROM_BROWSER).isVisible();
	const phone = await page.getByText(FROM_PHONE).isVisible();
	return browser === phone ? (browser ? "both" : "neither") : browser ? FROM_BROWSER : FROM_PHONE;
}

test("the same entry edited on both devices at once ends up the same on both", async ({
	ext,
	mobile,
}) => {
	const popup = await pairWithPhone(ext, mobile);
	await addLogin(popup, "Shared login");
	await expect(mobile.page.getByText("Shared login")).toBeVisible({ timeout: EDIT_WITHIN_MS });
	await syncSettled(mobile.page);

	await edit(popup, "Shared login");
	await edit(mobile.page, "Shared login");
	await popup.getByLabel(/Username or email/i).fill(FROM_BROWSER);
	await mobile.page.getByLabel(/Username or email/i).fill(FROM_PHONE);
	await Promise.all([
		popup.getByRole("button", { name: /Save Login/i }).click(),
		mobile.page.getByRole("button", { name: /Save Login/i }).click(),
	]);

	// Each device starts with its own edit; within a few ticks both show the same one.
	await expect(async () => {
		const onBrowser = await shown(popup);
		expect([FROM_BROWSER, FROM_PHONE]).toContain(onBrowser);
		expect(await shown(mobile.page)).toBe(onBrowser);
	}).toPass({ timeout: 30_000 });
	const settled = await shown(popup);
	console.log(`[e2e] both devices settled on ${settled}`);
	// And stays settled: once neither has anything left to send, nothing more can change.
	await syncSettled(mobile.page);
	expect(await shown(popup)).toBe(settled);
	expect(await shown(mobile.page)).toBe(settled);
});

test("a device that was away gets what changed meanwhile, either way", async ({ ext, mobile }) => {
	const popup = await pairWithPhone(ext, mobile);
	await syncSettled(mobile.page);

	// The phone leaves, taking its sync with it, while the browser edits.
	const app = mobile.page.url();
	await mobile.page.goto("about:blank");
	// The browser sends its change at once, into a connection the phone has gone from.
	await addLogin(popup, "Added while the phone was away");
	await mobile.page.goto(app);
	await unlock(mobile.page, PW);
	await expect(mobile.page.getByText("Added while the phone was away")).toBeVisible({
		timeout: EDIT_WITHIN_MS,
	});

	// The browser locks, which stops its sync, while the phone edits.
	await popup.getByRole("button", { name: "Lock vault", exact: true }).click();
	// Locked, the browser is no one's peer: the phone keeps its change until they connect again,
	// and every connection starts with a whole envelope each way.
	await addLogin(mobile.page, "Added while the browser was locked");
	await unlock(popup, PW);
	await expect(popup.getByText("Added while the browser was locked")).toBeVisible({
		timeout: EDIT_WITHIN_MS,
	});
});
