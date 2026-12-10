import type { Page } from "@playwright/test";
import { expect, expectPaired, gotoSync, openAdvanced, pairWithPhone, test } from "./fixtures";

// Two current builds mix the group's key into their sync handshake (KKpsk2, docs/post-quantum.md).
// Nothing on screen says so: the sync log speaks up only for an older peer, before the handshake,
// and a mesh session that carries no flag fails rather than run plain KK, so a log that got to
// "synced with" without that line ran KKpsk2. mixed-versions.spec.ts checks the line does show for
// an older build.

const synced = (page: Page) => page.getByText(/^synced with \S{8} \(.+\) ✅$/);
const older = (page: Page) =>
	page.getByText(/runs an older version: syncing without post-quantum protection$/);

async function ranKkPsk2(page: Page): Promise<void> {
	await openAdvanced(page);
	await expect(synced(page).first()).toBeVisible({ timeout: 90_000 });
	await expect(older(page)).toHaveCount(0);
}

test("two current builds sync with the group's key in the handshake", async ({ ext, mobile }) => {
	await pairWithPhone(ext, mobile);
	await expectPaired(ext.page, 2);
	await ranKkPsk2(ext.page);

	await gotoSync(mobile.page);
	await ranKkPsk2(mobile.page);
});
