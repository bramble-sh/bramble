import type { Page } from "@playwright/test";
import { addLogin, expect, PW, pairWithPhone, test } from "./fixtures";

// The phone keeps its sync keys for this device only (clients/mobile/src/secure-storage.ts). Keys
// an older version wrote sit under their old names; they move on the next read, and the phone stays
// the same device to the rest of its group. In a browser the store is localStorage, under the
// plugin's prefix.

const PREFIX = "capacitor-storage_sync.";

const syncKeys = (page: Page) =>
	page.evaluate(
		(prefix) =>
			Object.keys(localStorage)
				.filter((k) => k.startsWith(prefix))
				.sort(),
		PREFIX,
	);

test("a phone's sync keys from an older version move, and it stays in its group", async ({
	ext,
	mobile,
}) => {
	const popup = await pairWithPhone(ext, mobile);
	const bound = [`${PREFIX}deviceKeypair.thisDevice`, `${PREFIX}signingKey.thisDevice`];
	expect(await syncKeys(mobile.page)).toEqual(bound);

	// Back where an older version wrote them, then the app opened again.
	await mobile.page.evaluate(() => {
		for (const key of Object.keys(localStorage)) {
			if (!key.endsWith(".thisDevice")) continue;
			localStorage.setItem(key.replace(/\.thisDevice$/, ""), localStorage.getItem(key) ?? "");
			localStorage.removeItem(key);
		}
	});
	expect(await syncKeys(mobile.page)).toEqual(bound.map((k) => k.replace(/\.thisDevice$/, "")));
	await mobile.page.reload({ waitUntil: "domcontentloaded" });
	await mobile.page.locator('input[type="password"]').first().fill(PW);
	await mobile.page.getByRole("button", { name: "Unlock Vault" }).click();
	await expect(mobile.page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();

	await addLogin(popup, "Added after the move");
	await expect(mobile.page.getByText("Added after the move")).toBeVisible({ timeout: 90_000 });
	expect(await syncKeys(mobile.page)).toEqual(bound);
});
