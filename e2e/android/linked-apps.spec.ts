import { STRONG_PW, savedToList } from "../extension/helpers";
import { APP_ID, adbShell, deleteActiveVault, expect, test, toCreateForm } from "./fixtures";

// #438: a login's linked apps on a real phone. Only Android can say what LinkedAppsPlugin.kt does:
// name an installed app, draw its icon and open it, and find nothing for one that isn't there.
// Makes a vault of its own and deletes it.

/** The phone's Clock: Google's, or Android's own on a phone without Google's apps. */
function clockPackage(): string {
	const installed = adbShell("pm list packages deskclock").split(/\s+/);
	const clock = ["com.google.android.deskclock", "com.android.deskclock"].find((name) =>
		installed.includes(`package:${name}`),
	);
	if (!clock) throw new Error("this phone has no Clock app to link");
	return clock;
}

/** The app in front, or "" while one gives way to another: Android then has none, and grep fails. */
const resumed = () => adbShell("dumpsys activity activities | grep topResumedActivity || true");

test("a login's linked app shows its icon and name, and opens", async ({ page }) => {
	const clock = clockPackage();
	let created = false;
	try {
		await toCreateForm(page);
		await page.getByLabel("Vault name").fill(`e2e-linked-apps-${Date.now()}`);
		await page.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
		await page.getByLabel("Confirm master password").fill(STRONG_PW);
		await page.getByRole("button", { name: "Create vault", exact: true }).click();
		await page.getByRole("button", { name: /I've saved it/i }).click();
		await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 60_000,
		});
		created = true;

		await page.getByRole("button", { name: /Add New/i }).click();
		await page
			.getByRole("button", { name: /^Login/ })
			.first()
			.click();
		await page.getByLabel("Name", { exact: true }).fill("Alarm");
		const urls = [
			"https://example.com",
			`androidapp://${clock}`,
			"androidapp://com.example.gone",
			"iosapp://com.example.phone",
			// Named by its certificate too, as "Fill and save" saves one. WebView's URL reads no host in it.
			"android://AAbb_-==@com.example.signed",
		];
		for (const url of urls) {
			await page.getByRole("button", { name: "Add URL" }).click();
			await page.getByLabel("Website URL", { exact: true }).last().fill(url);
		}
		await expect(page.getByLabel("Linked app", { exact: true })).toHaveCount(3);
		await expect(page.getByLabel("Linked app: com.example.signed", { exact: true })).toBeVisible();
		await page.getByRole("button", { name: /Save Login/i }).click();
		await savedToList(page);
		await page.getByText("Alarm", { exact: true }).first().click();

		await expect(page.getByText("Linked apps", { exact: true })).toBeVisible();
		await expect(page.getByText("com.example.gone", { exact: true })).toBeVisible();
		await expect(page.getByText("com.example.phone", { exact: true })).toBeVisible();
		await expect(page.getByText("com.example.signed", { exact: true })).toBeVisible();
		const open = page.getByRole("button", { name: /^Open Clock$/ });
		await expect(open).toBeVisible();
		await expect(page.getByRole("button", { name: /^Open / })).toHaveCount(1);
		// Decoded, not just present: a refused or broken image has no size.
		await expect
			.poll(() => open.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth))
			.toBe(144);

		await open.click();
		await expect.poll(resumed).toContain(clock);
	} finally {
		adbShell(`am start -n ${APP_ID}/.MainActivity`);
		if (created) await deleteActiveVault(page, STRONG_PW);
	}
});
