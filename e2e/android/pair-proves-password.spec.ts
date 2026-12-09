import { rmSync } from "node:fs";
import type { BrowserContext, Page } from "@playwright/test";
import { launchPeerBrowser } from "../extension/fixtures";
import { optionsUrl, popupUrl, STRONG_PW } from "../extension/helpers";
import { adbReverse, expect, test } from "./fixtures";

// Pairing proves the master password (docs/p2p-sync-revocation-hardening.md, "Pairing proves the
// password") with the app on a real device, so the exchange runs in the Android native core: a
// wrong password typed on the device, and the device inviting. Same environment as
// pair-with-extension.spec.ts (adb reverse to this machine's relay, a LAN route for WebRTC). This
// MUTATES the device: the inviting case makes a vault there and deletes it again.

const RELAY = "ws://localhost:7400";
const WRONG_PW = "Not-the-same-password-9!";

interface Extension {
	context: BrowserContext;
	page: Page;
	extensionId: string;
	profileDir: string;
}

async function launchExtension(): Promise<Extension> {
	const { context, extensionId, profileDir } = await launchPeerBrowser();
	const page = await context.newPage();
	await page.goto(optionsUrl(extensionId));
	await page.locator("#root").waitFor();
	return { context, page, extensionId, profileDir };
}

/** Settings > Sync on `page`, pointed at the local relay, then an invite: the pairing code. */
async function inviteFrom(page: Page): Promise<string> {
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Sync", exact: true }).click();
	await page.getByRole("button", { name: /^Devices/ }).click();
	await page
		.getByRole("button", { name: /Advanced/i })
		.first()
		.click();
	await page.getByLabel(/Nostr relay URL/i).fill(RELAY);
	await page.getByLabel(/TURN \/ ICE servers URL/i).fill("");
	await page
		.getByRole("button", { name: /^Add a device$/i })
		.last()
		.click();
	await page.locator('input[type="password"]').first().fill(STRONG_PW);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	return page.locator("textarea[readonly]").inputValue();
}

async function joinWith(page: Page, code: string, password: string): Promise<void> {
	await page.getByRole("button", { name: /Join a device/i }).click();
	const paste = page.getByRole("button", { name: /Paste code instead/i });
	if (await paste.isVisible().catch(() => false)) await paste.click();
	await page.getByPlaceholder(/Paste the code from your other device/i).fill(code);
	await page.getByLabel(/Master password/i).fill(password);
	await page.getByRole("button", { name: /Join vault/i }).click();
}

/** From wherever the app is, to the vault picker's "Create new vault". */
async function toCreateNew(device: Page): Promise<void> {
	await device.reload();
	await device.locator("#root").waitFor();
	const lock = device.getByRole("button", { name: "Lock vault", exact: true });
	if (await lock.isVisible().catch(() => false)) await lock.click();
	const switchLink = device.getByRole("button", { name: /Choose a different vault/i });
	if (await switchLink.isVisible().catch(() => false)) await switchLink.click();
	await device
		.getByRole("button", { name: /Create (new|another) vault/i })
		.first()
		.click();
}

test("a wrong password typed on the device is refused on both screens", async ({
	page: device,
}) => {
	const stopReverse = adbReverse(7400);
	const inviter = await launchExtension();
	try {
		const pw = inviter.page.locator('input[type="password"]');
		await pw.nth(0).fill(STRONG_PW);
		await pw.nth(1).fill(STRONG_PW);
		await inviter.page.getByRole("button", { name: "Create vault" }).click();
		await inviter.page.getByRole("button", { name: /I've saved it/i }).click();
		await inviter.page.goto(popupUrl(inviter.extensionId));
		const code = await inviteFrom(inviter.page);

		await toCreateNew(device);
		await joinWith(device, code, WRONG_PW);

		await expect(
			inviter.page.getByText(
				"That device's master password doesn't match this one. Nothing was sent.",
			),
		).toBeVisible({ timeout: 90_000 });
		await expect(inviter.page.getByText(/Is this your device\?/i)).toHaveCount(0);
		await expect(
			device.getByText("That doesn't match your other device's master password."),
		).toBeVisible({ timeout: 30_000 });
	} finally {
		await inviter.context.close();
		rmSync(inviter.profileDir, { recursive: true, force: true });
		stopReverse();
	}
});

test("the device invites and the extension joins", async ({ page: device }) => {
	test.setTimeout(300_000);
	const stopReverse = adbReverse(7400);
	const joiner = await launchExtension();
	const label = `e2e-invite-${Date.now().toString(36)}`;
	let created = false;
	try {
		await toCreateNew(device);
		await device.getByLabel("Vault name").fill(label);
		await device.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
		await device.getByLabel("Confirm master password").fill(STRONG_PW);
		await device.getByRole("button", { name: "Create vault", exact: true }).click();
		await device.getByRole("button", { name: /I've saved it/i }).click();
		await expect(device.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 60_000,
		});
		created = true;

		const code = await inviteFrom(device);
		await joinWith(joiner.page, code, STRONG_PW);
		// The device answers the exchange in its native core, checks the confirmation, and only
		// then asks.
		await expect(device.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
		await device.getByRole("button", { name: /They match, approve/i }).click();

		const popup = await joiner.context.newPage();
		await popup.goto(popupUrl(joiner.extensionId));
		await expect(popup.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 90_000,
		});
	} finally {
		if (created) {
			try {
				await device.reload();
				await device.locator("#root").waitFor();
				const unlock = device.getByLabel(/Master password/i);
				if (await unlock.isVisible().catch(() => false)) {
					await unlock.fill(STRONG_PW);
					await device.keyboard.press("Enter");
				}
				await device.getByRole("button", { name: "Settings" }).click();
				await device.getByRole("button", { name: "General", exact: true }).click();
				await device
					.getByRole("button", { name: /Delete this vault/i })
					.first()
					.click();
				await device.getByLabel(/Master password/i).fill(STRONG_PW);
				await device
					.getByRole("button", { name: /Delete this vault/i })
					.last()
					.click();
				await expect(device.getByText(/Choose a vault|Welcome to Bramble/i).first()).toBeVisible();
			} catch {
				// Leave it rather than flailing: a stray vault named e2e-invite-* is obvious.
			}
		}
		await joiner.context.close();
		rmSync(joiner.profileDir, { recursive: true, force: true });
		stopReverse();
	}
});
