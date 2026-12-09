import type { Page } from "@playwright/test";
import { popupUrl } from "../extension/helpers";
import {
	createVault,
	enterCode,
	expect,
	fullCode,
	gotoSync,
	type Peer,
	PW,
	test,
	useLocalRelay,
	withoutWebRTC,
} from "./fixtures";

// Issue #283: every code of a vault meets in one room, so a device pasting an older code reaches
// the newer invite. Its own side of the handshake finishes, so it used to sit on the matching
// symbols while the inviter said "this code still works", and it went on knocking on every invite
// opened after that.

const OTHER_CODE = "A device tried to join with a different code. Use the code shown here.";
const OUT_OF_DATE = "That code is out of date. Copy the newest code from your other device.";

async function inviteWith(page: Page): Promise<string> {
	await page
		.getByRole("button", { name: /^Add (a|another) device$/i })
		.last()
		.click();
	await page.locator('input[type="password"]').first().fill(PW);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	return fullCode(page);
}

async function closeInvite(page: Page): Promise<void> {
	await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
}

/** A vault on `ext`, an invite whose code is then left behind, and the invite that replaced it. */
async function oldAndCurrentCodes(ext: Peer & { extensionId: string }) {
	await createVault(ext.page);
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	const old = await inviteWith(ext.page);
	await closeInvite(ext.page);
	const current = await inviteWith(ext.page);
	// They used to share 191 of ~320 characters, so the new one passed for the old one.
	expect(old.slice(0, 30)).not.toBe(current.slice(0, 30));
	return { old, current };
}

/** Both screens name the problem, and the joiner leaves rather than going on knocking. */
async function expectToldApart(inviter: Page, joiner: Page): Promise<void> {
	await expect(inviter.getByText(OTHER_CODE)).toBeVisible({ timeout: 90_000 });
	await expect(joiner.getByText(OUT_OF_DATE)).toBeVisible();
	await expect(joiner.getByText(/Your other device is showing the same symbols/)).toBeHidden();

	// A fresh invite nobody has used. Nothing should reach it, which takes a dwell to show: the
	// knock used to arrive within seconds of opening it.
	await closeInvite(inviter);
	await inviteWith(inviter);
	await inviter.waitForTimeout(15_000);
	await expect(inviter.getByText(/A device tried to/)).toBeHidden();
}

test("a device with an older code is told so, and joins with the current one", async ({
	ext,
	ext2,
}) => {
	const { old } = await oldAndCurrentCodes(ext);
	await ext2.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(ext2.page, old);
	await expectToldApart(ext.page, ext2.page);

	// The way out the message gives: the code on screen now.
	const current = await fullCode(ext.page);
	await ext2.page.getByPlaceholder(/Type the 16-digit code/i).fill(current);
	await ext2.page.getByLabel(/Master password/i).fill(PW);
	await ext2.page.getByRole("button", { name: /Join vault/i }).click();
	await expect(ext.page.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await ext.page.getByRole("button", { name: /They match, approve/i }).click();
	await expect(ext2.page.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
		timeout: 90_000,
	});
});

// The relay transport has no close event at all, so only the notice can end the joiner's wait.
test("over the relay, a device with an older code is told so too", async ({ ext, mobile }) => {
	await withoutWebRTC(mobile.page);
	const { old } = await oldAndCurrentCodes(ext);
	await mobile.page.getByRole("button", { name: /Create your vault/i }).click();
	await mobile.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(mobile.page, old);
	await expectToldApart(ext.page, mobile.page);
});
